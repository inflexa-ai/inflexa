/**
 * The script tools of a report session: `read_table` over the pinned evidence, and `write_derived`, which pins a
 * derived table to the session.
 *
 * A script reshapes the evidence into the table that a block binds: a join, a pivot, or an aggregate. The script
 * runs in the VM of `run_script`, thus a derivation starts no container. A table over 16 MiB does not derive.
 *
 * `read_table` reads only a member of the served snapshot, and it refuses bytes whose hash is not the pinned hash.
 * `write_derived` keeps the rules of a session derivation: the output lands under the derived directory of the session,
 * each declared input must be a member, a name that the session holds is refused, and the record chains the
 * table to its inputs and to the code of the script.
 */

import { join } from "node:path";

import { ok, err, type Result } from "neverthrow";
import { z } from "zod";

import { createNoopLogger } from "../../lib/console-logger.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import type { TransactionQuerier } from "../../lib/db-result.js";
import type { Logger } from "../../lib/logger.js";
import type { ProvFactKeeper } from "../../provenance/recorder.js";
import { bindSessionEmit, type ProvenanceSeam } from "../../provenance/seam.js";
import { turnCallOf, type WritingTool } from "../../provenance/turn-call.js";
import { snapshotEntry } from "../../report-model/reference-resolver.js";
import type { DerivationRecord, DerivationSource, ReportSessionStateStore } from "../../state/report-session-state.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { isSafeId, reportSessionDerivedDir, reportSessionDir, type ResolveWorkspaceRoot } from "../../workspace/paths.js";
import { Sha256Schema } from "../../provenance/file-name.js";
import { defineTool, withCallRecordOnFailure, withToolCallRecord, type Tool, type ToolError, type WithToolCallRecord } from "../define-tool.js";
import { recordingReads } from "../lib/call-reads.js";
import { openReportThread, scriptRunOf, scriptTakenOver, type ReportSessionStateGateway } from "../report-authoring/authoring-tools.js";
import {
    ReadTableOutputSchema,
    readTableRows,
    rowsText,
    TABLE_CELL_BUDGET,
    tableFileName,
    type ScriptFileEffect,
    type WithReads,
} from "../script/file-tools.js";
import { DERIVED_FILE_CAP_BYTES } from "../script/scratch.js";
import { confinedWrite } from "../workspace/mutator.js";
import { syncWrittenFile, type SyncSessionFile } from "../../workspace/session-files.js";

export type ReportScriptToolsDeps = {
    readonly gateway: ReportSessionStateGateway;
    readonly workspaceFs: WorkspaceFilesystem;
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly derivations: Pick<ReportSessionStateStore, "appendDerivation">;
    readonly provenance?: ProvenanceSeam;
    /** Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "recordIn">;
    /** The notice of each derived table, owned by the thread of the session: the host copy, and in the assembled runtime the ledger row. */
    readonly syncSessionFile?: SyncSessionFile;
    readonly logger?: Logger;
};

function refused(error: string): Result<never, ToolError> {
    return err({ error, retryable: false });
}

const readTableInput = z.object({
    path: z.string().min(1).describe("The path of a pinned artifact or of a derived table of this session, as `list_pinned_artifacts` gives it."),
    columns: z.array(z.string()).min(1).optional().describe("Keep only these columns. Absent: each column."),
    offset: z.number().int().min(0).optional().describe("The first row to read, 0-based. Absent: 0."),
    limit: z.number().int().min(1).optional().describe("The most rows to read. Absent: each row from `offset`."),
});

type ReadTableOutput = {
    readonly path: string;
    readonly columns: readonly string[];
    readonly rowCount: number;
    readonly totalRows: number;
    readonly rows: readonly Record<string, string | number>[];
};

function createReadTableTool(deps: ReportScriptToolsDeps): Tool<z.infer<typeof readTableInput>, WithReads<ReadTableOutput>> {
    return defineTool({
        id: "read_table",
        concurrent: true,
        description:
            "Read one table of the pinned evidence as rows: CSV, TSV, JSON (an array of flat objects), or parquet, up to 16 MiB. " +
            "Each row is an object keyed by column, and a cell that holds a plain number reads as a number. " +
            `One read gives at most ${TABLE_CELL_BUDGET.toLocaleString("en-US")} cells (rows times columns): name the columns that you need, and read a large table in pages with \`offset\` and \`limit\`. ` +
            "A larger table does not derive; tell the user which table is absent.",
        inputSchema: readTableInput,
        outputSchema: ReadTableOutputSchema,
        view: "none",
        describeCall: ({ path }) => path,
        describeResult: (_input, result) => `${String(result.rowCount)} rows`,
        execute: ({ path, columns, offset, limit }, ctx) =>
            recordingReads(async (onRead): Promise<Result<ReadTableOutput, ToolError>> => {
                const opened = await openReportThread(deps.gateway, ctx.session);
                if (opened.isErr()) return refused(opened.error.detail);
                const entry = snapshotEntry(opened.value.state.snapshot, path);
                if (entry === undefined)
                    return refused(`the pinned evidence of this session holds no artifact at ${path}; list_pinned_artifacts gives the paths`);
                const table = await readTableRows({
                    workspaceFs: deps.workspaceFs,
                    session: ctx.session,
                    path,
                    columns,
                    offset,
                    limit,
                    tooLarge: "a larger table does not derive",
                    onRead,
                    signal: ctx.signal,
                });
                if (table.isErr()) return refused(table.error);
                const { hash, rows, totalRows } = table.value;
                if (hash !== entry.hash) return refused(`${path} changed after the session pinned it, thus its bytes are not the evidence of this session`);
                return ok({ path, columns: table.value.columns, rowCount: rows.length, totalRows, rows });
            }),
    });
}

const writeDerivedInput = z.object({
    name: z
        .string()
        .min(1)
        .describe(
            "The file name of the table, with no directory, for example 'yield_by_group.csv'. The extension picks the format: .csv, .tsv, or .json. No extension gives .csv.",
        ),
    rows: z
        .array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])))
        .describe("The rows of the table, each an object keyed by column."),
    inputs: z.array(z.string()).min(1).describe("The path of each pinned table that the script read for this table. The record pins the hash of each one."),
});

const DerivedOutputSchema = z.object({ path: z.string(), hash: z.string(), columns: z.array(z.string()).readonly() });

type DerivedOutput = WithToolCallRecord<{ readonly path: string; readonly hash: string; readonly columns: readonly string[] }, ScriptFileEffect>;

function createWriteDerivedTool(deps: ReportScriptToolsDeps): Tool<z.infer<typeof writeDerivedInput>, DerivedOutput> {
    const logger = (deps.logger ?? createNoopLogger()).named("report-write-derived");
    const observe = bindSessionEmit(deps.provenance, logger);

    return defineTool({
        id: "write_derived" satisfies WritingTool,
        description:
            "Pin one derived table to this session, and give its path for a block to bind. " +
            "Name each pinned table that the script read in `inputs`. A name that this session already holds is refused, thus a second derivation of one table takes a new name.",
        inputSchema: writeDerivedInput,
        outputSchema: DerivedOutputSchema,
        view: "none",
        describeCall: ({ name }) => name,
        describeResult: (_input, result) => result.path,
        execute: async ({ name: givenName, rows, inputs }, ctx): Promise<Result<DerivedOutput, ToolError>> => {
            const name = tableFileName(givenName);
            if (ctx.script === undefined) return refused("write_derived runs inside a script only");
            const opened = await openReportThread(deps.gateway, ctx.session);
            if (opened.isErr()) return refused(opened.error.detail);
            const { threadId, analysisId, state } = opened.value;

            const dir = reportSessionDerivedDir(threadId);
            const outputPath = `${dir}/${name}`;

            if (!isSafeId(name)) return refused("the name is one file name, with no directory, no separator, and no traversal");
            const text = rowsText(name, rows);
            if (text === undefined) return refused(`${name} names no table format: end the name in .csv, .tsv, or .json`);
            const bytes = Buffer.byteLength(text, "utf8");
            if (bytes > DERIVED_FILE_CAP_BYTES)
                return refused(`the table is ${String(bytes)} bytes, and the cap of a derived table is ${String(DERIVED_FILE_CAP_BYTES)} bytes`);

            const sources: DerivationSource[] = [];
            for (const path of new Set(inputs)) {
                const entry = snapshotEntry(state.snapshot, path);
                if (entry === undefined) return refused(`the pinned evidence of this session holds no artifact at ${path}`);
                sources.push({ path, hash: entry.hash });
            }
            if (snapshotEntry(state.snapshot, outputPath) !== undefined) {
                return refused(`the evidence of this session already holds ${outputPath}, thus this table takes a new name`);
            }

            const { provRecorder } = deps;
            const call = provRecorder && { ...turnCallOf(ctx), threadId };
            const workspaceRoot = await deps.resolveWorkspaceRoot(analysisId);
            const landed = await confinedWrite({
                workspaceRoot,
                analysisId,
                workingDir: join(workspaceRoot, dir),
                path: name,
                content: text,
                invocationId: ctx.invocationId,
                beforeLand: undefined,
                sessionDir: reportSessionDir(threadId),
            });
            if (landed.status !== "ok") return refused(`the write of ${outputPath} was refused (${landed.status})`);

            const record: DerivationRecord = {
                outputPath,
                outputHash: computeSha256(landed.bytes),
                sources,
                scriptHash: computeSha256(Buffer.from(ctx.script.code, "utf8")),
                script: ctx.script.code,
                scriptName: ctx.script.description,
            };
            // The table is on the disk from here, thus a failure names it too.
            const effect: ScriptFileEffect = { writes: [{ path: outputPath, hash: Sha256Schema.parse(record.outputHash), size: landed.bytes.length }] };
            const failed = (failure: ToolError): Result<never, ToolError> => err(withCallRecordOnFailure(failure, effect));
            const { outputHash, scriptHash } = record;
            // A script whose table has a record does not run again, thus the notice comes first.
            await syncWrittenFile(deps.syncSessionFile, logger, {
                session: ctx.session,
                owner: { kind: "thread", threadId },
                path: outputPath,
                hash: outputHash,
                size: landed.bytes.length,
                content: landed.bytes,
            });
            const fact = call && ({ type: "report_derivation_run", ...call, outputPath, outputHash, scriptHash, sources } as const);
            const also = fact && ((client: TransactionQuerier) => provRecorder.recordIn(client, [fact]));
            const script = scriptRunOf(ctx);
            const appended = await deps.derivations.appendDerivation(threadId, record, also, script && { ...script, changes: [`derive ${outputPath}`] });
            if (appended.isErr()) {
                logger.error("the derivation record did not land", { threadId, ...logger.errorFields(appended.error.cause) });
                return failed({ error: "the derivation record did not land, thus the table is not evidence of this session", retryable: true });
            }
            if (appended.value === "duplicate")
                return failed({ error: `another turn recorded ${outputPath} first, thus this table takes a new name`, retryable: false });
            if (appended.value === "taken-over") return failed(scriptTakenOver());
            if (appended.value === "absent") return failed({ error: "no report session state row exists to hold the derivation", retryable: false });
            observe({ type: "run-derivation", analysisId, threadId, by: ctx.by, outputPath, outputHash, scriptHash, sources }, ctx.session);
            const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
            return ok(withToolCallRecord({ path: outputPath, hash: outputHash, columns }, effect));
        },
    });
}

/** The script tools of a report session. */
export function createReportScriptTools(deps: ReportScriptToolsDeps): Tool[] {
    return [createReadTableTool(deps), createWriteDerivedTool(deps)];
}
