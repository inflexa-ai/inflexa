/**
 * A row of `cortex_purged_analyses` says that an analysis is purged. Nothing else says it: the purge removes the rows of the
 * analysis, and an analysis with only a chat never had one in `cortex_analysis_state`. A provenance fact that the log
 * refuses after the purge finds the id here, and then its row keeps no content. The log can refuse a fact at any later
 * time, thus no code deletes a row.
 *
 * The column `delta` of `cortex_prov_events` has no statistics. `ANALYZE` copies the values of a column up to 1 kB into
 * them, and there the content of a refused fact stays after a purge, until the next `ANALYZE`.
 *
 * The migration blocks no read and no write of the earlier release, and its duration does not grow with the size of the
 * database. It makes a new table, and it holds the lock `SHARE UPDATE EXCLUSIVE` on `cortex_prov_events`. For that lock only a
 * `VACUUM`, an `ANALYZE`, or another change of the schema waits.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const rememberThePurgedAnalyses: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_purged_analyses (
            analysis_id UUID PRIMARY KEY
        )`.execute(db);
        await sql`ALTER TABLE cortex_prov_events ALTER COLUMN delta SET STATISTICS 0`.execute(db);
    },
};
