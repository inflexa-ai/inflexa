/**
 * The writes of the harness into the file index of a project (`state/file-index.ts`): the deterministic facts of a
 * file, the embedded text of a row, the column names of a table, and the best-effort write of the rows of one owner.
 *
 * The embedded text is a function of the columns of a row, thus a row can be embedded again with no other input. It
 * holds no byte of a file beyond the header line that gives the column names of a table.
 */

import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { analysisScopeOf, type AgentSession, type Scope } from "../auth/types.js";
import type { FileNote } from "../contracts/file-notes.js";
import { delimitedTable, isDelimitedFormat, textPrefix } from "../input-scan/delimited-table.js";
import { READOUT_PREFIX_BYTES } from "../input-scan/readout.js";
import { describeDbError } from "../lib/db-result.js";
import type { FsError } from "../lib/fs-result.js";
import type { Logger } from "../lib/logger.js";
import { presentAt } from "../lib/present.js";
import type { EmbeddingProvider } from "../providers/types.js";
import { inferArtifactType } from "../schemas/artifact-manifest.js";
import type { Querier } from "../state/db.js";
import {
    isPatternType,
    isStagedPath,
    upsertFileIndexRows,
    type FileIndexOwner,
    type FileIndexProfileRow,
    type FileIndexRow,
    type FileIndexTier,
    type FileIndexUpsertOptions,
    type FileIndexWritten,
} from "../state/file-index.js";
import { openBelow, type OpenedBelow } from "./confined-open.js";

/** A row with no embedding: what a writer knows about a file or a pattern before the embedding. */
export type FileIndexFacts = Omit<FileIndexRow, "embedding">;
export type FileIndexProfileFacts = Omit<FileIndexProfileRow, "embedding">;

/** The formats that stay out of the default search while no note speaks about the file. */
const RAW_FORMATS: ReadonlySet<string> = new Set(["log", "h5ad", "rds", "pkl", "npz"]);

/**
 * The most column names that a row keeps. A wide matrix names a sample or a cell in each column, thus the bound keeps
 * the row small and its embedded text below the input limit of an embedding model. An exact match finds no name past
 * the bound.
 */
export const MAX_TABLE_COLUMNS = 200;

/**
 * Rows embedded and written in one round trip. The embeddings API refuses a request over 300,000 tokens, and one input
 * can hold 8,191, thus 32 full inputs still fit in one request.
 */
export const FILE_INDEX_WRITE_BATCH = 32;

/** The words of a note as one text. The warning is a part of it, thus a hit shows the warning. */
export function noteText({ description, watchOut }: FileNote): string {
    return watchOut === undefined ? description : `${description} Watch out: ${watchOut}`;
}

/** The owner of the rows of the analysis of an analysis scope. */
export function analysisIndexOwner(scope: Scope): FileIndexOwner {
    const { analysisId, projectId } = analysisScopeOf(scope);
    return { kind: "analysis", analysisId, projectId };
}

/** The format of a file by the last extension of its name, lowercase, or `undefined` for a name with no extension. */
export function fileFormatOf(path: string): string | undefined {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : undefined;
}

/**
 * The deterministic tier of a file: `raw` by its format when no agent wrote a note about it, `supporting` for a script or
 * a notebook. No rule gives `headline`.
 */
export function fileIndexTier(path: string, noted = false): FileIndexTier | undefined {
    const format = fileFormatOf(path);
    if (!noted && format !== undefined && RAW_FORMATS.has(format)) return "raw";
    const type = inferArtifactType(path);
    return type === "script" || type === "notebook" ? "supporting" : undefined;
}

/**
 * The embedded text of a row. A pattern row embeds its description only, because the description states its facts. A file
 * row embeds each present fact, joined with ` | `: the path, the data type, the format, the bundle title, the step
 * title, the description, and the column names. A missing fact adds nothing.
 */
export function fileIndexText(facts: FileIndexFacts): string {
    if (isPatternType(facts.type)) return facts.description ?? "";
    const parts = [
        facts.entry,
        facts.dataType,
        facts.format === facts.dataType ? undefined : facts.format,
        facts.bundleTitle,
        facts.stepTitle,
        facts.description,
        facts.columns?.join(", "),
    ];
    return parts.flatMap((part) => (part === undefined || part.trim() === "" ? [] : [part.trim()])).join(" | ");
}

/** Whether the format of a file gives its column names in a header line. */
export function isTableFile(path: string): boolean {
    return isDelimitedFormat(fileFormatOf(path));
}

/**
 * The column names of a table from the first bytes of its file, or `undefined` for a file that is no delimited table
 * or that has no header line. `more` says that the file has bytes after `bytes`.
 */
export function tableColumnsOf(path: string, bytes: Uint8Array, more: boolean): string[] | undefined {
    const format = fileFormatOf(path);
    if (format === undefined || !isDelimitedFormat(format)) return undefined;
    const prefix = textPrefix(bytes, more);
    const names = prefix === undefined ? [] : (delimitedTable(prefix, format)?.header ?? []).filter((name) => name !== "").slice(0, MAX_TABLE_COLUMNS);
    return names.length > 0 ? names : undefined;
}

/** The column names of a table from one read of at most {@link READOUT_PREFIX_BYTES} of its open handle. */
export async function tableColumnsOfHandle(path: string, { handle, stats }: OpenedBelow): Promise<string[] | undefined> {
    const buffer = Buffer.alloc(Math.min(READOUT_PREFIX_BYTES, stats.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return tableColumnsOf(path, buffer.subarray(0, bytesRead), stats.size > bytesRead);
}

/**
 * The column names of the table at `relative` below `root`, from one confined read of at most
 * {@link READOUT_PREFIX_BYTES}. A file that is no table, or that is not below the root, gives `undefined`.
 */
export function readTableColumns(root: string, relative: string): ResultAsync<string[] | undefined, FsError> {
    if (!isTableFile(relative)) return okAsync(undefined);
    return openBelow(root, relative, "file", (opened) => tableColumnsOfHandle(relative, opened)).map((outcome) =>
        outcome.kind === "ok" ? outcome.value : undefined,
    );
}

export type FileIndexWriteDeps = {
    readonly pool: Querier;
    readonly embedding: EmbeddingProvider;
    readonly logger: Logger;
};

export type FileIndexWriteCounts = { readonly indexed: number; readonly failed: number };

function writeBatch(
    deps: FileIndexWriteDeps,
    owner: FileIndexOwner,
    session: AgentSession,
    batch: readonly FileIndexFacts[],
    options: FileIndexUpsertOptions,
): ResultAsync<FileIndexWritten, string> {
    return deps.embedding
        .embed(batch.map(fileIndexText), session)
        .mapErr((error) => `the embedding failed: ${error.message}`)
        .andThen((vectors) =>
            vectors.length === batch.length ? okAsync(vectors) : errAsync(`the embedding gave ${vectors.length} vectors for ${batch.length} rows`),
        )
        .andThen((vectors) =>
            upsertFileIndexRows(
                deps.pool,
                owner,
                batch.map((facts, index) => ({ ...facts, embedding: presentAt(vectors, index, "the vector of a row") })),
                options,
            ).mapErr(describeDbError),
        );
}

/**
 * Embed and write the rows of one owner, {@link FILE_INDEX_WRITE_BATCH} rows in each round trip. Best-effort: a batch
 * that fails is written again row by row, thus a row that the embedding or the store refuses costs only itself. A row
 * whose entry is not a staged path ({@link isStagedPath}) fails before its embedding. Each failed row is logged with
 * its entry and the length of its text, never with the text. The call never fails.
 */
export async function writeFileIndexRows(
    deps: FileIndexWriteDeps,
    owner: FileIndexOwner,
    session: AgentSession,
    rows: readonly FileIndexFacts[],
    options: FileIndexUpsertOptions = {},
): Promise<FileIndexWriteCounts> {
    let indexed = 0;
    let failed = 0;
    const accepted: FileIndexFacts[] = [];
    for (const row of rows) {
        if (isStagedPath(row.entry)) {
            accepted.push(row);
            continue;
        }
        failed++;
        deps.logger.warn("indexing failed", { entry: row.entry, textLength: fileIndexText(row).length, reason: "the entry is not a staged path" });
    }
    for (let start = 0; start < accepted.length; start += FILE_INDEX_WRITE_BATCH) {
        const batch = accepted.slice(start, start + FILE_INDEX_WRITE_BATCH);
        if (batch.length > 1) {
            const written = await writeBatch(deps, owner, session, batch, options);
            if (written.isOk()) {
                indexed += written.value.written;
                failed += written.value.refused;
                continue;
            }
        }
        for (const row of batch) {
            const written = await writeBatch(deps, owner, session, [row], options);
            if (written.isOk()) {
                indexed += written.value.written;
                failed += written.value.refused;
                continue;
            }
            failed++;
            deps.logger.warn("indexing failed", { entry: row.entry, textLength: fileIndexText(row).length, reason: written.error });
        }
    }
    if (failed > 0) deps.logger.warn("indexed with failures", { indexed, failed });
    return { indexed, failed };
}
