/**
 * Add the subscriptions of the threads to a run. The run puts its events into the inbox of each subscribed thread. The
 * table carries no analysis column: a row reaches its analysis through its thread, and the purge of an analysis
 * removes the rows of its threads.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const subscribeTheThreadsToARun: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_run_subscriptions (
            run_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            mode TEXT NOT NULL CHECK (mode IN ('wake', 'observe')),
            created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (run_id, thread_id)
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_run_subscriptions_thread ON cortex_run_subscriptions(thread_id)`.execute(db);
    },
};
