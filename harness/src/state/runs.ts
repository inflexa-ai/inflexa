/**
 * `cortex_runs` operations — run lifecycle, dedup, run-mandate persistence. oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
 *
 * Every read/write returns `ResultAsync<T, DbError>` — a driver failure rides
 * the err channel, absence rides ok (`ok(null)` / `ok([])`). The lone exception
 * is `insertRun`'s dedup collision: `RunDedupCollisionError` is a control-flow
 * signal (the caller recovers via `queryActiveRun`), not a storage failure, so
 * it is thrown verbatim ABOVE the Result boundary rather than mapped to a
 * `DbError`. Every other write maps SQLSTATE 23505/23503/23502/23514 to
 * `err(constraint_violation)` via `tryMutation`.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";

import { stripNulCharacters } from "../input-sanitization.js";
import type { DbError } from "../lib/db-result.js";
import { tryMutation, tryQuery } from "../lib/db-result.js";
import { parseJsonAs } from "../lib/parse-json.js";
import { parseUnknownRecord, UnknownArraySchema } from "../lib/unknown-containers.js";
import { z } from "zod";
import type { ExecuteAnalysisInput } from "../workflows/execute-analysis.js";
import type { Querier } from "./db.js";
import { CortexRunRowSchema, type CortexRunRow, type SynthesisStatus } from "./schema.js";

/**
 * The row-reading surface of this module: one query over the text or config form, whose rows the mapRunRow
 * parser types. A computed test fake satisfies this shape directly, where the row-generic of `Querier`
 * cannot be implemented by a fake that computes its rows.
 */
export type RunRowQuerier = {
    query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export type InsertRunInput = {
    runId: string;
    analysisId: string;
    threadId?: string | null;
    workflowName: string;
    planId?: string | null;
    retriedFromRunId?: string | null;
    mandateId?: string | null; // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
    /** The user id of the person who starts the run. Absent gives a null `user_id`. */
    userId?: string | null;
    /** The start time as an ISO string. Without it, the row gets the clock of the host. */
    startedAt?: string;
};

export type RunReservation = {
    readonly row: CortexRunRow;
    readonly inserted: boolean;
};

/** Bounded run rows paired with the true count before limit/offset. */
export type RunPage = {
    readonly runs: CortexRunRow[];
    readonly total: number;
};

/** Persisted plan-approval metadata stored on a run launch intent so boot recovery can replay `approve-plan` provenance. */
export type RunLaunchApproval = {
    readonly threadId: string;
    readonly approvedAtMs: number;
    readonly approvedBy: string;
    /** Optional host-supplied pseudonymous provenance actor id, or `null` when explicitly anonymous. */
    readonly actorId?: string | null;
};

export type SaveRunLaunchIntentOpts = {
    /** The stable DBOS executor id of the writer. Only the boot of this executor resumes, fails, or deletes the intent. */
    readonly ownerExecutorId: string;
    readonly approval?: RunLaunchApproval;
};

/** Options for {@link deleteRunLaunchIntent}. */
export type DeleteRunLaunchIntentOpts = {
    /** When `true`, delete only if `approval_json IS NULL` so an un-replayed plan-approval intent stays intact. */
    readonly onlyWithoutApproval?: boolean;
};

export type PendingRunLaunchIntent = {
    readonly runId: string;
    readonly inputJson: unknown;
    readonly approvalJson: unknown;
    readonly ownerExecutorId: string;
    readonly attempts: number;
    readonly createdAt: string;
};

/** An intent that {@link failExhaustedRunLaunchIntents} removed, with the input that holds the session of its run. */
export type FailedRunLaunchIntent = {
    readonly runId: string;
    readonly inputJson: unknown;
};

export type ResolvedRunLaunchIntent = {
    readonly runId: string;
    readonly analysisId: string;
    readonly planId: string | null;
    readonly status: string;
    readonly approvalJson: unknown;
    readonly hasWorkflow: boolean;
};

export class RunIdentityCollisionError extends Error {
    constructor(readonly runId: string) {
        super(`run id ${runId} already belongs to another analysis`);
        this.name = "RunIdentityCollisionError";
    }
}

/**
 * Raised when `insertRun` collides with the partial-unique index
 * `idx_cortex_runs_active_plan` — i.e., an active run already exists for
 * `(analysisId, planId)`. Callers SHOULD recover via `queryActiveRun` and
 * return the existing `runId` instead of starting a fresh workflow.
 */
export class RunDedupCollisionError extends Error {
    constructor(
        readonly analysisId: string,
        readonly planId: string | null,
    ) {
        super(`active run already exists for (analysisId=${analysisId}, planId=${planId ?? "null"})`);
        this.name = "RunDedupCollisionError";
    }
}

/**
 * Insert the run row. On the partial-unique index collision
 * (`idx_cortex_runs_active_plan`) the function throws `RunDedupCollisionError`
 * verbatim — a control-flow signal the caller recovers from via
 * `queryActiveRun`, NOT a `DbError`. The throw rides out of the `ResultAsync`
 * as a rejected promise (so an `await insertRun(...).match(...)`-free caller
 * sees the same exception it always did); every other driver failure stays in
 * the err channel as a `DbError`.
 */
export function insertRun(pool: Querier, input: InsertRunInput): ResultAsync<void, DbError> {
    const now = input.startedAt ?? new Date().toISOString();
    return tryMutation("runs.insertRun", async () => {
        await pool.query({
            text: `INSERT INTO cortex_runs
            (run_id, analysis_id, thread_id, workflow_name,
             status, started_at, plan_id, mandate_id, user_id, retried_from_run_id) -- oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
            VALUES ($1, $2, $3, $4, 'running', $5, $6, $7, $8, $9)`,
            values: [
                input.runId,
                input.analysisId,
                input.threadId ?? null,
                input.workflowName,
                now,
                input.planId ?? null,
                input.mandateId ?? null, // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
                input.userId ?? null,
                input.retriedFromRunId ?? null,
            ],
        });
    }).mapErr((e) => {
        // The dedup collision is control flow, not a storage failure — re-throw it
        // verbatim ABOVE the Result boundary so the caller's existing
        // catch(RunDedupCollisionError) path still fires. `mapErr` runs in the
        // ResultAsync's promise body, so the throw surfaces as a rejection.
        if (isPartialUniqueViolation(e.cause)) {
            throw new RunDedupCollisionError(input.analysisId, input.planId ?? null);
        }
        return e;
    });
}

/** Reserve a deterministic run id, treating same-analysis PK conflict as redelivery. */
export function reserveRunById(pool: Querier, input: InsertRunInput): ResultAsync<RunReservation, DbError> {
    const now = input.startedAt ?? new Date().toISOString();
    return tryMutation("runs.reserveRunById", async () => {
        const result = await pool.query({
            text: `INSERT INTO cortex_runs
            (run_id, analysis_id, thread_id, workflow_name,
             status, started_at, plan_id, mandate_id, user_id, retried_from_run_id)
            VALUES ($1, $2, $3, $4, 'running', $5, $6, $7, $8, $9)
            ON CONFLICT (run_id) DO NOTHING
            RETURNING run_id`,
            values: [
                input.runId,
                input.analysisId,
                input.threadId ?? null,
                input.workflowName,
                now,
                input.planId ?? null,
                input.mandateId ?? null,
                input.userId ?? null,
                input.retriedFromRunId ?? null,
            ],
        });
        return (result.rowCount ?? 0) > 0;
    }).andThen((inserted) =>
        tryQuery("runs.reserveRunById.reload", async () => {
            const result = await pool.query({
                text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                       status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                       mandate_id, plan_id, user_id, retried_from_run_id
                FROM cortex_runs
                WHERE run_id = $1`,
                values: [input.runId],
            });
            return result.rows[0] ?? null;
        }).map((row) => {
            if (!row || row.analysis_id !== input.analysisId) throw new RunIdentityCollisionError(input.runId);
            return { row: mapRunRow(row), inserted };
        }),
    );
}

/** The two pg error fields a dedup collision is read from; a driver error is an `Error` carrying them as own fields. */
const PgErrorIdentitySchema = z.object({ code: z.string(), constraint: z.string() });

function isPartialUniqueViolation(err: unknown): boolean {
    const parsed = PgErrorIdentitySchema.safeParse(err);
    return parsed.success && parsed.data.code === "23505" && parsed.data.constraint === "idx_cortex_runs_active_plan";
}

/**
 * Recover the active run row for `(analysisId, planId)` after `insertRun`
 * raises `RunDedupCollisionError`. The partial-unique index guarantees at
 * most one match.
 */
export function queryActiveRun(pool: Querier, analysisId: string, planId: string | null): ResultAsync<CortexRunRow | null, DbError> {
    return tryQuery("runs.queryActiveRun", async () => {
        const result = await pool.query({
            text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                   status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                   mandate_id, plan_id, user_id, retried_from_run_id -- oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
            FROM cortex_runs
            WHERE analysis_id = $1
              AND plan_id IS NOT DISTINCT FROM $2
              AND status = 'running'`,
            values: [analysisId, planId],
        });
        const row = result.rows[0];
        return row ? mapRunRow(row) : null;
    });
}

/** The optional text filter of the run reads. */
export type RunTextFilter = {
    /** A part of the run id or of the plan title, with no regard to case. Each character matches only itself. */
    q?: string;
};

/**
 * The SQL condition of the text filter `q` for the bound placeholder `placeholder`. A run matches when its id holds the
 * text, or when the `title` of the plan of the same analysis holds it. `strpos` is the test, because `LIKE` would turn
 * `%` and `_` of the input into wildcards. The `analysis_id` condition keeps the plan of a different analysis out, the
 * same scope as `loadPlan`.
 */
function runTextCondition(placeholder: string): string {
    return `(strpos(lower(run_id), lower(${placeholder}::text)) > 0
              OR EXISTS (SELECT 1 FROM cortex_plans p
                         WHERE p.plan_id = cortex_runs.plan_id
                           AND p.analysis_id = cortex_runs.analysis_id
                           AND jsonb_typeof(p.plan -> 'title') = 'string'
                           AND strpos(lower(p.plan ->> 'title'), lower(${placeholder}::text)) > 0))`;
}

/**
 * Every NON-TERMINAL run of an analysis, newest-first and deliberately unbounded.
 *
 * The counterpart to {@link queryRunsByAnalysis}, which answers "the newest N runs" — a windowed
 * question, and the wrong one for a host driving live surfaces. Ordering by `started_at DESC` and
 * capping means the run most worth watching is the first to fall out: a long analysis still going
 * while ten short ones start and finish after it leaves the window entirely, so a host reading only
 * that window loses its progress AND never learns it terminated.
 *
 * Unbounded is safe here in a way it is not for the general listing: this result is capped by the
 * analysis's live concurrency, not by its history, and a run leaves the set permanently when it
 * finishes.
 *
 * The status set is the one {@link queryActiveRun} uses — non-terminal means `running`. Keep the two
 * in step: a new non-terminal status added to one and not the other makes a live run invisible to
 * exactly one of its readers.
 *
 * With `q`, only the runs that the text filter selects are members. With no `analysisId`, the runs of each
 * analysis are members, and each row names its analysis.
 */
export function queryActiveRunsByAnalysis(pool: Querier, analysisId: string | undefined, { q }: RunTextFilter = {}): ResultAsync<CortexRunRow[], DbError> {
    return tryQuery("runs.queryActiveRunsByAnalysis", async () => {
        const values: unknown[] = [analysisId ?? null];
        const text = q === undefined ? "" : `AND ${runTextCondition(`$${values.push(q)}`)}`;
        const result = await pool.query({
            text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                   status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                   mandate_id, plan_id, user_id, retried_from_run_id -- oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
            FROM cortex_runs
            WHERE ($1::text IS NULL OR analysis_id = $1)
              AND status = 'running'
              ${text}
            ORDER BY started_at DESC`,
            values,
        });
        return result.rows.map(mapRunRow);
    });
}

/**
 * How long a reserved run may wait for its workflow before {@link reconcileOrphanedRuns} fails it. A launch writes
 * the workflow row seconds after the reservation, and the margin covers a slow authorization gate of a managed host.
 */
export const ORPHANED_RUN_GRACE_MS = 5 * 60 * 1000;

/** Maximum boot-recovery claim attempts for one launch intent before it is failed as exhausted. */
export const MAX_LAUNCH_INTENT_ATTEMPTS = 5;

/** Maximum age of an unlaunched intent before the boot of its owner fails it as expired. */
export const LAUNCH_INTENT_EXPIRY_MS = 10 * 60 * 1000;

/** Default batch bound for {@link claimPendingRunLaunchIntents}. */
export const DEFAULT_LAUNCH_INTENT_BATCH_LIMIT = 50;

/**
 * Serialize a value to JSON with every NUL (U+0000) stripped from string values and object keys.
 * Postgres `jsonb` rejects `\\u0000` with SQLSTATE `22P05`, so sanitizing before serialization
 * prevents untrusted input fields from breaking intent persistence.
 */
function stringifyJsonbWithoutNul(value: unknown): string {
    return JSON.stringify(value, (_key, current: unknown) => {
        if (typeof current === "string") return stripNulCharacters(current);
        const record = parseUnknownRecord(current);
        if (record === undefined) return current;
        const entries = Object.entries(record);
        if (!entries.some(([k]) => stripNulCharacters(k) !== k)) return current;
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of entries) {
            cleaned[stripNulCharacters(k)] = v;
        }
        return cleaned;
    });
}

const ABORT_RUN_LAUNCH_INTENT_SQL = `WITH removed AS (
    DELETE FROM cortex_run_launch_intents li
    WHERE li.run_id = $1
      AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = li.run_id)
    RETURNING li.run_id
)
UPDATE cortex_runs r
SET status = 'failed',
    completed_at = $2,
    error = $3
FROM removed
WHERE r.run_id = removed.run_id
  AND r.status = 'running'
RETURNING r.run_id`;

/**
 * Fail each `running` run that started before the grace and that has no DBOS workflow row and no launch intent, and
 * give the ids of the runs that it failed.
 *
 * A launch reserves the run row, authorizes the run, records a launch intent, and starts the workflow. A host that
 * dies before the launch intent commits, or a start that throws while the following status write also fails, leaves
 * a `running` row that no workflow or boot recovery will ever settle. That row holds the active-plan slot, thus each
 * later launch of the plan answers `started: false` for a run that never started.
 *
 * A launch intent of any age protects its run, because only the executor that wrote the intent resolves it, at its own
 * boot. A run whose workflow exists, also a terminal one, is the workflow's to settle: a failed mark could misname a
 * run that completed. Call it after `DBOS.launch()` and after the boot resumed the intents of this executor, thus a
 * recovered or resumed workflow is visible to the predicate.
 */
export function reconcileOrphanedRuns(pool: Querier, opts: { now?: number; graceMs?: number } = {}): ResultAsync<string[], DbError> {
    const now = opts.now ?? Date.now();
    const before = new Date(now - (opts.graceMs ?? ORPHANED_RUN_GRACE_MS)).toISOString();
    return tryMutation("runs.reconcileOrphanedRuns", async () => {
        const result = await pool.query<{ run_id: string }>({
            text: `UPDATE cortex_runs r
            SET status = 'failed',
                error = 'The workflow of the run never started.',
                completed_at = $1
            WHERE r.status = 'running'
              AND r.started_at < $2
              AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = r.run_id)
              AND NOT EXISTS (SELECT 1 FROM cortex_run_launch_intents li WHERE li.run_id = r.run_id)
            RETURNING r.run_id`,
            values: [new Date(now).toISOString(), before],
        });
        return result.rows.map((row) => row.run_id);
    });
}

export function saveRunLaunchIntent(pool: Querier, runId: string, input: ExecuteAnalysisInput, opts: SaveRunLaunchIntentOpts): ResultAsync<void, DbError> {
    const inputJson = stringifyJsonbWithoutNul(input);
    const approvalJson = opts.approval === undefined ? null : stringifyJsonbWithoutNul(opts.approval);
    const ownerExecutorId = stripNulCharacters(opts.ownerExecutorId);
    return tryMutation("runs.saveRunLaunchIntent", async () => {
        await pool.query({
            // The update omits `created_at` and `attempts`, thus a re-save keeps the age and the attempt count of the intent.
            text: `INSERT INTO cortex_run_launch_intents (run_id, input_json, approval_json, owner_executor_id)
            VALUES ($1, $2::jsonb, $3::jsonb, $4)
            ON CONFLICT (run_id) DO UPDATE
            SET input_json = EXCLUDED.input_json,
                approval_json = EXCLUDED.approval_json,
                owner_executor_id = EXCLUDED.owner_executor_id`,
            values: [runId, inputJson, approvalJson, ownerExecutorId],
        });
    });
}

/** Delete the launch intents of `runIds` in one statement, and give the count of the rows that it deleted. */
export function deleteRunLaunchIntents(pool: Querier, runIds: readonly string[]): ResultAsync<number, DbError> {
    if (runIds.length === 0) return okAsync(0);
    return tryMutation("runs.deleteRunLaunchIntents", async () => {
        const result = await pool.query({
            text: "DELETE FROM cortex_run_launch_intents WHERE run_id = ANY($1::text[])",
            values: [[...runIds]],
        });
        return result.rowCount ?? 0;
    });
}

/** Whether the DBOS workflow row of the run exists: a launch whose start threw can still have committed the row. */
export function queryRunWorkflowExists(pool: Querier, runId: string): ResultAsync<boolean, DbError> {
    return tryQuery("runs.queryRunWorkflowExists", async () => {
        const result = await pool.query<{ present: boolean }>({
            text: "SELECT EXISTS (SELECT 1 FROM dbos.workflow_status WHERE workflow_uuid = $1) AS present",
            values: [runId],
        });
        return result.rows[0]?.present === true;
    });
}

/** Delete a run launch intent by `runId`, optionally restricting deletion to rows with `approval_json IS NULL`. */
export function deleteRunLaunchIntent(pool: Querier, runId: string, opts?: DeleteRunLaunchIntentOpts): ResultAsync<void, DbError> {
    const text =
        opts?.onlyWithoutApproval === true
            ? "DELETE FROM cortex_run_launch_intents WHERE run_id = $1 AND approval_json IS NULL"
            : "DELETE FROM cortex_run_launch_intents WHERE run_id = $1";
    return tryMutation("runs.deleteRunLaunchIntent", async () => {
        await pool.query({
            text,
            values: [runId],
        });
    });
}

/**
 * Atomically remove an unlaunched intent and fail its `cortex_runs` row if still `running`, in one
 * data-modifying CTE statement so a crash cannot leave one without the other. Joins `FROM removed`
 * and skips intents whose `dbos.workflow_status` row already exists so a late abort cannot clobber
 * a live workflow or drop its persisted approval metadata. Returns `true` iff `cortex_runs`
 * transitioned from `running` to `failed`.
 */
export function abortRunLaunchIntent(pool: Querier, runId: string, error: string): ResultAsync<boolean, DbError> {
    const now = new Date().toISOString();
    const sanitizedError = stripNulCharacters(error);
    return tryMutation("runs.abortRunLaunchIntent", async () => {
        const result = await pool.query<{ run_id: string }>({ text: ABORT_RUN_LAUNCH_INTENT_SQL, values: [runId, now, sanitizedError] });
        return result.rows.length > 0;
    });
}

/**
 * The launch intents of `executorId` whose run is already terminal or already has a `dbos.workflow_status` row, oldest
 * first. The boot emits the approval of each launched one before {@link deleteRunLaunchIntents} removes the batch, thus
 * a crash between the two leaves the rows for the next boot of the same executor.
 */
export function listResolvedRunLaunchIntents(pool: Querier, executorId: string): ResultAsync<ResolvedRunLaunchIntent[], DbError> {
    return tryQuery("runs.listResolvedRunLaunchIntents", async () => {
        const result = await pool.query({
            text: `SELECT li.run_id,
                   r.analysis_id,
                   r.plan_id,
                   r.status,
                   li.approval_json,
                   (ws.workflow_uuid IS NOT NULL) AS has_workflow
            FROM cortex_run_launch_intents li
            JOIN cortex_runs r ON r.run_id = li.run_id
            LEFT JOIN dbos.workflow_status ws ON ws.workflow_uuid = li.run_id
            WHERE li.owner_executor_id = $1
              AND (r.status <> 'running' OR ws.workflow_uuid IS NOT NULL)
            ORDER BY li.created_at ASC, li.run_id ASC`,
            values: [stripNulCharacters(executorId)],
        });
        return result.rows.map(mapResolvedRunLaunchIntentRow);
    });
}

/**
 * Atomically delete the intents of `executorId` that exceeded `maxAttempts` or `expiryMs` without starting a DBOS
 * workflow, and fail their `running` runs, in one data-modifying CTE statement. Gives each run that transitioned to
 * `failed`, with the input of its intent, thus the boot can revoke the session of the run.
 */
export function failExhaustedRunLaunchIntents(
    pool: Querier,
    opts: { executorId: string; now?: number; maxAttempts?: number; expiryMs?: number },
): ResultAsync<FailedRunLaunchIntent[], DbError> {
    const refNow = opts.now === undefined ? null : new Date(opts.now).toISOString();
    const completedAt = new Date(opts.now ?? Date.now()).toISOString();
    const maxAttempts = opts.maxAttempts ?? MAX_LAUNCH_INTENT_ATTEMPTS;
    const expiryMs = Math.trunc(opts.expiryMs ?? LAUNCH_INTENT_EXPIRY_MS);
    return tryMutation("runs.failExhaustedRunLaunchIntents", async () => {
        const result = await pool.query<{ run_id: string; input_json: unknown }>({
            text: `WITH exhausted AS (
                DELETE FROM cortex_run_launch_intents li
                USING cortex_runs r
                WHERE li.owner_executor_id = $1
                  AND r.run_id = li.run_id
                  AND r.status = 'running'
                  AND (li.attempts >= $2 OR li.created_at < COALESCE($3::timestamptz, NOW()) - ($4::bigint * interval '1 millisecond'))
                  AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = li.run_id)
                RETURNING li.run_id, li.input_json
            )
            UPDATE cortex_runs r
            SET status = 'failed',
                completed_at = $5,
                error = 'The run launch intent exceeded recovery limits.'
            FROM exhausted e
            WHERE r.run_id = e.run_id
              AND r.status = 'running'
            RETURNING r.run_id, e.input_json`,
            values: [stripNulCharacters(opts.executorId), maxAttempts, refNow, expiryMs, completedAt],
        });
        return result.rows.map((row) => ({ runId: row.run_id, inputJson: row.input_json }));
    });
}

/**
 * Atomically delete corrupt unlaunched intents and fail their still-running `cortex_runs` rows in
 * one set-oriented statement. Joins `FROM removed` and skips runs that already have a
 * `dbos.workflow_status` row. Returns the run ids transitioned to `failed`.
 */
export function failCorruptRunLaunchIntents(pool: Querier, runIds: readonly string[], error: string): ResultAsync<string[], DbError> {
    if (runIds.length === 0) return okAsync([]);
    const now = new Date().toISOString();
    const sanitizedError = stripNulCharacters(error);
    return tryMutation("runs.failCorruptRunLaunchIntents", async () => {
        const result = await pool.query<{ run_id: string }>({
            text: `WITH removed AS (
                DELETE FROM cortex_run_launch_intents li
                WHERE li.run_id = ANY($1::text[])
                  AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = li.run_id)
                RETURNING li.run_id
            )
            UPDATE cortex_runs r
            SET status = 'failed',
                completed_at = $2,
                error = $3
            FROM removed
            WHERE r.run_id = removed.run_id
              AND r.status = 'running'
            RETURNING r.run_id`,
            values: [[...runIds], now, sanitizedError],
        });
        return result.rows.map((row) => row.run_id);
    });
}

/**
 * Atomically claim up to `limit` pending launch intents of `executorId` with `FOR UPDATE OF li SKIP LOCKED`, and
 * increment their `attempts`. `created_at` bounds the expiry and orders the keyset pages. Passing `after` advances the
 * page strictly past `(createdAt, runId)`, thus one boot pass visits each intent at most once.
 */
export function claimPendingRunLaunchIntents(
    pool: RunRowQuerier,
    opts: {
        executorId: string;
        now?: number;
        maxAttempts?: number;
        expiryMs?: number;
        limit?: number;
        after?: { readonly createdAt: string; readonly runId: string };
    },
): ResultAsync<PendingRunLaunchIntent[], DbError> {
    const limit = Math.max(0, Math.floor(opts.limit ?? DEFAULT_LAUNCH_INTENT_BATCH_LIMIT));
    if (limit === 0) return okAsync([]);
    const refNow = opts.now === undefined ? null : new Date(opts.now).toISOString();
    const maxAttempts = opts.maxAttempts ?? MAX_LAUNCH_INTENT_ATTEMPTS;
    const expiryMs = Math.trunc(opts.expiryMs ?? LAUNCH_INTENT_EXPIRY_MS);
    const afterCreatedAt = opts.after?.createdAt ?? null;
    const afterRunId = opts.after?.runId ?? null;
    return tryMutation("runs.claimPendingRunLaunchIntents", async () => {
        const result = await pool.query({
            text: `WITH claimed AS (
                SELECT li.run_id
                FROM cortex_run_launch_intents li
                JOIN cortex_runs r ON r.run_id = li.run_id
                WHERE li.owner_executor_id = $1
                  AND r.status = 'running'
                  AND li.attempts < $2
                  AND li.created_at >= COALESCE($3::timestamptz, NOW()) - ($4::bigint * interval '1 millisecond')
                  AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = li.run_id)
                  AND ($6::timestamptz IS NULL OR (li.created_at, li.run_id) > ($6::timestamptz, $7::text))
                ORDER BY li.created_at ASC, li.run_id ASC
                LIMIT $5
                FOR UPDATE OF li SKIP LOCKED
            ),
            updated AS (
                UPDATE cortex_run_launch_intents li
                SET attempts = li.attempts + 1
                FROM claimed
                WHERE li.run_id = claimed.run_id
                RETURNING li.run_id, li.input_json, li.approval_json, li.owner_executor_id, li.attempts, li.created_at
            )
            SELECT run_id, input_json, approval_json, owner_executor_id, attempts, created_at
            FROM updated
            ORDER BY created_at ASC, run_id ASC`,
            values: [stripNulCharacters(opts.executorId), maxAttempts, refNow, expiryMs, limit, afterCreatedAt, afterRunId],
        });
        return result.rows.map(mapRunLaunchIntentRow);
    });
}

/**
 * Write a status to a run row that is still `running`, and report whether the row changed. The first terminal write
 * of a run wins: a row that already holds a terminal status keeps its status, its `completed_at`, and its error.
 * The error text loses each NUL character, because Postgres rejects a NUL in text and the write must not fail for its own value.
 */
export function updateRunStatus(
    pool: Querier,
    runId: string,
    status: "running" | "completed" | "partial" | "failed" | "canceled",
    error?: string | null,
): ResultAsync<boolean, DbError> {
    const now = new Date().toISOString();
    const isTerminal = status === "completed" || status === "partial" || status === "failed" || status === "canceled";
    return tryMutation("runs.updateRunStatus", async () => {
        const result = await pool.query({
            text: `UPDATE cortex_runs
            SET status = $1, completed_at = $2, error = $3
            WHERE run_id = $4 AND status = 'running'`,
            values: [status, isTerminal ? now : null, error === undefined || error === null ? null : stripNulCharacters(error), runId],
        });
        return (result.rowCount ?? 0) > 0;
    });
}

/**
 * Conditionally transition an ACTIVE run to `canceled`, stamping `completed_at`
 * and recording `reason` in `error` (the same column `collectAndComplete`
 * stamps `external_cancel` into). Reports whether a row transitioned — false
 * means the run was already terminal (e.g. it completed concurrently with an
 * external cancel). The guarded set is the active set `queryActiveRun`
 * deduplicates on.
 */
export function markRunCanceledIfActive(pool: Querier, runId: string, reason: string): ResultAsync<boolean, DbError> {
    const now = new Date().toISOString();
    return tryMutation("runs.markRunCanceledIfActive", async () => {
        const result = await pool.query({
            text: `UPDATE cortex_runs
            SET status = 'canceled', completed_at = $2, error = $3
            WHERE run_id = $1 AND status = 'running'`,
            values: [runId, now, reason],
        });
        return (result.rowCount ?? 0) > 0;
    });
}

export function promoteFailedToPartial(pool: Querier, runId: string): ResultAsync<boolean, DbError> {
    return tryMutation("runs.promoteFailedToPartial", async () => {
        const result = await pool.query({
            text: `UPDATE cortex_runs SET status = 'partial'
             WHERE run_id = $1 AND status = 'failed'`,
            values: [runId],
        });
        return (result.rowCount ?? 0) > 0;
    });
}

export function queryRun(pool: RunRowQuerier, runId: string): ResultAsync<CortexRunRow | null, DbError> {
    return tryQuery("runs.queryRun", async () => {
        const result = await pool.query({
            text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                   status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                   mandate_id, plan_id, user_id, retried_from_run_id -- oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
            FROM cortex_runs
            WHERE run_id = $1`,
            values: [runId],
        });
        const row = result.rows[0];
        return row ? mapRunRow(row) : null;
    });
}

/**
 * One window of the runs of an analysis, newest start first. With `q`, the window holds only the runs that the text
 * filter selects: the filter applies before `limit` and `offset`, and it does not change the order.
 */
export function queryRunsByAnalysis(
    pool: Querier,
    analysisId: string,
    { limit = 50, offset = 0, q }: { limit?: number; offset?: number } & RunTextFilter = {},
): ResultAsync<CortexRunRow[], DbError> {
    return tryQuery("runs.queryRunsByAnalysis", async () => {
        const values: unknown[] = [analysisId, limit, offset];
        const text = q === undefined ? "" : `AND ${runTextCondition(`$${values.push(q)}`)}`;
        const result = await pool.query({
            text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                   status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                   mandate_id, plan_id, user_id, retried_from_run_id -- oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
            FROM cortex_runs
            WHERE analysis_id = $1
              ${text}
            ORDER BY started_at DESC LIMIT $2 OFFSET $3`,
            values,
        });
        return result.rows.map(mapRunRow);
    });
}

/**
 * The count of the runs of an analysis, in one statement. With `q`, the count holds only the runs that the text filter
 * selects, thus it agrees with the windows of {@link queryRunsByAnalysis} for the same `q`.
 */
export function countRunsByAnalysis(pool: Querier, analysisId: string, { q }: RunTextFilter = {}): ResultAsync<number, DbError> {
    return tryQuery("runs.countRunsByAnalysis", async () => {
        const values: unknown[] = [analysisId];
        const text = q === undefined ? "" : `AND ${runTextCondition(`$${values.push(q)}`)}`;
        const result = await pool.query<{ total: number }>({
            text: `SELECT COUNT(*)::int AS total
            FROM cortex_runs
            WHERE analysis_id = $1
              ${text}`,
            values,
        });
        return result.rows[0]?.total ?? 0;
    });
}

/**
 * The run ids of one plan of one analysis, newest start first, at most `limit`.
 * The run id breaks a tie of start times, highest first. A plan with no run gives
 * an empty list.
 */
export function queryRunIdsByPlan(pool: Querier, opts: { analysisId: string; planId: string; limit: number }): ResultAsync<string[], DbError> {
    return tryQuery("runs.queryRunIdsByPlan", async () => {
        const result = await pool.query<{ run_id: string }>({
            text: `SELECT run_id FROM cortex_runs
            WHERE analysis_id = $1 AND plan_id = $2
            ORDER BY started_at DESC, run_id DESC
            LIMIT $3`,
            values: [opts.analysisId, opts.planId, opts.limit],
        });
        return result.rows.map((row) => row.run_id);
    });
}

/**
 * The newest run of one plan of one analysis, or `null` for a plan with no run. The order is the one of
 * {@link queryRunIdsByPlan}: the latest start first, and the highest run id on a tie of start times.
 */
export function queryNewestPlanRun(
    pool: Querier,
    opts: { analysisId: string; planId: string },
): ResultAsync<{ runId: string; startedAt: string } | null, DbError> {
    return tryQuery("runs.queryNewestPlanRun", async () => {
        const result = await pool.query<{ run_id: string; started_at: string }>({
            text: `SELECT run_id, started_at FROM cortex_runs
            WHERE analysis_id = $1 AND plan_id = $2
            ORDER BY started_at DESC, run_id DESC
            LIMIT 1`,
            values: [opts.analysisId, opts.planId],
        });
        const row = result.rows[0];
        return row ? { runId: row.run_id, startedAt: row.started_at } : null;
    });
}

/**
 * Read the analysis's non-terminal run activity without coupling it to a
 * conversation thread. The total is counted before the detail limit so a
 * bounded prompt projection can disclose omitted rows.
 */
export function queryNonTerminalRunsByAnalysis(pool: Querier, analysisId: string, limit = 20): ResultAsync<RunPage, DbError> {
    return tryQuery("runs.queryNonTerminalRunsByAnalysis", async () => {
        const countResult = await pool.query({
            text: `SELECT COUNT(*)::int AS total
            FROM cortex_runs
            WHERE analysis_id = $1
              AND status = 'running'`,
            values: [analysisId],
        });
        const rowsResult = await pool.query({
            text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                   status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                   mandate_id, plan_id, user_id, retried_from_run_id
            FROM cortex_runs
            WHERE analysis_id = $1
              AND status = 'running'
            ORDER BY started_at DESC,
                     run_id DESC
            LIMIT $2`,
            values: [analysisId, limit],
        });
        return {
            runs: rowsResult.rows.map(mapRunRow),
            total: Number(countResult.rows[0]?.total ?? 0),
        };
    });
}

/**
 * Read one stable inspection page: running first, then each other run. This is deliberately separate from
 * {@link queryRunsByAnalysis}, whose chronological order is an embedder/UI
 * contract.
 */
export function queryRunsForInspection(
    pool: RunRowQuerier,
    analysisId: string,
    { limit = 50, offset = 0 }: { limit?: number; offset?: number } = {},
): ResultAsync<RunPage, DbError> {
    return tryQuery("runs.queryRunsForInspection", async () => {
        const countResult = await pool.query({
            text: "SELECT COUNT(*)::int AS total FROM cortex_runs WHERE analysis_id = $1",
            values: [analysisId],
        });
        const rowsResult = await pool.query({
            text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                   status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                   mandate_id, plan_id, user_id, retried_from_run_id
            FROM cortex_runs
            WHERE analysis_id = $1
            ORDER BY CASE status
                         WHEN 'running' THEN 0
                         ELSE 1
                     END,
                     started_at DESC,
                     run_id DESC
            LIMIT $2 OFFSET $3`,
            values: [analysisId, limit, offset],
        });
        return {
            runs: rowsResult.rows.map(mapRunRow),
            total: Number(countResult.rows[0]?.total ?? 0),
        };
    });
}

/** The runs of one thread of an analysis, newest start first. With `q`, the text filter applies before the window. */
export function queryRunsByThread(
    pool: Querier,
    analysisId: string,
    threadId: string,
    { limit = 50, offset = 0, q }: { limit?: number; offset?: number } & RunTextFilter = {},
): ResultAsync<CortexRunRow[], DbError> {
    return tryQuery("runs.queryRunsByThread", async () => {
        const values: unknown[] = [analysisId, threadId, limit, offset];
        const text = q === undefined ? "" : `AND ${runTextCondition(`$${values.push(q)}`)}`;
        const result = await pool.query({
            text: `SELECT run_id, analysis_id, thread_id, workflow_name,
                   status, started_at, completed_at, error, synthesis_status, synthesis_reason, parts,
                   mandate_id, plan_id, user_id, retried_from_run_id -- oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
            FROM cortex_runs
            WHERE analysis_id = $1 AND thread_id = $2
              ${text}
            ORDER BY started_at DESC LIMIT $3 OFFSET $4`,
            values,
        });
        return result.rows.map(mapRunRow);
    });
}

/**
 * Persist the run mandate reference for a run. oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
 * Called by the host authorizer after it authorizes the run, so the cancel
 * handler can revoke the mandate by `runId → mandate id` lookup. oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
 * The reference has no expiry here: the run does not depend on a clock.
 */
export function setRunMandate(pool: Querier, runId: string, mandateId: string): ResultAsync<void, DbError> {
    // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
    return tryMutation("runs.setRunMandate", async () => {
        // oss-core-managed-ok: run-mandate ledger op label
        await pool.query({
            text: `UPDATE cortex_runs
            SET mandate_id = $1 -- oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
            WHERE run_id = $2`,
            values: [mandateId, runId],
        });
    });
}

/**
 * Record the run-level synthesis outcome on the run ledger. `synthesisReason`
 * carries operator-facing detail for a skipped/failed outcome; it stays null
 * for the "produced" case.
 */
export function setRunSynthesisOutcome(
    pool: Querier,
    runId: string,
    synthesisStatus: SynthesisStatus,
    synthesisReason?: string | null,
): ResultAsync<void, DbError> {
    return tryMutation("runs.setRunSynthesisOutcome", async () => {
        await pool.query({
            text: `UPDATE cortex_runs
            SET synthesis_status = $1, synthesis_reason = $2
            WHERE run_id = $3`,
            values: [synthesisStatus, synthesisReason ?? null, runId],
        });
    });
}

const RunLaunchIntentRowSchema = z.object({
    run_id: z.string(),
    input_json: z.json(),
    approval_json: z.json(),
    owner_executor_id: z.string(),
    attempts: z.number().int(),
    created_at: z.union([z.date(), z.string()]),
});

const ResolvedRunLaunchIntentRowSchema = z.object({
    run_id: z.string(),
    analysis_id: z.string(),
    plan_id: z.string().nullable(),
    status: z.string(),
    approval_json: z.json(),
    has_workflow: z.boolean(),
});

function toIsoTimestamp(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRunLaunchIntentRow(raw: unknown): PendingRunLaunchIntent {
    const row = RunLaunchIntentRowSchema.parse(raw);
    return {
        runId: row.run_id,
        inputJson: row.input_json,
        approvalJson: row.approval_json,
        ownerExecutorId: row.owner_executor_id,
        attempts: row.attempts,
        createdAt: toIsoTimestamp(row.created_at),
    };
}

function mapResolvedRunLaunchIntentRow(raw: unknown): ResolvedRunLaunchIntent {
    const row = ResolvedRunLaunchIntentRowSchema.parse(raw);
    return {
        runId: row.run_id,
        analysisId: row.analysis_id,
        planId: row.plan_id,
        status: row.status,
        approvalJson: row.approval_json,
        hasWorkflow: row.has_workflow,
    };
}

function mapRunRow(row: Record<string, unknown>): CortexRunRow {
    // JSONB is parsed by `pg` into native arrays/objects. Treat legacy TEXT
    // rows (if anything slipped through) as strings and parse them. A parts
    // value that survives neither shape reads as null, like a row with no parts.
    let parts: unknown = row.parts;
    if (typeof parts === "string") {
        try {
            parts = parseJsonAs(parts, z.json());
        } catch {
            parts = null;
        }
    }
    const parsedParts = UnknownArraySchema.safeParse(parts);
    return CortexRunRowSchema.parse({
        runId: row.run_id,
        analysisId: row.analysis_id,
        threadId: row.thread_id ?? null,
        workflowName: row.workflow_name,
        status: row.status,
        startedAt: row.started_at,
        completedAt: row.completed_at ?? null,
        error: row.error ?? null,
        synthesisStatus: row.synthesis_status ?? null,
        synthesisReason: row.synthesis_reason ?? null,
        parts: parsedParts.success ? parsedParts.data : null,
        mandateId: row.mandate_id ?? null, // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
        planId: row.plan_id ?? null,
        retriedFromRunId: row.retried_from_run_id ?? null,
        userId: row.user_id ?? null,
    });
}
