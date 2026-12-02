/**
 * Add the watches of the threads on the steps of a run. The end of a watched step puts an item into the inbox of each
 * watching thread. The table carries no analysis column: a row reaches its analysis through its thread, and the purge
 * of an analysis removes the rows of its threads.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const watchTheStepsOfARun: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_step_watches (
            run_id TEXT NOT NULL,
            step_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (run_id, step_id, thread_id)
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_step_watches_thread ON cortex_step_watches(thread_id)`.execute(db);
    },
};
