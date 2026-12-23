/**
 * The subscriptions of the threads to a run. A thread with the mode `wake` gets each event of the run as an item that
 * wakes it. A thread with the mode `observe` gets the same items with no wake.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

export type SubscriptionMode = "wake" | "observe";

export type RunSubscription = { readonly threadId: string; readonly mode: SubscriptionMode };

/**
 * Subscribe a thread to a run. A second subscription of the same thread keeps the first row. The run and the thread must
 * have their rows in one analysis, else there is no subscription: a purge finds it only through the thread of its analysis.
 */
export function subscribeThread(
    pool: Querier,
    subscription: { readonly runId: string; readonly threadId: string; readonly mode: SubscriptionMode },
): ResultAsync<void, DbError> {
    return tryMutation("runSubscriptions.subscribe", () =>
        pool.query(
            `INSERT INTO cortex_run_subscriptions (run_id, thread_id, mode)
             SELECT r.run_id, t.thread_id, $3 FROM cortex_runs r JOIN cortex_analysis_threads t ON t.analysis_id = r.analysis_id
              WHERE r.run_id = $1 AND t.thread_id = $2
             ON CONFLICT DO NOTHING`,
            [subscription.runId, subscription.threadId, subscription.mode],
        ),
    ).map(() => undefined);
}

const SubscriptionRowSchema = z.object({ thread_id: z.string(), mode: z.enum(["wake", "observe"]) });

/** The subscriptions of a run, in the order of the threads. The primary key serves the read. */
export function subscribersOf(pool: Querier, runId: string): ResultAsync<RunSubscription[], DbError> {
    return tryQuery("runSubscriptions.of", async () => {
        const { rows } = await pool.query("SELECT thread_id, mode FROM cortex_run_subscriptions WHERE run_id = $1 ORDER BY thread_id", [runId]);
        return rows.map((row) => {
            const parsed = SubscriptionRowSchema.parse(row);
            return { threadId: parsed.thread_id, mode: parsed.mode };
        });
    });
}

const RunOfNameRowSchema = z.object({ run_id: z.string(), status: z.string() });

/**
 * The runs of an analysis that a name gives: the run id, or the handle of its run agent (`run-` and the first 8 hex
 * digits of the run id). Two runs can share a handle, thus the read gives at most two runs.
 */
export function runsOfName(
    pool: Querier,
    request: { readonly analysisId: string; readonly name: string },
): ResultAsync<{ readonly runId: string; readonly status: string }[], DbError> {
    return tryQuery("runSubscriptions.runsOfName", async () => {
        const { rows } = await pool.query(
            `SELECT run_id, status FROM cortex_runs
              WHERE analysis_id = $1 AND (run_id = $2 OR 'run-' || left(replace(run_id, '-', ''), 8) = $2)
              ORDER BY started_at DESC LIMIT 2`,
            [request.analysisId, request.name],
        );
        return rows.map((row) => {
            const parsed = RunOfNameRowSchema.parse(row);
            return { runId: parsed.run_id, status: parsed.status };
        });
    });
}

/** The event of a step that a watch waits for: its start or its end. */
export type StepWatchEvent = "started" | "ended";

/** Watch one event of one step of a run from a thread. A second watch of the same event keeps the first row. */
export function watchStep(
    pool: Querier,
    watch: { readonly runId: string; readonly stepId: string; readonly threadId: string; readonly event: StepWatchEvent },
): ResultAsync<void, DbError> {
    return tryMutation("runSubscriptions.watchStep", () =>
        pool.query("INSERT INTO cortex_step_watches (run_id, step_id, event, thread_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
            watch.runId,
            watch.stepId,
            watch.event,
            watch.threadId,
        ]),
    ).map(() => undefined);
}

/** The threads that watch one event of one step of a run, in order. The primary key serves the read. */
export function stepWatchersOf(
    pool: Querier,
    step: { readonly runId: string; readonly stepId: string; readonly event: StepWatchEvent },
): ResultAsync<string[], DbError> {
    return tryQuery("runSubscriptions.stepWatchersOf", async () => {
        const { rows } = await pool.query<{ thread_id: string }>(
            "SELECT thread_id FROM cortex_step_watches WHERE run_id = $1 AND step_id = $2 AND event = $3 ORDER BY thread_id",
            [step.runId, step.stepId, step.event],
        );
        return rows.map((row) => row.thread_id);
    });
}

/** True when a thread watches one event of one step of a run. */
export function watchesStep(
    pool: Querier,
    watch: { readonly runId: string; readonly stepId: string; readonly threadId: string; readonly event: StepWatchEvent },
): ResultAsync<boolean, DbError> {
    return tryQuery("runSubscriptions.watchesStep", async () => {
        const { rows } = await pool.query("SELECT 1 FROM cortex_step_watches WHERE run_id = $1 AND step_id = $2 AND event = $3 AND thread_id = $4", [
            watch.runId,
            watch.stepId,
            watch.event,
            watch.threadId,
        ]);
        return rows.length > 0;
    });
}

/** The status of one step of a run, or `undefined` when the run has no such step. The start of a run seeds a row for each step. */
export function stepStatusOf(pool: Querier, step: { readonly runId: string; readonly stepId: string }): ResultAsync<string | undefined, DbError> {
    return tryQuery("runSubscriptions.stepStatusOf", async () => {
        const { rows } = await pool.query<{ status: string }>("SELECT status FROM cortex_step_executions WHERE run_id = $1 AND step_id = $2", [
            step.runId,
            step.stepId,
        ]);
        return rows[0]?.status;
    });
}

/** The note of a step whose event occurred already: the step started, or it ended. `undefined`: the event can still occur. */
export function stepEventPassed(event: StepWatchEvent, status: string): string | undefined {
    if (status !== "pending" && status !== "running") return "The step ended already.";
    if (event === "started" && status === "running") return "The step started already.";
    return undefined;
}
