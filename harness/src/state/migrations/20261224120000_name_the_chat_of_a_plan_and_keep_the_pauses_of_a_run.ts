/**
 * Give a stored plan its chat, a run the time of its approval, and an item the thread of its first write, and add
 * `cortex_run_pauses`, the record of each time a run started to wait for a person. No statement fills a value, thus a
 * row from before this migration holds none.
 *
 * Each `ALTER TABLE` takes `ACCESS EXCLUSIVE` on its table until the commit of the migrator. Each one changes only the
 * catalog, thus its duration does not grow with the count of the rows: the new columns have no default, and the new
 * check of `cortex_items` is `NOT VALID`, because each row that the table holds has no first thread. The index is on a
 * table that the same transaction made, thus it stops no writer. The foreign key of `cortex_run_pauses` takes
 * `SHARE ROW EXCLUSIVE` on `cortex_runs`, which the transaction already locks, and it has no row to check. The earlier
 * release names none of the new columns, thus it runs beside them.
 *
 * A record goes with the row of its run, by cascade, because a purge of the earlier release deletes the runs and does
 * not know the table. The primary key starts with `run_id`, thus the cascade has an index. The record holds only the
 * kind of the cause, because a URL or the text of a host must not stay readable after the resume. The kind has no check,
 * thus a new kind needs no migration.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const nameTheChatOfAPlanAndKeepThePausesOfARun: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_plans ADD COLUMN IF NOT EXISTS thread_id TEXT`.execute(db);
        await sql`ALTER TABLE cortex_runs ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`.execute(db);
        await sql`ALTER TABLE cortex_items
            ADD COLUMN IF NOT EXISTS first_thread_id TEXT,
            DROP CONSTRAINT IF EXISTS cortex_items_first_thread_check,
            ADD CONSTRAINT cortex_items_first_thread_check CHECK (first_thread_id IS NULL OR origin <> 'listed') NOT VALID`.execute(db);
        await sql`CREATE TABLE IF NOT EXISTS cortex_run_pauses (
            pause_id TEXT NOT NULL,
            run_id TEXT NOT NULL REFERENCES cortex_runs(run_id) ON DELETE CASCADE,
            analysis_id TEXT NOT NULL,
            cause TEXT NOT NULL,
            paused_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (run_id, pause_id)
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_run_pauses_analysis ON cortex_run_pauses (analysis_id, paused_at DESC)`.execute(db);
    },
};
