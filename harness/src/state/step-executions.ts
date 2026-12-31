/**
 * `cortex_step_executions` operations — step lifecycle and retry telemetry.
 */

import type { ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";
import { z } from "zod";

import type { TokenUsageRollup } from "../contracts/usage.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import { storedJson } from "../lib/stored-json.js";
import type { AnsweredBy } from "../provenance/answered-by.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import type { Querier } from "./db.js";
import { pausedRunSql } from "./paused-work.js";
import { lockRun } from "./runs.js";
import { RETRYABLE_RUN_STATUSES, StepExecutionRowSchema, type StepExecutionRow } from "./schema.js";

/**
 * The row-reading surface of this module: one query over the text or config form, whose rows the
 * mapStepExecutionRow parser types. A computed test fake satisfies this shape directly, where the
 * row-generic of `Querier` cannot be implemented by a fake that computes its rows.
 */
export type StepRowQuerier = {
    query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export type SeedStepExecutionRow = {
    runId: string;
    stepId: string;
    analysisId: string;
    wave: number;
    agentId: string;
    /** The run that ran the step, for a step that this run reuses: the row seeds `completed`, not `pending`. */
    reusedFromRunId?: string;
};

/**
 * Seed one `pending` row per plan step at run start (`started_at` NULL — no
 * attempt has happened yet; `attempts`/`hit_max_steps` lean on their column
 * defaults). A row with `reusedFromRunId` seeds `completed` instead: the step is
 * never dispatched, thus nothing advances it. `ON CONFLICT DO NOTHING`, NOT the
 * mark-running upsert: on DBOS recovery the parent body replays this seed against rows a prior execution
 * already advanced, and an upsert would reset them — DO NOTHING makes the seed
 * idempotent and monotone (it can only ever add missing rows). From the first
 * seed, `queryStepsByRun` returns the run's full DAG, so consumers can render
 * honest done/total progress including not-yet-started steps.
 *
 * Only a run whose row is `running` takes rows. `FOR SHARE` makes the end of the run and this write run one after the
 * other: after the end, the read of the run gives no row, and before it, the end sees these rows and ends them.
 */
export function seedStepExecutions(pool: Querier, rows: readonly SeedStepExecutionRow[]): ResultAsync<void, DbError> {
    return tryMutation("stepExecutions.seedStepExecutions", async () => {
        if (rows.length === 0) return;
        const values: (string | number | null)[] = [];
        const tuples = rows.map((row) => {
            values.push(row.runId, row.stepId, row.analysisId, row.wave, row.agentId, row.reusedFromRunId ?? null);
            const base = values.length - 6;
            const status = row.reusedFromRunId === undefined ? "'pending'" : "'completed'";
            return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}::int, $${base + 5}, ${status}, $${base + 6})`;
        });
        await pool.query({
            text: `INSERT INTO cortex_step_executions
          (run_id, step_id, analysis_id, wave, agent_id, status, reused_from_run_id, models)
          SELECT seed.*, '[]'::jsonb
          FROM (VALUES ${tuples.join(", ")}) AS seed (run_id, step_id, analysis_id, wave, agent_id, status, reused_from_run_id)
          JOIN cortex_runs AS run ON run.run_id = seed.run_id
          WHERE run.status = 'running'
          FOR SHARE OF run
          ON CONFLICT (run_id, step_id) DO NOTHING`,
            values,
        });
    });
}

export type InsertStepExecutionInput = {
    runId: string;
    stepId: string;
    analysisId: string;
    wave: number;
    agentId: string;
    /** DBOS child workflow id (`"${parent}-${N}"`). Optional for legacy callers. */
    childWorkflowId?: string | null;
    /** The name of the agent of the step and the hash of its prompt, from the identity of the run. */
    agentName?: string | null;
    promptHash?: string | null;
};

/**
 * The ISO 8601 shape of each time text of the table, the shape of `Date.toISOString()`, from the database clock. The
 * cut to milliseconds makes a time earlier, never later.
 */
export const DB_CLOCK_ISO = `to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/**
 * Mark a step `running`. A row that has an end stays, because a cancel can end the step before it writes its start. A run
 * whose row is not `running` takes no start, with the lock of {@link seedStepExecutions}. The start comes from the database
 * clock, the clock of the staged time of a source file, thus the reconcile of the step compares the two in SQL.
 */
export function insertStepExecution(pool: Querier, input: InsertStepExecutionInput): ResultAsync<void, DbError> {
    return tryMutation("stepExecutions.insertStepExecution", async () => {
        await pool.query({
            text: `INSERT INTO cortex_step_executions
          (run_id, step_id, analysis_id, wave, agent_id, status, started_at,
           attempts, last_error_class, finish_reason, hit_max_steps,
           child_workflow_id, agent_name, prompt_hash, models)
          SELECT run_id, $2, $3, $4::int, $5, 'running', ${DB_CLOCK_ISO}, 1, NULL, NULL, 0, $6, $7, $8, '[]'::jsonb
          FROM cortex_runs
          WHERE run_id = $1 AND status = 'running'
          FOR SHARE
          ON CONFLICT (run_id, step_id) DO UPDATE SET
            wave = EXCLUDED.wave,
            agent_id = EXCLUDED.agent_id,
            status = EXCLUDED.status,
            started_at = EXCLUDED.started_at,
            files_not_stored = NULL,
            attempts = 1,
            last_error_class = NULL,
            finish_reason = NULL,
            hit_max_steps = 0,
            child_workflow_id = EXCLUDED.child_workflow_id,
            agent_name = EXCLUDED.agent_name,
            prompt_hash = EXCLUDED.prompt_hash,
            models = CASE
              WHEN cortex_step_executions.started_at IS NULL AND cortex_step_executions.models IS NULL THEN '[]'::jsonb
              ELSE cortex_step_executions.models
            END
          WHERE cortex_step_executions.completed_at IS NULL`,
            values: [
                input.runId,
                input.stepId,
                input.analysisId,
                input.wave,
                input.agentId,
                input.childWorkflowId ?? null,
                input.agentName ?? null,
                input.promptHash ?? null,
            ],
        });
    });
}

/** Add the models of a reply to a step that has no end. The log has the models of an ended step, thus a late reply adds none. */
export function recordStepModels(
    pool: Querier,
    { runId, stepId, models }: { runId: string; stepId: string; models: readonly AnsweredBy[] },
): ResultAsync<void, DbError> {
    return tryMutation("stepExecutions.recordStepModels", async () => {
        if (models.length === 0) return;
        // JSONB containment matches an object with fewer keys, so compare whole entries.
        await pool.query({
            text: `UPDATE cortex_step_executions AS step
          SET models = (
            SELECT stored.models || COALESCE((
              SELECT jsonb_agg(incoming.entry ORDER BY incoming.position)
              FROM (
                SELECT entry, min(position) AS position
                FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS reply(entry, position)
                GROUP BY entry
              ) AS incoming
              WHERE NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(stored.models) AS recorded(entry)
                WHERE recorded.entry = incoming.entry
              )
            ), '[]'::jsonb)
            FROM (VALUES (COALESCE(step.models, '[{"model": null}]'::jsonb))) AS stored(models)
          )
          WHERE step.run_id = $1 AND step.step_id = $2 AND step.completed_at IS NULL
            AND (step.models IS NULL OR EXISTS (
              SELECT entry FROM jsonb_array_elements($3::jsonb) AS incoming(entry)
              EXCEPT
              SELECT entry FROM jsonb_array_elements(step.models) AS recorded(entry)
            ))`,
            values: [runId, stepId, JSON.stringify(models)],
        });
    });
}

export type FileNotStored = { readonly path: string; readonly error: string };

/**
 * Look up a step execution by its DBOS child workflow id. The parent
 * scheduler uses this to find the step row corresponding to a CANCELLED
 * child without holding the runId/stepId map in memory across recovery.
 */
export type UpdateStepExecutionInput = {
    /** Step status — `running` is allowed for mid-flight telemetry updates (retries). */
    status: "running" | "completed" | "failed" | "skipped" | "canceled" | "blocked";
    durationMs?: number | null;
    error?: string | null;
    /** Retry count (1-based). Writes to `attempts` column when provided. */
    attempts?: number | null;
    /** Classified error class for the previous attempt (null clears). */
    lastErrorClass?: string | null;
    /** Agent-declared blocker reason (see the harness-sandbox-agents spec); set when `status === "blocked"`. */
    blockedReason?: string | null;
    /** Agent-stream final-step finish reason ("stop", "tool-calls", ...). */
    finishReason?: string | null;
    /** True when `stepsUsed === maxSteps`. Stored as 0/1 in SQLite. */
    hitMaxSteps?: boolean | null;
    /** The token usage of the step's result, stored as JSONB. Null clears it; omitting it leaves the column untouched. */
    usage?: TokenUsageRollup | null;
    filesNotStored?: readonly FileNotStored[] | null;
};

/**
 * Update a step execution row that has no end, and give whether the row changed. The first terminal write of a step wins,
 * because a cancel can end the row while the step does its last write.
 *
 * Columns are written conditionally so callers can bump `attempts` / `lastErrorClass` on retry without clobbering timing
 * telemetry, or set `finishReason` / `hitMaxSteps` on success.
 *
 * `completed_at` is only stamped for terminal statuses (completed/failed/
 * skipped) — running updates leave it NULL for the next transition.
 */
export function updateStepExecution(pool: Querier, runId: string, stepId: string, update: UpdateStepExecutionInput): ResultAsync<boolean, DbError> {
    // Build the SET clause dynamically so retries can bump telemetry columns
    // without clobbering timing, and success paths can set finish_reason /
    // hit_max_steps without touching error. Placeholders are numbered
    // position-wise via the `values` array length.
    const sets: string[] = [];
    const values: (string | number | boolean | null)[] = [];
    const push = (col: string, val: string | number | boolean | null): void => {
        values.push(val);
        sets.push(`${col} = $${values.length}`);
    };

    push("status", update.status);

    const isTerminal = update.status !== "running";
    if (isTerminal) {
        // The clock of the database, as for `started_at`: a process with another clock must not change which step ended first.
        sets.push(`completed_at = ${DB_CLOCK_ISO}`);
        push("duration_ms", update.durationMs ?? null);
        push("error", update.error ?? null);
    }

    if (update.attempts != null) {
        push("attempts", update.attempts);
    }
    // Accept explicit null to clear (e.g., on success).
    if (update.lastErrorClass !== undefined) {
        push("last_error_class", update.lastErrorClass ?? null);
    }
    if (update.finishReason !== undefined) {
        push("finish_reason", update.finishReason ?? null);
    }
    if (update.hitMaxSteps !== undefined) {
        // `hit_max_steps` is INTEGER NOT NULL. node-postgres binds JS booleans as
        // PG `boolean` type and PG refuses the implicit boolean → integer cast,
        // so coerce to 0/1 at the bind site.
        push("hit_max_steps", update.hitMaxSteps === true ? 1 : 0);
    }
    if (update.blockedReason !== undefined) {
        push("blocked_reason", update.blockedReason ?? null);
    }
    if (update.usage !== undefined) {
        push("usage", update.usage === null ? null : JSON.stringify(update.usage));
    }
    if (update.filesNotStored !== undefined) {
        push("files_not_stored", update.filesNotStored?.length ? storedJson(update.filesNotStored) : null);
    }

    values.push(runId);
    const runIdPos = values.length;
    values.push(stepId);
    const stepIdPos = values.length;

    return tryMutation("stepExecutions.updateStepExecution", async () => {
        const { rowCount } = await pool.query({
            text: `UPDATE cortex_step_executions
          SET ${sets.join(", ")}
          WHERE run_id = $${runIdPos} AND step_id = $${stepIdPos} AND completed_at IS NULL`,
            values,
        });
        return (rowCount ?? 0) > 0;
    });
}

/** A step whose row {@link endOpenSteps} ended. */
export type EndedStep = { readonly stepId: string; readonly agentId: string; readonly status: "skipped" | "failed" | "canceled" };

/**
 * End each step of a run that has no end, and give the steps that this statement ended. A `pending` step becomes `skipped`,
 * because it never started. A `running` step becomes `failed` when `failed` names it, else `canceled`. The writer that ends a
 * run calls it in the transaction of its write, thus an ended run has no open step. That transaction starts with
 * {@link lockRun}, because a purge locks the run and then deletes its steps in no order.
 */
export function endOpenSteps(
    pool: Querier,
    runId: string,
    { reason, failed = [] }: { readonly reason: string; readonly failed?: readonly string[] },
): ResultAsync<EndedStep[], DbError> {
    return tryMutation("stepExecutions.endOpenSteps", async () => {
        // `open` locks the rows in the order of their ids, thus two of these statements for one run cannot deadlock. A step can
        // start while `open` waits for its row, thus `locked` reads the clock after the locks, else a duration can be negative.
        const { rows } = await pool.query<{ step_id: string; agent_id: string; status: EndedStep["status"] }>({
            text: `WITH open AS (
            SELECT step_id FROM cortex_step_executions
            WHERE run_id = $1 AND completed_at IS NULL AND status IN ('pending', 'running')
            ORDER BY step_id
            FOR NO KEY UPDATE
          ), locked AS (
            SELECT array_agg(step_id) AS step_ids, ${DB_CLOCK_ISO} AS ended_at FROM open
          )
          UPDATE cortex_step_executions AS step
          SET status = CASE
                WHEN step.status = 'pending' THEN 'skipped'
                WHEN step.step_id = ANY($3::text[]) THEN 'failed'
                ELSE 'canceled'
              END,
              completed_at = locked.ended_at,
              duration_ms = (EXTRACT(EPOCH FROM (locked.ended_at::timestamptz - step.started_at::timestamptz)) * 1000)::bigint,
              error = CASE WHEN step.status = 'running' THEN $2 END
          FROM locked
          WHERE step.run_id = $1 AND step.step_id = ANY(locked.step_ids)
          RETURNING step.step_id, step.agent_id, step.status`,
            values: [runId, reason, [...failed]],
        });
        return rows.map((row) => ({ stepId: row.step_id, agentId: row.agent_id, status: row.status }));
    });
}

/** {@link endOpenSteps} in a transaction of its own, for an end that writes no row of the run. */
export function endOpenStepsOfRun(
    pool: Connectable,
    run: { readonly runId: string; readonly analysisId: string },
    end: { readonly reason: string; readonly failed?: readonly string[] },
): ResultAsync<EndedStep[], DbError> {
    return withTransaction(pool, "stepExecutions.endOpenStepsOfRun", (client) => lockRun(client, run).andThen(() => endOpenSteps(client, run.runId, end)));
}

/** The statuses of a step that ended, as a list of SQL. */
export const ENDED_STEP_STATUSES = "'completed', 'failed', 'blocked', 'skipped', 'canceled'";

/** The ended steps and the plan steps of each run, by run id, in one read. The reserved synthesis row is no step. */
export function countEndedStepsByRuns(pool: StepRowQuerier, runIds: readonly string[]): ResultAsync<Map<string, { ended: number; total: number }>, DbError> {
    return tryQuery("stepExecutions.countEndedStepsByRuns", async () => {
        const counts = new Map<string, { ended: number; total: number }>();
        if (runIds.length === 0) return counts;
        const result = await pool.query({
            text: `SELECT run_id,
                          count(*) FILTER (WHERE status IN (${ENDED_STEP_STATUSES}))::int AS ended,
                          count(*)::int AS total
                     FROM cortex_step_executions
                    WHERE run_id = ANY($1::text[]) AND step_id <> 'synthesis'
                    GROUP BY run_id`,
            values: [[...runIds]],
        });
        for (const row of result.rows) {
            const parsed = StepCountRowSchema.parse(row);
            counts.set(parsed.run_id, { ended: parsed.ended, total: parsed.total });
        }
        return counts;
    });
}

const StepCountRowSchema = z.object({ run_id: z.string(), ended: z.number(), total: z.number() });

export function queryStepsByRun(pool: StepRowQuerier, runId: string): ResultAsync<StepExecutionRow[], DbError> {
    return tryQuery("stepExecutions.queryStepsByRun", async () => {
        const result = await pool.query({
            text: `SELECT run_id, step_id, analysis_id, wave, agent_id,
                 status, started_at, completed_at, duration_ms, error,
                 attempts, last_error_class, finish_reason, hit_max_steps,
                 blocked_reason, child_workflow_id, agent_name, prompt_hash,
                 reused_from_run_id, models
          FROM cortex_step_executions
          WHERE run_id = $1
          ORDER BY wave, started_at NULLS LAST, step_id`,
            values: [runId],
        });
        return result.rows.map(mapStepExecutionRow);
    });
}

export function queryStepModels(pool: StepRowQuerier, runId: string, stepId: string): ResultAsync<AnsweredBy[] | null, DbError> {
    return tryQuery("stepExecutions.queryStepModels", async () => {
        const { rows } = await pool.query({
            text: `SELECT models, started_at FROM cortex_step_executions
          WHERE run_id = $1 AND step_id = $2`,
            values: [runId, stepId],
        });
        const row = rows[0];
        return row === undefined ? null : StepExecutionRowSchema.shape.models.parse(stepModelsValue(row));
    });
}

const FilesNotStoredSchema = z.array(z.object({ path: z.string(), error: z.string() }));

export function queryFilesNotStored(
    pool: Querier,
    analysisId: string,
    steps: readonly { runId: string; stepId: string }[],
): ResultAsync<{ runId: string; stepId: string; files: FileNotStored[] }[], DbError> {
    return tryQuery("stepExecutions.queryFilesNotStored", async () => {
        if (steps.length === 0) return [];
        const { rows } = await pool.query<{ run_id: string; step_id: string; files_not_stored: unknown }>({
            text: `SELECT s.run_id, s.step_id, s.files_not_stored
                   FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS requested(run_id, step_id, position)
                   JOIN cortex_step_executions s ON s.run_id = requested.run_id AND s.step_id = requested.step_id
                   WHERE s.analysis_id = $1 AND s.files_not_stored <> '[]'::jsonb
                   ORDER BY requested.position`,
            values: [analysisId, steps.map((step) => step.runId), steps.map((step) => step.stepId)],
        });
        return rows.map((row) => ({ runId: row.run_id, stepId: row.step_id, files: FilesNotStoredSchema.parse(row.files_not_stored) }));
    });
}

/**
 * The run that ran each reused step of a run, by step id. A step that the run ran itself has no entry. A step id is
 * model text, thus a reader tests a key with `Object.hasOwn`, never with `in` or a bare read.
 */
export function queryReusedStepRuns(pool: Querier, runId: string): ResultAsync<Record<string, string>, DbError> {
    return tryQuery("stepExecutions.queryReusedStepRuns", async () => {
        const result = await pool.query<{ step_id: string; reused_from_run_id: string }>({
            text: `SELECT step_id, reused_from_run_id
          FROM cortex_step_executions
          WHERE run_id = $1 AND reused_from_run_id IS NOT NULL`,
            values: [runId],
        });
        return Object.fromEntries(result.rows.map((row) => [row.step_id, row.reused_from_run_id]));
    });
}

/** The step counts of one run, from {@link countStepsByRuns}. */
export type RunStepCounts = {
    runId: string;
    doneSteps: number;
    runningSteps: number;
    totalSteps: number;
};

/**
 * The step counts of each run of a list, in one statement. `totalSteps` counts each row, the `synthesis` row
 * included, and `doneSteps` counts the `completed` rows: the rule of the analysis summary reads. A step that
 * waits counts in `totalSteps` only. A run with no row has no entry, and a caller reads it as 0.
 */
export function countStepsByRuns(pool: Querier, analysisId: string, runIds: readonly string[]): ResultAsync<RunStepCounts[], DbError> {
    return tryQuery("stepExecutions.countStepsByRuns", async () => {
        if (runIds.length === 0) return [];
        const result = await pool.query<{ run_id: string; done: number; running: number; total: number }>({
            text: `SELECT run_id,
                 COUNT(*) FILTER (WHERE status = 'completed')::int AS done,
                 COUNT(*) FILTER (WHERE status = 'running')::int AS running,
                 COUNT(*)::int AS total
          FROM cortex_step_executions
          WHERE analysis_id = $1 AND run_id = ANY($2::text[])
          GROUP BY run_id`,
            values: [analysisId, [...runIds]],
        });
        return result.rows.map((r) => ({ runId: r.run_id, doneSteps: r.done, runningSteps: r.running, totalSteps: r.total }));
    });
}

/**
 * The count of the completed plan steps that a retry of each run keeps, by run id, in one statement. A run that a retry
 * accepts has an entry, and the entry can be 0. An absent entry means that the run has no retry now: it has no plan, it
 * is `completed` or `running` and not paused, or the analysis holds no such run. `retryRun` has the same rule. The
 * reserved synthesis row is no step.
 */
export function countStepsKeptByRetry(pool: Querier, analysisId: string, runIds: readonly string[]): ResultAsync<Map<string, number>, DbError> {
    return tryQuery("stepExecutions.countStepsKeptByRetry", async () => {
        if (runIds.length === 0) return new Map<string, number>();
        const result = await pool.query<{ run_id: string; kept: number }>({
            text: `SELECT run_id,
                 (SELECT count(*)::int FROM cortex_step_executions s
                   WHERE s.run_id = cortex_runs.run_id AND s.status = 'completed' AND s.step_id <> 'synthesis') AS kept
          FROM cortex_runs
          WHERE run_id = ANY($1::text[]) AND analysis_id = $2 AND plan_id IS NOT NULL
            AND (status = ANY($3::text[]) OR (${pausedRunSql("$4")}))`,
            values: [[...runIds], analysisId, RETRYABLE_RUN_STATUSES, ACTIVE_STATUSES],
        });
        return new Map(result.rows.map((row) => [row.run_id, row.kept]));
    });
}

function stepModelsValue(row: Record<string, unknown>): unknown {
    return row.models ?? (row.started_at == null ? [] : [{ model: null }]);
}

function mapStepExecutionRow(row: Record<string, unknown>): StepExecutionRow {
    return StepExecutionRowSchema.parse({
        runId: row.run_id,
        stepId: row.step_id,
        analysisId: row.analysis_id,
        wave: Number(row.wave),
        agentId: row.agent_id,
        status: row.status,
        startedAt: row.started_at ?? null,
        completedAt: row.completed_at ?? null,
        // `duration_ms` is bigint, which `pg` delivers as a string; the schema wants the number.
        durationMs: row.duration_ms === undefined || row.duration_ms === null ? null : Number(row.duration_ms),
        error: row.error ?? null,
        attempts: row.attempts === undefined || row.attempts === null ? undefined : Number(row.attempts),
        lastErrorClass: row.last_error_class ?? null,
        finishReason: row.finish_reason ?? null,
        hitMaxSteps: row.hit_max_steps === 1 || row.hit_max_steps === true,
        blockedReason: row.blocked_reason ?? null,
        childWorkflowId: row.child_workflow_id ?? null,
        agentName: row.agent_name ?? null,
        promptHash: row.prompt_hash ?? null,
        reusedFromRunId: row.reused_from_run_id ?? null,
        models: stepModelsValue(row),
    });
}
