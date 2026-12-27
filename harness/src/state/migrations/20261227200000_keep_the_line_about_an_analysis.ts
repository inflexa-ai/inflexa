/**
 * `about_line` is the line that the synthesis of a run gives about its analysis. A run with no line holds `NULL`, and no
 * statement writes a line for an earlier run, thus there is no backfill.
 *
 * The partial index holds only the runs with a line, in the order of the newest run. The read of the lines of a list of
 * analyses thus takes one index entry for each analysis. Without it, an analysis with no line costs a read of each of its
 * runs: a page of 50 analyses with 4,000 runs each took 95 ms, and 0.02 ms with it.
 *
 * Each row obeys the check already, thus it is added `NOT VALID` and no statement reads the table for it: the database
 * checks each later write. The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_runs` until the commit of the migrator.
 * It changes only the catalog. The index build then reads the whole table under that lock, thus a read and a write of a
 * run wait for it, and its duration grows with the count of the rows: about 80 ms for 500,000 runs (325 MB, warm cache). The
 * migrator runs in one transaction, thus `CONCURRENTLY` is not possible. The earlier release does not name the column,
 * thus it runs beside it.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheLineAboutAnAnalysis: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_runs
            ADD COLUMN IF NOT EXISTS about_line TEXT,
            DROP CONSTRAINT IF EXISTS cortex_runs_about_line_check,
            ADD CONSTRAINT cortex_runs_about_line_check CHECK (char_length(about_line) BETWEEN 1 AND 100) NOT VALID`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_runs_about_line
            ON cortex_runs (analysis_id, started_at DESC, run_id DESC) WHERE about_line IS NOT NULL`.execute(db);
    },
};
