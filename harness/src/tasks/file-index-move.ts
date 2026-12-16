/**
 * The file index of an analysis follows the project of the scope that a host gives.
 *
 * Where the harness takes an analysis scope from a host (the open of a chat turn, the launch of a run), it moves the
 * analysis to the project of the scope: one statement on the record of the project of the analysis, and no row of the
 * index changes. Then it starts the move of the per-analysis table of an earlier release (`search_<analysisId>`) into
 * `cortex_file_index`, when that table exists.
 *
 * The move of an old table is a durable workflow, keyed by the analysis: its workflow id names the analysis, thus a
 * second start gives the first workflow and moves nothing. It reads the old table in pages. Each page is one step: it
 * maps the metadata of each row to the columns of the index, embeds the composed text again, writes each row whose key
 * the index does not hold, and deletes the rows that it took from the old table. A write records the project of its
 * start only for an analysis with no record, thus a move of the analysis during the workflow stays. A
 * writer of this release can write a row of the same key during the move, and that row is newer than each old row,
 * thus it stays. The last step drops the old table when it holds no row. Until the workflow ends, a search of the
 * analysis gives fewer hits, never an error.
 *
 * Two analysis ids can name one old table (`a-b` and `a_b` both give `search_a_b`). Thus a page takes only the rows
 * whose vector id or path names this analysis, or names no analysis, and it leaves each row of another analysis in the
 * table for the move of that analysis.
 */

import { DBOS, type WorkflowStatusString } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { scopeRefusal } from "../auth/scope.js";
import type { AgentSession, RunSession } from "../auth/types.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { DbError } from "../lib/db-result.js";
import { deliverNotice, passGate } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { ProviderError } from "../providers/errors.js";
import type { EmbeddingProvider } from "../providers/types.js";
import type { Querier } from "../state/db.js";
import { FILE_INDEX_WRITE_BATCH, fileIndexText, fileIndexTier, type FileIndexFacts } from "../workspace/file-index-writes.js";
import {
    deleteOldSearchRows,
    dropOldSearchTable,
    FILE_INDEX_TYPES,
    moveFileIndexOfAnalysis,
    oldSearchTableExists,
    readOldSearchRows,
    upsertFileIndexRows,
    type FileIndexOwner,
    type FileIndexRow,
    type FileIndexType,
    type FileIndexWritten,
    type OldSearchRow,
} from "../state/file-index.js";

/** The registered name of the workflow that moves an old table. */
export const FILE_INDEX_MOVE_WORKFLOW = "file-index-move";

/** The moves of the old table of one analysis that the opens of the analysis start at most. */
export const FILE_INDEX_MOVE_ATTEMPTS = 3;

/** The id of the move `attempt` (from 1) of the old table of an analysis. */
export function fileIndexMoveWorkflowId(analysisId: string, attempt: number): string {
    return `${FILE_INDEX_MOVE_WORKFLOW}:${analysisId}:${attempt}`;
}

/** The end states of a move that did not move the table. The next open of the analysis starts the next attempt. */
const FAILED_MOVE: ReadonlySet<string> = new Set<WorkflowStatusString>(["ERROR", "MAX_RECOVERY_ATTEMPTS_EXCEEDED", "CANCELLED"]);

const MOVE_PROVENANCE = { agentId: FILE_INDEX_MOVE_WORKFLOW, callPath: [FILE_INDEX_MOVE_WORKFLOW] } as const;

/** The embedding requests of one page that run at the same time. */
const EMBED_WIDTH = 4;

const PAGE_RETRY = { retriesAllowed: true, maxAttempts: 5, intervalSeconds: 2, backoffRate: 2 } as const;

const PATTERN_TYPES: ReadonlySet<FileIndexType> = new Set(["input-group", "input-dimension", "input-kind"]);

const RUN_FILE_TYPES: ReadonlySet<FileIndexType> = new Set(["output", "summary", "synthesis"]);

export type FileIndexMoveInput = {
    readonly analysisId: string;
    readonly projectId: string;
    /** The durable session of the move: the embedding of the rows runs under it. */
    readonly runSession: RunSession;
};

/** What a move did, in counts of the rows of the old table. */
export type FileIndexMoveOutcome = {
    readonly moved: number;
    /** A row of a type that the index does not hold, for example the `profile` type of an early release. */
    readonly droppedType: number;
    /** A row whose embedding request the provider refused for its input. */
    readonly unembedded: number;
    /** A row that a check of the index refused. */
    readonly refused: number;
    /** A row whose key the index held already, from a writer during the move or from an earlier try of the page. */
    readonly superseded: number;
    /** A moved row whose vector id and path name no analysis. */
    readonly unprefixed: number;
    /** A row of another analysis whose id gives the same old table. It stays in the old table. */
    readonly foreign: number;
    readonly tableDropped: boolean;
};

export type FileIndexMoveWorkflow = (input: FileIndexMoveInput) => Promise<FileIndexMoveOutcome>;

export type FileIndexMoveDeps = {
    readonly pool: Querier;
    readonly embedding: EmbeddingProvider;
    readonly runAuthorizer: RunAuthorizer;
    readonly logger?: Logger;
};

/** The session of a scope that a host gives. */
export type ScopeSession = Pick<AgentSession, "identity" | "auth" | "scope">;

/**
 * Move the analysis of the scope to the project of the scope, and start the move of its old table. A failure is logged,
 * and it never fails the caller.
 */
export type MoveFileIndexToScope = (session: ScopeSession) => Promise<void>;

/** What a page does with one row of an old table. */
export type OldRowFate =
    | { readonly kind: "move"; readonly row: FileIndexFacts; readonly text: string; readonly unprefixed: boolean }
    | { readonly kind: "drop" }
    | { readonly kind: "foreign" };

function textField(metadata: Readonly<Record<string, unknown>>, key: string): string | undefined {
    const value = metadata[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

type Below = { readonly kind: "below"; readonly rest: string } | { readonly kind: "other" } | { readonly kind: "relative" };

/** Where a vector id or a path of an old row points: below the root of the analysis, below another root, or nowhere. */
function belowAnalysis(analysisId: string, value: string): Below {
    if (!value.startsWith("/")) return { kind: "relative" };
    const prefix = `/${analysisId}/`;
    return value.startsWith(prefix) ? { kind: "below", rest: value.slice(prefix.length) } : { kind: "other" };
}

/**
 * Map one row of the old table of an analysis to a row of the index. `metadata.text`, the text that the old row
 * embedded, becomes the description. The type, the path, the run, the step, the data type, the format, and the facts
 * of a pattern keep their fields.
 */
export function oldRowFate(analysisId: string, old: OldSearchRow): OldRowFate {
    const { metadata } = old;
    const path = textField(metadata, "path");
    const byId = belowAnalysis(analysisId, old.vectorId);
    const byPath = path === undefined ? ({ kind: "relative" } as const) : belowAnalysis(analysisId, path);
    if (byId.kind === "other" || byPath.kind === "other") return { kind: "foreign" };

    const type = FILE_INDEX_TYPES.find((known) => known === metadata.type);
    // An entity of an older profile has the type of an input file, and it names no file.
    if (type === undefined || (type === "input" && metadata.entity !== undefined)) return { kind: "drop" };

    const idRest = byId.kind === "below" ? byId.rest : old.vectorId;
    const pattern = PATTERN_TYPES.has(type);
    const entry = pattern ? idRest : byPath.kind === "below" ? byPath.rest : (path ?? idRest);
    const runId = textField(metadata, "runId") ?? textField(metadata, "producerRun");
    const stepId = textField(metadata, "stepId") ?? textField(metadata, "producerStep");
    const { text: _text, type: _type, ...facts } = metadata;
    const row: FileIndexFacts = {
        type,
        entry,
        ownerKind: RUN_FILE_TYPES.has(type) && runId !== undefined ? "run" : undefined,
        runId,
        stepId,
        tier: pattern ? undefined : fileIndexTier(entry),
        description: textField(metadata, "text") ?? "",
        dataType: textField(metadata, "dataType"),
        format: textField(metadata, "format"),
        details: pattern ? facts : undefined,
    };
    return { kind: "move", row, text: fileIndexText(row), unprefixed: byId.kind !== "below" && byPath.kind !== "below" };
}

/** A provider error that names the input of the request, not the provider: the same request fails again. */
function refusesInput(error: ProviderError): boolean {
    return error.type === "provider" && !error.retryable;
}

/**
 * The embedding of each text, or `undefined` for a text whose request the provider refused for its input. A batch that
 * the provider refused is sent again one text at a time, thus one text costs only its own row. Each other failure
 * throws, and the step tries the page again.
 */
async function embedEach(embedding: EmbeddingProvider, texts: readonly string[], session: RunSession): Promise<(number[] | undefined)[]> {
    const one = async (text: string): Promise<number[] | undefined> => {
        const result = await embedding.embed([text], session);
        if (result.isErr() && refusesInput(result.error)) return undefined;
        return unwrapOrThrow(result)[0];
    };
    const batches: string[][] = [];
    for (let start = 0; start < texts.length; start += FILE_INDEX_WRITE_BATCH) batches.push(texts.slice(start, start + FILE_INDEX_WRITE_BATCH));
    const embedded = await allWithConcurrency(
        batches.map((batch) => async (): Promise<(number[] | undefined)[]> => {
            const result = await embedding.embed(batch, session);
            if (result.isErr() && refusesInput(result.error) && batch.length > 1) {
                const each: (number[] | undefined)[] = [];
                for (const text of batch) each.push(await one(text));
                return each;
            }
            if (result.isErr() && refusesInput(result.error)) return [undefined];
            const vectors = unwrapOrThrow(result);
            if (vectors.length !== batch.length) throw new Error(`the embedding gave ${vectors.length} vectors for ${batch.length} texts`);
            return vectors;
        }),
        EMBED_WIDTH,
    );
    return embedded.flat();
}

/**
 * Write each row of a page whose key the index does not hold. When a check of the index refuses the page, each row is
 * written alone and each refused row is counted.
 */
async function writeRows(pool: Querier, owner: FileIndexOwner, rows: readonly FileIndexRow[]): Promise<FileIndexWritten> {
    const isRefusal = (error: DbError): boolean => error.type === "constraint_violation";
    const options = { keepExistingRows: true };
    const page = await upsertFileIndexRows(pool, owner, rows, options);
    if (page.isOk()) return page.value;
    if (!isRefusal(page.error)) unwrapOrThrow(page);
    let written = 0;
    let refused = 0;
    for (const row of rows) {
        const alone = await upsertFileIndexRows(pool, owner, [row], options);
        if (alone.isErr() && !isRefusal(alone.error)) unwrapOrThrow(alone);
        if (alone.isErr()) refused += 1;
        else {
            written += alone.value.written;
            refused += alone.value.refused;
        }
    }
    return { written, refused };
}

type PageMoved = Omit<FileIndexMoveOutcome, "tableDropped"> & { readonly next: number | null };

/** Move one page of the old table, after the id `after`. A page that runs again writes no row that its earlier try wrote. */
async function movePage(deps: FileIndexMoveDeps, input: FileIndexMoveInput, after: number): Promise<PageMoved> {
    const { analysisId, projectId } = input;
    const page = unwrapOrThrow(await readOldSearchRows(deps.pool, analysisId, after));
    const fates = page.rows.map((row) => ({ id: row.id, fate: oldRowFate(analysisId, row) }));
    const moves = fates.flatMap(({ fate }) => (fate.kind === "move" ? [fate] : []));
    const vectors = await embedEach(
        deps.embedding,
        moves.map((move) => move.text),
        input.runSession,
    );
    const rows = moves.flatMap((move, index) => {
        const vector = vectors[index];
        return vector === undefined ? [] : [{ ...move.row, embedding: vector }];
    });
    const { written, refused } = await writeRows(deps.pool, { kind: "analysis", analysisId, projectId }, rows);
    const taken = fates.flatMap(({ id, fate }) => (fate.kind === "foreign" ? [] : [id]));
    unwrapOrThrow(await deleteOldSearchRows(deps.pool, analysisId, taken));
    return {
        next: page.next,
        moved: written,
        droppedType: fates.filter(({ fate }) => fate.kind === "drop").length,
        unembedded: moves.length - rows.length,
        refused,
        superseded: rows.length - written - refused,
        unprefixed: moves.filter((move, index) => move.unprefixed && vectors[index] !== undefined).length,
        foreign: fates.filter(({ fate }) => fate.kind === "foreign").length,
    };
}

/** Drop the old table when it holds no row: a table that still holds rows of another analysis stays for the move of that analysis. */
function dropWhenEmpty(pool: Querier, analysisId: string): ResultAsync<boolean, DbError> {
    return readOldSearchRows(pool, analysisId, 0, 1).andThen((page) => (page.rows.length === 0 ? dropOldSearchTable(pool, analysisId) : okAsync(false)));
}

/** The body of the move of the old table of an analysis. It runs inside its workflow, whose id names the analysis. */
export async function runFileIndexMoveBody(deps: FileIndexMoveDeps, input: FileIndexMoveInput): Promise<FileIndexMoveOutcome> {
    const logger = (deps.logger ?? createNoopLogger()).named("file-index-move").with({ analysisId: input.analysisId, projectId: input.projectId });
    const revoke = (reason: string): Promise<boolean> =>
        DBOS.runStep(() => deliverNotice(logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(input.runSession, reason)), {
            name: "file-index-move.revoke",
        });

    let totals: PageMoved = { next: 0, moved: 0, droppedType: 0, unembedded: 0, refused: 0, superseded: 0, unprefixed: 0, foreign: 0 };
    let tableDropped: boolean;
    try {
        for (let after = totals.next; after !== null; after = totals.next) {
            const from = after;
            const page = await DBOS.runStep(() => movePage(deps, input, from), { name: "file-index-move.page", ...PAGE_RETRY });
            totals = {
                next: page.next,
                moved: totals.moved + page.moved,
                droppedType: totals.droppedType + page.droppedType,
                unembedded: totals.unembedded + page.unembedded,
                refused: totals.refused + page.refused,
                superseded: totals.superseded + page.superseded,
                unprefixed: totals.unprefixed + page.unprefixed,
                foreign: totals.foreign + page.foreign,
            };
        }
        tableDropped = await DBOS.runStep(async () => unwrapOrThrow(await dropWhenEmpty(deps.pool, input.analysisId)), {
            name: "file-index-move.drop",
            ...PAGE_RETRY,
        });
    } catch (error) {
        await revoke("file-index-move-failed");
        throw error;
    }
    await revoke("file-index-move-done");

    const { next: _next, ...counts } = totals;
    const outcome: FileIndexMoveOutcome = { ...counts, tableDropped };
    if (outcome.unprefixed > 0 || outcome.foreign > 0 || outcome.unembedded > 0 || outcome.refused > 0) {
        logger.warn("the old index of the analysis moved with exceptions", { ...outcome });
    } else {
        logger.info("the old index of the analysis moved", { ...outcome });
    }
    return outcome;
}

/** Register the workflow that moves an old table. Call it before DBOS launches. */
export function registerFileIndexMove(deps: FileIndexMoveDeps): { readonly workflow: FileIndexMoveWorkflow; readonly moveToScope: MoveFileIndexToScope } {
    const workflow: FileIndexMoveWorkflow = DBOS.registerWorkflow((input: FileIndexMoveInput) => runFileIndexMoveBody(deps, input), {
        name: FILE_INDEX_MOVE_WORKFLOW,
    });
    return { workflow, moveToScope: fileIndexScopeMove({ ...deps, workflow }) };
}

/** An analysis that an embedder moves to another project: the analysis and the project that it moves to. */
export type FileIndexProjectMove = { readonly analysisId: string; readonly projectId: string };

/** Why {@link moveFileIndexToProject} moved nothing: an id that a scope refuses ({@link scopeRefusal}), or the store. */
export type FileIndexProjectMoveRefusal = { readonly kind: "invalid"; readonly reason: string } | { readonly kind: "store_failed"; readonly cause: DbError };

/**
 * Move the analysis to the project at once, in one statement on the record of its project. Gives `true` when the
 * project of the analysis changed, also for the first record of an analysis, and `false` when the analysis has that
 * project already. No row of the index changes. An embedder calls it when it moves an analysis to another project
 * outside a turn: the open of a turn and the approval of a plan make the same move, but only at their next call. A
 * writer that started under the old project, for example the move of an old table, does not move the analysis back.
 */
export function moveFileIndexToProject(pool: Querier, move: FileIndexProjectMove): ResultAsync<boolean, FileIndexProjectMoveRefusal> {
    const reason = scopeRefusal({ kind: "analysis", analysisId: move.analysisId, projectId: move.projectId });
    if (reason !== undefined) return errAsync({ kind: "invalid", reason });
    return moveFileIndexOfAnalysis(pool, move.analysisId, move.projectId).mapErr((cause): FileIndexProjectMoveRefusal => ({ kind: "store_failed", cause }));
}

export type FileIndexScopeMoveDeps = {
    readonly pool: Querier;
    readonly runAuthorizer: RunAuthorizer;
    readonly workflow: FileIndexMoveWorkflow;
    readonly logger?: Logger;
};

/** The move of the file index at a scope that a host gives. See {@link MoveFileIndexToScope}. */
export function fileIndexScopeMove(deps: FileIndexScopeMoveDeps): MoveFileIndexToScope {
    const log = (deps.logger ?? createNoopLogger()).named("file-index-move");
    return async (session) => {
        if (session.scope.kind !== "analysis") return;
        const { analysisId, projectId } = session.scope;
        const logger = log.with({ analysisId, projectId });

        const moved = await moveFileIndexOfAnalysis(deps.pool, analysisId, projectId);
        if (moved.isErr()) logger.warn("the file index of the analysis did not move to the project of the scope", { op: moved.error.op });
        else if (moved.value) logger.info("the file index of the analysis moved to the project of the scope");

        const present = await oldSearchTableExists(deps.pool, analysisId);
        if (present.isErr()) {
            logger.warn("the old index of the analysis could not be found", { op: present.error.op });
            return;
        }
        if (!present.value) return;

        // A started move holds a run session until its end, thus a move that runs or that ended well gets no second one.
        // A failed move gets the next attempt, up to the last: the first attempt id that no workflow holds.
        const attemptIds = Array.from({ length: FILE_INDEX_MOVE_ATTEMPTS }, (_, index) => fileIndexMoveWorkflowId(analysisId, index + 1));
        let attempt: number;
        try {
            const moves = await DBOS.listWorkflows({ workflowIDs: attemptIds, loadInput: false, loadOutput: false });
            if (moves.some((move) => !FAILED_MOVE.has(move.status))) return;
            const taken = new Set(moves.map((move) => move.workflowID));
            attempt = attemptIds.findIndex((id) => !taken.has(id)) + 1;
        } catch (cause) {
            logger.warn("the move of the old index could not be read", logger.errorFields(cause));
            return;
        }
        if (attempt === 0) {
            logger.warn("the old index of the analysis did not move after the last attempt", { attempts: FILE_INDEX_MOVE_ATTEMPTS });
            return;
        }
        const workflowId = fileIndexMoveWorkflowId(analysisId, attempt);
        const authorized = await passGate(
            "RunAuthorizer.authorize",
            deps.runAuthorizer.authorize({
                auth: session.auth,
                scope: { kind: "analysis", analysisId, projectId },
                provenance: MOVE_PROVENANCE,
                frame: { runId: FILE_INDEX_MOVE_WORKFLOW },
            }),
        );
        if (authorized.isErr()) {
            logger.warn("the move of the old index was not authorized", { kind: authorized.error.kind, reason: authorized.error.reason });
            return;
        }
        try {
            await DBOS.startWorkflow(deps.workflow, { workflowID: workflowId })({ analysisId, projectId, runSession: authorized.value });
        } catch (cause) {
            logger.warn("the move of the old index did not start", logger.errorFields(cause));
            await deliverNotice(logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(authorized.value, "file-index-move-not-started"));
        }
    };
}
