/**
 * Drop `idx_cortex_background_calls_live`. The sweeps use `idx_cortex_background_calls_live_thread`, and each write
 * of a live call pays for the unused index.
 *
 * The `DROP INDEX` takes `ACCESS EXCLUSIVE` on `cortex_background_calls` until the commit of the migrator. The migrator
 * runs in one transaction, which prevents `CONCURRENTLY`.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const dropTheUnusedLiveBackgroundCallsIndex: Migration = {
    async up(db) {
        await sql`DROP INDEX IF EXISTS idx_cortex_background_calls_live`.execute(db);
    },
};
