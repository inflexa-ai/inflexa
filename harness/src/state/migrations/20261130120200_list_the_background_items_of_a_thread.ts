/**
 * Serve the list of the background items of a thread: the calls of the thread that ended in a window, by their state
 * and their end.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const listTheBackgroundItemsOfAThread: Migration = {
    async up(db) {
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_background_calls_ended ON cortex_background_calls(thread_id, state, ended_at)`.execute(db);
    },
};
