/**
 * The pinned-artifact listing tool of a report session.
 *
 * The tool reads the frozen snapshot of the thread, and it gives the pinned set: the path, the file type,
 * and the count of the header columns of a tabular artifact, plus the pinned citations with the short
 * citation of each. Thus one call orients the agent, and a reference binds to a path or to a citation key of
 * that set. A call with a path gives the header columns of that one artifact.
 *
 * A wide table can have hundreds of columns, and the listing stays in the context of each later request.
 * Thus the listing counts the columns, and the agent reads the names of one artifact when it binds to it.
 * A reference names the path alone and the session stamps the hash, thus the tool gives no hash.
 *
 * The order is the code-unit order of the path. Two calls over one snapshot give one listing, thus the
 * agent reads a stable set. A snapshot can pin many thousands of staged inputs, thus the listing stops at
 * a cap and it carries the total count and a truncation marker.
 *
 * The columns come from the first bytes of a listed entry. The path of a snapshot entry is untrusted, thus
 * the read access decides it first. The extension gates the read, because a file type states a role and not
 * a data format.
 *
 * An absent file, an unreadable file, and an unresolvable workspace root each give no columns and no
 * error. Absence is a normal condition here: the listing is orientation, and the hash is the evidence.
 */

import { ok, type Result } from "neverthrow";
import { extname } from "node:path";
import { z } from "zod";

import { createNoopLogger } from "../../lib/console-logger.js";
import { splitLines } from "../../lib/text.js";
import { presentAt } from "../../lib/present.js";
import type { Logger } from "../../lib/logger.js";
import { readParquetHeader } from "../../input-scan/parquet-header.js";
import { detectFormat } from "../../report-model/production-resolver.js";
import { citationRecordOf, fileTypeHoldsNoCell, snapshotEntry } from "../../report-model/reference-resolver.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { openReportThread, type ReportSessionStateGateway, type SessionRefusal } from "../report-authoring/authoring-tools.js";
import type { ReadAccess } from "../../workspace/read-access.js";

/** No path lists the pinned set. A path gives the header columns of that one pinned artifact. */
const listPinnedArtifactsInput = z.object({
    path: z
        .string()
        .min(1)
        .optional()
        .describe("The path of one pinned artifact, as the listing gives it. The result then gives the header columns of that artifact."),
});

export type ListPinnedArtifactsInput = z.infer<typeof listPinnedArtifactsInput>;

/**
 * One pinned artifact.
 *
 * `fileType` states a role, and it does not state a data format. `columnCount` and `columns` are present
 * only for a header that the read recovered, thus their absence says nothing about the content of the file.
 * The listing gives `columnCount`, and a call with a path gives `columns` as well. A table with more names than
 * the cap of a header gives its first names, and `columnCount` counts each column.
 */
export type PinnedArtifact = {
    path: string;
    fileType?: string;
    columnCount?: number;
    columns?: string[];
};

/**
 * One pinned citation of the listing: the key, and the short citation of its pinned record.
 *
 * `citation` names which paper the key is, thus the agent binds a citation block with no guess. A key that
 * the pin recorded no citation for carries none, because absence is a normal condition. The description of
 * the record stays out, because the listing is an orientation surface.
 */
export type PinnedCitation = {
    key: string;
    citation?: string;
};

/**
 * The typed outcome of the listing tool. Each arm is ok-channel data, thus the tool never throws for one
 * of them.
 *
 * `total` counts the whole pinned set, and `truncated` says that the set holds more entries than
 * `artifacts` names. Thus the agent reads a partial listing as a partial listing.
 *
 * `citations` gives the pinned citations in the code-unit order of the keys that the pin stored. A citation
 * reference binds to one of those keys, thus the agent reads a key here and never out of a refusal.
 */
export type ListPinnedArtifactsResult =
    | { outcome: "refused"; refusal: SessionRefusal }
    | { outcome: "listed"; artifacts: PinnedArtifact[]; total: number; truncated: boolean; citations: PinnedCitation[] }
    | { outcome: "artifact"; artifact: PinnedArtifact }
    | { outcome: "not-pinned"; path: string };

/** The construction deps of the listing tool. The session of each call names its analysis, thus one tool serves every analysis. */
export type ListPinnedArtifactsToolDeps = {
    readonly gateway: ReportSessionStateGateway;
    /** Each header read of a pinned artifact goes through it, with the session of the call. */
    readonly readAccess: ReadAccess;
    readonly logger?: Logger;
};

/**
 * The cap of the header read. A header line of an analysis output sits far under it, and a file with no
 * newline at all costs this many bytes and no more.
 */
const HEADER_CAP_BYTES = 16 * 1024;

/**
 * The cap of the listing. A snapshot pins each staged input of the analysis, and such a set can hold
 * many thousands of entries. One entry costs one file read, thus the cap bounds both the reply and the
 * work of the call.
 */
const LISTING_CAP = 200;

/** The time of all the Parquet headers of one call. A crafted footer can take each read to its deadline, and a listing reads many. */
const PARQUET_HEADERS_BUDGET_MS = 30_000;

/**
 * The two extensions that carry a header line, each with its delimiter.
 *
 * The extension decides, because the bytes carry no declaration and a file type states a role alone. A
 * minified JSON under `output/` splits into hundreds of names that address nothing, and a binary splits
 * into unreadable text. Thus an entry with another extension reads no header.
 */
const HEADER_DELIMITERS: ReadonlyMap<string, string> = new Map([
    [".csv", ","],
    [".tsv", "\t"],
]);

/** The header delimiter of a path, or `undefined` when the extension carries no header. */
function delimiterOf(path: string): string | undefined {
    return HEADER_DELIMITERS.get(extname(path).toLowerCase());
}

/**
 * The column names of the first line of a file, or `undefined` when no whole name comes out of it. `more` says that
 * the file has bytes after `head`.
 *
 * A double quote makes a field that can hold the delimiter itself, thus the naive split gives wrong
 * names. A cut line ends inside its last name, and an agent writes a column name into a locator. Both
 * conditions give no columns, because a wrong name is worse than an absent one.
 */
function headerColumns(head: string, more: boolean, delimiter: string): string[] | undefined {
    const [line = ""] = splitLines(head).slice(0, 1);
    if (line.length === 0 || line.includes('"')) return undefined;
    const names = line.split(delimiter).map((name) => name.trim());
    const whole = more && !head.includes("\n") ? names.slice(0, -1) : names;
    return whole.length > 0 ? whole : undefined;
}

/** The first names whose JSON fits in {@link HEADER_CAP_BYTES}. A footer can hold far more names than a header line. */
function namesInCap(names: readonly string[]): string[] {
    let size = 1;
    const end = names.findIndex((name) => (size += Buffer.byteLength(JSON.stringify(name)) + 1) > HEADER_CAP_BYTES);
    return names.slice(0, end === -1 ? names.length : end);
}

/**
 * Make the pinned-artifact listing tool over the session-state gateway.
 *
 * The tool reads the thread id from the scope of the call, and it loads the snapshot through the gateway.
 * Thus one factory serves every thread, and the tool holds no per-session value.
 */
export function createListPinnedArtifactsTool(deps: ListPinnedArtifactsToolDeps): Tool<ListPinnedArtifactsInput, ListPinnedArtifactsResult> {
    const logger = (deps.logger ?? createNoopLogger()).named("list-pinned-artifacts");

    return defineTool({
        id: "list_pinned_artifacts",
        concurrent: true,
        description:
            "List the pinned evidence of this session. With no path, each entry gives the path of an artifact, its file type, " +
            'and "columnCount", the count of the columns of a .csv, a .tsv, or a .parquet file. ' +
            'Give "path" to get that one artifact with "columns", the names of its header columns. A path that the pin does not hold gives not-pinned. ' +
            "Another extension, a header line that holds a double quote, and a file whose bytes do not read each give no columns. " +
            `The listing gives a maximum of ${LISTING_CAP} entries: "total" gives the size of the pinned set, and "truncated" says that the ` +
            "set holds more artifacts than this listing names. " +
            '"citations" gives the pinned literature of this session. Each entry carries "key", the citation id in the "idKind:id" form, and ' +
            '"citation", the short citation of the paper. A key that the pin recorded no citation for carries no "citation". A citation block ' +
            "binds to a key of this list, thus take a key from here and never from a refusal. " +
            "The pin freezes at the start of the session, thus a reference binds to an artifact of this pinned set. " +
            "Read the listing to orient before you bind a block. Read the columns of one artifact to choose the column that a locator names. " +
            "A reference names the path alone: the session stamps the hash from this evidence, thus the tool gives no hash.",
        inputSchema: listPinnedArtifactsInput,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        describeCall: (input) => input.path ?? "the pinned set",
        // The size of the listing is what a watcher reads, and the cap makes that size differ from the
        // pinned set. Thus a truncated listing names the total beside the count, and a whole listing names
        // the count alone, because a total that equals the count says the same thing two times.
        describeResult: (_input, result): string => {
            if (result.outcome === "artifact") {
                const count = result.artifact.columnCount;
                return count === undefined ? "no columns" : `${count} ${count === 1 ? "column" : "columns"}`;
            }
            if (result.outcome !== "listed") {
                return result.outcome;
            }
            const count = result.artifacts.length;
            const listed = `${count} ${count === 1 ? "artifact" : "artifacts"}`;
            return result.truncated ? `${listed} of ${result.total}` : listed;
        },
        execute: async (input, ctx): Promise<Result<ListPinnedArtifactsResult, ToolError>> => {
            const opened = await openReportThread(deps.gateway, ctx.session.scope);
            if (opened.isErr()) {
                return ok({ outcome: "refused", refusal: opened.error });
            }
            const { threadId, analysisId, state } = opened.value;

            const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(PARQUET_HEADERS_BUDGET_MS)]);

            // A read fault costs the columns of its entry alone and never the whole call: the listing still serves the
            // path and the file type of each entry.
            const describe = async (paths: readonly string[]): Promise<{ artifact: PinnedArtifact; columns?: readonly string[] }[]> => {
                const artifacts = paths.map((path): PinnedArtifact => ({ path, fileType: snapshotEntry(state.snapshot, path)?.fileType ?? undefined }));
                const tables = artifacts.flatMap(({ path, fileType }) => {
                    const delimiter = fileTypeHoldsNoCell(fileType) ? undefined : delimiterOf(path);
                    return delimiter === undefined ? [] : [{ path, delimiter }];
                });
                const read = await deps.readAccess.firstBytes(
                    ctx.session,
                    tables.map(({ path }) => path),
                    HEADER_CAP_BYTES,
                    (head, { size }, index) => headerColumns(head.toString("utf8"), size > head.length, presentAt(tables, index, "a pinned table").delimiter),
                );
                const columnsOf = new Map<string, readonly string[]>();
                for (const { path, fileType } of artifacts) {
                    if (fileTypeHoldsNoCell(fileType) || detectFormat(path) !== "parquet") continue;
                    // One header at a time, thus one listing holds at most one decode slot of the process.
                    if (signal.aborted) break;
                    const header = await readParquetHeader(deps.readAccess, ctx.session, path, signal);
                    if (header.isOk()) columnsOf.set(path, header.value.columns);
                    else logger.warn("the header of a pinned artifact did not read", { threadId, analysisId, reason: header.error });
                }
                for (const [index, { path }] of tables.entries()) {
                    const outcome = presentAt(read, index, "the header of a pinned table");
                    if (outcome.kind === "failed") logger.warn("the header of a pinned artifact did not read", { threadId, analysisId, op: outcome.error.op });
                    if (outcome.kind === "ok" && outcome.value !== undefined) columnsOf.set(path, outcome.value);
                }
                return artifacts.map((artifact) => {
                    const columns = columnsOf.get(artifact.path);
                    return columns === undefined ? { artifact } : { artifact: { ...artifact, columnCount: columns.length }, columns };
                });
            };

            if (input.path !== undefined) {
                if (!Object.hasOwn(state.snapshot.artifacts, input.path)) {
                    return ok({ outcome: "not-pinned", path: input.path });
                }
                const { artifact, columns } = presentAt(await describe([input.path]), 0, "the described artifact");
                return ok({ outcome: "artifact", artifact: columns === undefined ? artifact : { ...artifact, columns: namesInCap(columns) } });
            }

            const paths = Object.keys(state.snapshot.artifacts).sort();
            // The cap cuts the tail of the same order, thus a truncated listing is a prefix of the whole
            // listing and a second call over one snapshot names the same entries.
            const listed = paths.slice(0, LISTING_CAP);
            const artifacts = (await describe(listed)).map(({ artifact }) => artifact);
            // The pin stores the citation keys sorted, thus the listing keeps that order. A snapshot that
            // pinned no citation gives an empty list, and an empty list is a complete answer. A key with no
            // pinned record lists bare, thus a stored pin that holds no record map still orients the agent.
            const citations: PinnedCitation[] = (state.snapshot.citations ?? []).map((key) => {
                const record = citationRecordOf(state.snapshot.citationRecords, key);
                return record === undefined ? { key } : { key, citation: record.citation };
            });
            return ok({ outcome: "listed", artifacts, total: paths.length, truncated: paths.length > listed.length, citations });
        },
    });
}
