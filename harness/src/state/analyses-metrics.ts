/**
 * Cross-entity aggregate reads for a list of analyses. Each read takes the ids
 * of a page and sends one statement, whatever the length of the list: an
 * embedder builds the per-analysis summary of a list from these reads, never
 * from one read for each analysis.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { TOKEN_USAGE_FIELDS, type TokenUsageRollup } from "../contracts/usage.js";
import { tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";
import type { RunStatus, TerminalRunStatus } from "./schema.js";

/** The newest run of one analysis, with the title of its plan and the counts of its step rows. */
export type LatestRunSummary = {
    readonly analysisId: string;
    readonly runId: string;
    readonly status: RunStatus;
    readonly planTitle: string | null;
    readonly doneSteps: number;
    readonly totalSteps: number;
    readonly startedAt: string;
    readonly completedAt: string | null;
    /**
     * The sum of the usage of the step rows of the run, so it grows as each step ends. A field that no row reported is
     * absent, and `null` means that no row reported a field.
     */
    readonly usage: TokenUsageRollup | null;
};

/** A run of a list of run ids, with the fields of the newest-run read and the thread of the run. */
export type RunProgressSummary = LatestRunSummary & {
    /** The thread of the run as the ledger stores it, or `null`. */
    readonly threadId: string | null;
};

/** A terminal run that ended at or after a time. */
export type EndedRunSummary = {
    readonly analysisId: string;
    readonly runId: string;
    readonly status: TerminalRunStatus;
    readonly completedAt: string;
};

export function queryRunCountsByAnalyses(
    pool: Querier,
    analysisIds: string[],
): ResultAsync<Array<{ analysisId: string; status: string; count: number }>, DbError> {
    if (analysisIds.length === 0) return okAsync([]);
    return tryQuery("analysesMetrics.queryRunCountsByAnalyses", async () => {
        const result = await pool.query<{
            analysis_id: string;
            status: string;
            count: number;
        }>({
            text: `SELECT analysis_id, status, COUNT(*)::int AS count
             FROM cortex_runs
             WHERE analysis_id = ANY($1::text[])
             GROUP BY analysis_id, status`,
            values: [analysisIds],
        });
        return result.rows.map((r) => ({
            analysisId: r.analysis_id,
            status: r.status,
            count: r.count,
        }));
    });
}

export function queryThreadCountsByAnalyses(pool: Querier, analysisIds: string[]): ResultAsync<Array<{ analysisId: string; count: number }>, DbError> {
    if (analysisIds.length === 0) return okAsync([]);
    return tryQuery("analysesMetrics.queryThreadCountsByAnalyses", async () => {
        const result = await pool.query<{
            analysis_id: string;
            count: number;
        }>({
            text: `SELECT analysis_id, COUNT(*)::int AS count
             FROM cortex_analysis_threads
             WHERE analysis_id = ANY($1::text[])
               AND deleted_at IS NULL
             GROUP BY analysis_id`,
            values: [analysisIds],
        });
        return result.rows.map((r) => ({
            analysisId: r.analysis_id,
            count: r.count,
        }));
    });
}

/** The folder datasets (a Zarr store, a 10x folder, a DICOM series) that the steps of one analysis wrote. */
export type DatasetTotals = {
    readonly analysisId: string;
    readonly datasets: number;
    /** The sum of the files of those datasets. */
    readonly files: number;
};

/** An analysis with no such dataset has no entry. A dataset counts also when the host did not store its files. */
export function queryDatasetTotalsByAnalyses(pool: Querier, analysisIds: string[]): ResultAsync<DatasetTotals[], DbError> {
    if (analysisIds.length === 0) return okAsync([]);
    return tryQuery("analysesMetrics.queryDatasetTotalsByAnalyses", async () => {
        const result = await pool.query<{
            analysis_id: string;
            datasets: number;
            files: number;
        }>({
            // The sum passes the range of `int`, and `pg` gives a `float8` as a number.
            text: `SELECT owner_id AS analysis_id, COUNT(*)::int AS datasets, SUM(members)::float8 AS files
             FROM cortex_items
             WHERE owner_id = ANY($1::text[])
               AND owner_kind = 'analysis'
               AND origin = 'step'
               AND shape IN ('zarr', '10x', 'dicom')
             GROUP BY owner_id`,
            values: [analysisIds],
        });
        return result.rows.map((r) => ({
            analysisId: r.analysis_id,
            datasets: r.datasets,
            files: r.files,
        }));
    });
}

/** A plan title as text: trimmed with `trim()`, and `null` when it is blank. The SQL gives the title only when it is a string. */
function titleOf(title: string | null): string | null {
    const trimmed = title?.trim() ?? "";
    return trimmed === "" ? null : trimmed;
}

type RunProgressRow = {
    analysis_id: string;
    run_id: string;
    status: RunStatus;
    started_at: string;
    completed_at: string | null;
    plan_title: string | null;
    done_steps: number;
    total_steps: number;
    usage: TokenUsageRollup | null;
};

/**
 * The columns of a run summary over a run alias `r`, and the plan alias `p` and
 * the step count alias `s` of `RUN_PROGRESS_JOINS`. The two reads of a run
 * summary put these after their own selection of `r`, thus the title rule and
 * the step count rule have one text.
 */
const RUN_PROGRESS_COLUMNS = `r.analysis_id, r.run_id, r.status, r.started_at, r.completed_at,
                    CASE WHEN jsonb_typeof(p.plan->'title') = 'string' THEN p.plan->>'title' END AS plan_title,
                    s.done_steps, s.total_steps, s.usage`;

/**
 * One sum for each field of the token usage rollup, as a JSONB object. A row adds to a field only when the stored value
 * is a JSON number, so a malformed `usage` (a scalar, an array, a string or null field) adds nothing and cannot fail the
 * cast. A field that no row reported sums to null, and `jsonb_strip_nulls` drops it: the field is absent, never zero.
 * `NULLIF` turns an object with no field into null.
 */
const USAGE_SUM_SQL = `NULLIF(jsonb_strip_nulls(jsonb_build_object(${TOKEN_USAGE_FIELDS.map(
    (field) => `'${field}', SUM(CASE WHEN jsonb_typeof(usage->'${field}') = 'number' THEN (usage->>'${field}')::numeric END)`,
).join(", ")})), '{}'::jsonb)`;

/** The plan join and the step count subquery for a run alias `r` that selects `analysis_id`, `run_id`, and `plan_id`. */
const RUN_PROGRESS_JOINS = `LEFT JOIN cortex_plans p ON p.plan_id = r.plan_id AND p.analysis_id = r.analysis_id
             CROSS JOIN LATERAL (
                 SELECT COUNT(*)::int AS total_steps,
                        (COUNT(*) FILTER (WHERE status = 'completed'))::int AS done_steps,
                        ${USAGE_SUM_SQL} AS usage
                 FROM cortex_step_executions
                 WHERE run_id = r.run_id
             ) s`;

const MAX_RUNS_IN_FLIGHT = 200;

function toRunSummary(row: RunProgressRow): LatestRunSummary {
    return {
        analysisId: row.analysis_id,
        runId: row.run_id,
        status: row.status,
        planTitle: titleOf(row.plan_title),
        doneSteps: row.done_steps,
        totalSteps: row.total_steps,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        usage: row.usage ?? null,
    };
}

/**
 * The newest run of each analysis of a list, in one statement. An analysis with
 * no run has no entry. The newest run has the latest `started_at`, and `run_id`
 * breaks a tie in descending order. The `LATERAL` subquery reads
 * `idx_cortex_runs_analysis_started`, thus one index entry for each analysis
 * and not a sort of the run history.
 *
 * The plan joins on `plan_id` and `analysis_id`: a plan of a different analysis
 * gives no title, the scope rule of `loadPlan`. The statement gives the title
 * only when it is a string, and the row mapping trims it with `trim()`, the
 * rule of the cli `planTitleOf`. A blank title or a title that is not a string
 * reads as `null`. The step counts
 * cover the ledger rows of the selected run only, the reserved synthesis row
 * included.
 */
export function queryLatestRunsByAnalyses(pool: Querier, analysisIds: string[]): ResultAsync<LatestRunSummary[], DbError> {
    if (analysisIds.length === 0) return okAsync([]);
    return tryQuery("analysesMetrics.queryLatestRunsByAnalyses", async () => {
        const result = await pool.query<RunProgressRow>({
            text: `SELECT ${RUN_PROGRESS_COLUMNS}
             FROM unnest($1::text[]) AS a(id)
             CROSS JOIN LATERAL (
                 SELECT analysis_id, run_id, status, started_at, completed_at, plan_id
                 FROM cortex_runs
                 WHERE analysis_id = a.id
                 ORDER BY started_at DESC, run_id DESC
                 LIMIT 1
             ) r
             ${RUN_PROGRESS_JOINS}`,
            values: [analysisIds],
        });
        return result.rows.map(toRunSummary);
    });
}

/**
 * The line of each analysis of a list, in one statement: the line of its newest run that has one, by the order of
 * {@link queryLatestRunsByAnalyses}. An analysis with no such run has no entry. The `LATERAL` subquery reads the partial
 * index `idx_cortex_runs_about_line`, thus an analysis with no line costs no read of its run history.
 */
export function queryAboutLinesByAnalyses(pool: Querier, analysisIds: string[]): ResultAsync<{ analysisId: string; aboutLine: string }[], DbError> {
    if (analysisIds.length === 0) return okAsync([]);
    return tryQuery("analysesMetrics.queryAboutLinesByAnalyses", async () => {
        const result = await pool.query<{ analysis_id: string; about_line: string }>({
            text: `SELECT r.analysis_id, r.about_line
             FROM unnest($1::text[]) AS a(id)
             CROSS JOIN LATERAL (
                 SELECT analysis_id, about_line
                 FROM cortex_runs
                 WHERE analysis_id = a.id AND about_line IS NOT NULL
                 ORDER BY started_at DESC, run_id DESC
                 LIMIT 1
             ) r`,
            values: [analysisIds],
        });
        return result.rows.map((row) => ({ analysisId: row.analysis_id, aboutLine: row.about_line }));
    });
}

/**
 * The progress of each run of a list of run ids, in one statement. An id with
 * no run row has no entry. The entries come newest first by `started_at`, and
 * `run_id` breaks a tie in descending order. The plan title and the step counts
 * follow the rules of `queryLatestRunsByAnalyses`, and each entry adds the
 * thread of the run.
 */
export function queryRunProgressByRuns(pool: Querier, runIds: string[]): ResultAsync<RunProgressSummary[], DbError> {
    if (runIds.length === 0) return okAsync([]);
    return tryQuery("analysesMetrics.queryRunProgressByRuns", async () => {
        const result = await pool.query<RunProgressRow & { thread_id: string | null }>({
            text: `SELECT ${RUN_PROGRESS_COLUMNS}, r.thread_id
             FROM cortex_runs r
             ${RUN_PROGRESS_JOINS}
             WHERE r.run_id = ANY($1::text[])
             ORDER BY r.started_at DESC, r.run_id DESC`,
            values: [runIds],
        });
        return result.rows.map((row) => ({ ...toRunSummary(row), threadId: row.thread_id }));
    });
}

export type RunsInFlightInput = {
    readonly analysisIds: readonly string[];
    /** Narrow to the runs of one person. A run with no user id never matches. Omitting it narrows nothing. */
    readonly userId?: string;
    /** The most runs to give. It clamps to 1 to 200, the bounds of `listRecentThreads`. */
    readonly limit: number;
};

/**
 * The `running` runs of a list of analyses, in one statement, newest start first, with `run_id` breaking a tie in
 * descending order. Each entry is the progress entry of `queryRunProgressByRuns`, over the same column and join
 * text. A user id narrows the result to the runs whose `user_id` equals it.
 */
export function queryRunsInFlightByAnalyses(pool: Querier, input: RunsInFlightInput): ResultAsync<RunProgressSummary[], DbError> {
    if (input.analysisIds.length === 0) return okAsync([]);
    return tryQuery("analysesMetrics.queryRunsInFlightByAnalyses", async () => {
        const result = await pool.query<RunProgressRow & { thread_id: string | null }>({
            text: `SELECT ${RUN_PROGRESS_COLUMNS}, r.thread_id
             FROM cortex_runs r
             ${RUN_PROGRESS_JOINS}
             WHERE r.analysis_id = ANY($1::text[])
               AND r.status = 'running'
               AND ($2::text IS NULL OR r.user_id = $2)
             ORDER BY r.started_at DESC, r.run_id DESC
             LIMIT $3`,
            values: [input.analysisIds, input.userId ?? null, Math.min(Math.max(input.limit, 1), MAX_RUNS_IN_FLIGHT)],
        });
        return result.rows.map((row) => ({ ...toRunSummary(row), threadId: row.thread_id }));
    });
}

/**
 * The newest `limit` terminal runs of every analysis that ended at or after
 * `since`, newest completion first, with `run_id` breaking a tie in descending
 * order. `since` is in the form of `toISOString()`, the form of each
 * `completed_at` stamp, thus the text comparison is the time comparison. The
 * statement walks `idx_cortex_runs_completed`.
 */
export function queryRunsEndedSince(pool: Querier, input: { since: string; limit: number }): ResultAsync<EndedRunSummary[], DbError> {
    return tryQuery("analysesMetrics.queryRunsEndedSince", async () => {
        const result = await pool.query<{ analysis_id: string; run_id: string; status: TerminalRunStatus; completed_at: string }>({
            text: `SELECT analysis_id, run_id, status, completed_at
             FROM cortex_runs
             WHERE status IN ('completed', 'partial', 'failed', 'canceled')
               AND completed_at >= $1
             ORDER BY completed_at DESC, run_id DESC
             LIMIT $2`,
            values: [input.since, input.limit],
        });
        return result.rows.map((row) => ({
            analysisId: row.analysis_id,
            runId: row.run_id,
            status: row.status,
            completedAt: row.completed_at,
        }));
    });
}
