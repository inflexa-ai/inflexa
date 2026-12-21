import type { ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { stripNulCharacters } from "../input-sanitization.js";
import type { Querier } from "./db.js";
import { ORPHANED_RUN_GRACE_MS } from "./runs.js";

export type RetryAttemptRequest = {
    readonly attemptId: string;
    readonly userId: string;
    readonly orgId: string;
    readonly analysisId: string;
    readonly projectId: string;
    readonly sourceRunId: string;
    readonly requestedThreadId: string | null;
};

export type RetryAttempt =
    | { type: "missing" }
    | { type: "conflict" }
    | { type: "started"; runId: string; planId: string }
    | { type: "pending"; runId: string; planId: string }
    | { type: "reserved"; runId: string; planId: string };

export type RetryAttemptReopening = { type: "reopened"; threadId: string | null } | { type: "busy" } | { type: "started" };

type AttemptRow = {
    matches: boolean;
    run_id: string;
    plan_id: string | null;
    started: boolean;
    live: boolean;
};

type ReopeningRow = {
    outcome: "reopen" | "busy" | "started";
    thread_id: string | null;
};

/**
 * Read the attempt with the run that it binds. The analysis, the user, and the source run of the request
 * are compared with the attempt and the run row. A workflow row, the `started` flag, or a status past
 * `running` and `failed` proves that the run started. Without that proof, a `running` run whose `started_at`
 * is inside {@link ORPHANED_RUN_GRACE_MS} has a live dispatcher, and the attempt is `pending`. Any other
 * attempt is `reserved`: a reopen can take its run.
 */
export function readRetryAttempt(q: Querier, request: RetryAttemptRequest, now: number = Date.now()): ResultAsync<RetryAttempt, DbError> {
    return tryQuery("retryAttempts.read", async (): Promise<RetryAttempt> => {
        const { rows } = await q.query<AttemptRow>(
            `SELECT (a.org_id = $2 AND a.project_id = $3 AND a.requested_thread_id IS NOT DISTINCT FROM $4
                        AND r.user_id IS NOT DISTINCT FROM $5 AND r.analysis_id = $6 AND a.source_run_id = $7) AS matches,
                    a.run_id, r.plan_id,
                    (a.started OR r.status NOT IN ('running', 'failed')
                        OR EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = a.run_id)) AS started,
                    (r.status = 'running' AND r.started_at >= $8::text) AS live
             FROM cortex_retry_attempts a JOIN cortex_runs r ON r.run_id = a.run_id
             WHERE a.attempt_id = $1::uuid`,
            [
                request.attemptId,
                request.orgId,
                request.projectId,
                request.requestedThreadId,
                request.userId,
                request.analysisId,
                request.sourceRunId,
                new Date(now - ORPHANED_RUN_GRACE_MS).toISOString(),
            ],
        );
        const row = rows[0];
        if (row === undefined) return { type: "missing" };
        if (!row.matches) return { type: "conflict" };
        if (row.plan_id === null) throw new Error("a retry attempt run has no plan");
        return { type: row.started ? "started" : row.live ? "pending" : "reserved", runId: row.run_id, planId: row.plan_id };
    });
}

export function insertRetryAttempt(client: TransactionQuerier, request: RetryAttemptRequest, runId: string, dispatchToken: string): ResultAsync<void, DbError> {
    return tryMutation("retryAttempts.insert", async () => {
        await client.query(
            `INSERT INTO cortex_retry_attempts (attempt_id, run_id, source_run_id, dispatch_token, org_id, project_id, requested_thread_id)
             VALUES ($1::uuid, $2, $3, $4::uuid, $5, $6, $7)`,
            [request.attemptId, runId, request.sourceRunId, dispatchToken, request.orgId, request.projectId, request.requestedThreadId],
        );
    });
}

/**
 * Reopen the run of a reserved attempt, under the lock of its plan. The run row stays locked until the commit.
 * A run with a workflow row, a set `started` flag, or a status past `running` and `failed` counts as started and
 * stays as it is. A `running` run whose `started_at` is inside {@link ORPHANED_RUN_GRACE_MS} has a live
 * dispatcher, thus it is busy. Any other run is `running` again, and it starts after the newest run of its plan.
 * A reopen writes `dispatchToken`, thus a dispatcher with an older token cannot fail the run
 * ({@link failRetryDispatch}). The saved thread of the run must be a thread of the same analysis and user. An
 * archived thread passes. Otherwise the run loses its thread and its subscription to that thread, because the
 * subscription has no foreign key to the thread, and a recreated thread id would get the events of the run.
 * The active-plan index can refuse the update, and the refusal comes as a `constraint_violation`.
 */
export function reopenRetryAttemptRun(
    client: TransactionQuerier,
    args: { runId: string; analysisId: string; planId: string; now: number; dispatchToken: string },
): ResultAsync<RetryAttemptReopening, DbError> {
    return tryMutation("retryAttempts.reopen", async (): Promise<RetryAttemptReopening> => {
        const { rows } = await client.query<ReopeningRow>(
            `WITH target AS MATERIALIZED (
                 SELECT r.run_id, r.status, r.started_at, r.thread_id, r.analysis_id, r.user_id,
                        (a.started OR EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = r.run_id)) AS flagged
                 FROM cortex_runs r JOIN cortex_retry_attempts a ON a.run_id = r.run_id
                 WHERE r.run_id = $1 AND r.analysis_id = $2 AND r.plan_id = $3
                 FOR NO KEY UPDATE OF r
             ), saved_thread AS MATERIALIZED (
                 SELECT th.thread_id
                 FROM cortex_analysis_threads th JOIN target t ON th.thread_id = t.thread_id
                 WHERE th.analysis_id = t.analysis_id AND th.user_id = t.user_id
                 FOR SHARE OF th
             ), verdict AS (
                 SELECT t.run_id, t.thread_id,
                        CASE WHEN t.flagged OR t.status NOT IN ('running', 'failed') THEN 'started'
                             WHEN t.status = 'running' AND t.started_at >= $5::text THEN 'busy'
                             ELSE 'reopen' END AS outcome,
                        (t.thread_id IS NULL OR EXISTS (SELECT 1 FROM saved_thread)) AS thread_ok
                 FROM target t
             ), newest AS (
                 SELECT max(started_at)::timestamptz AS started_at FROM cortex_runs WHERE analysis_id = $2 AND plan_id = $3
             ), reopened AS (
                 UPDATE cortex_runs r
                 SET status = 'running', error = NULL, completed_at = NULL,
                     thread_id = CASE WHEN v.thread_ok THEN r.thread_id END,
                     started_at = CASE WHEN n.started_at IS NULL OR n.started_at + interval '1 millisecond' <= $4::text::timestamptz THEN $4::text
                                       ELSE to_char((n.started_at + interval '1 millisecond') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
                 FROM verdict v, newest n
                 WHERE r.run_id = v.run_id AND v.outcome = 'reopen'
                 RETURNING r.run_id
             ), rebound AS (
                 UPDATE cortex_retry_attempts a SET dispatch_token = $6::uuid
                 FROM verdict v
                 WHERE a.run_id = v.run_id AND v.outcome = 'reopen'
                 RETURNING a.run_id
             ), unsubscribed AS (
                 DELETE FROM cortex_run_subscriptions s
                 USING verdict v
                 WHERE s.run_id = v.run_id AND s.thread_id = v.thread_id AND v.outcome = 'reopen' AND NOT v.thread_ok
                 RETURNING s.run_id
             )
             SELECT outcome, CASE WHEN thread_ok THEN thread_id END AS thread_id FROM verdict`,
            [
                args.runId,
                args.analysisId,
                args.planId,
                new Date(args.now).toISOString(),
                new Date(args.now - ORPHANED_RUN_GRACE_MS).toISOString(),
                args.dispatchToken,
            ],
        );
        const row = rows[0];
        if (row === undefined) throw new Error("the run of a retry attempt is missing from its plan");
        if (row.outcome === "reopen") return { type: "reopened", threadId: row.thread_id };
        return { type: row.outcome };
    });
}

/**
 * Fail the run of a retry attempt for the dispatcher that holds `dispatchToken`. It gives true when it wrote the row.
 * A run that is not `running`, or an attempt with another token (a reopen made a newer dispatcher), writes nothing.
 * The statement locks the run and then the attempt, and a concurrent reopen takes the same locks in the same order. The
 * match is evaluated again on the locked rows, thus a dispatcher whose token a reopen replaced cannot fail the reopened run.
 */
export function failRetryDispatch(q: Querier, args: { runId: string; dispatchToken: string; reason: string }): ResultAsync<boolean, DbError> {
    const now = new Date().toISOString();
    return tryMutation("retryAttempts.failDispatch", async () => {
        const result = await q.query(
            `WITH target AS MATERIALIZED (
                 SELECT r.run_id
                 FROM cortex_runs r JOIN cortex_retry_attempts a ON a.run_id = r.run_id
                 WHERE r.run_id = $1 AND r.status = 'running' AND a.dispatch_token = $2::uuid
                 FOR NO KEY UPDATE OF r, a
             )
             UPDATE cortex_runs r SET status = 'failed', completed_at = $3, error = $4
             FROM target t
             WHERE r.run_id = t.run_id AND r.status = 'running'`,
            [args.runId, args.dispatchToken, now, stripNulCharacters(args.reason)],
        );
        return (result.rowCount ?? 0) > 0;
    });
}

/** A best-effort second proof of a start: a workflow row is the first. */
export function markRetryAttemptStarted(q: Querier, runId: string): ResultAsync<void, DbError> {
    return tryMutation("retryAttempts.markStarted", async () => {
        await q.query("UPDATE cortex_retry_attempts SET started = true WHERE run_id = $1", [runId]);
    });
}
