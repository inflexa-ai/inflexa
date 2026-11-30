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

/** Subscribe a thread to a run. A second subscription of the same thread keeps the first row. */
export function subscribeThread(
    pool: Querier,
    subscription: { readonly runId: string; readonly threadId: string; readonly mode: SubscriptionMode },
): ResultAsync<void, DbError> {
    return tryMutation("runSubscriptions.subscribe", () =>
        pool.query("INSERT INTO cortex_run_subscriptions (run_id, thread_id, mode) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
            subscription.runId,
            subscription.threadId,
            subscription.mode,
        ]),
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
