/**
 * A row of a step holds `files_not_stored`, the files of the step that the storage of the host did not store. A row with
 * no such file holds `NULL`, thus there is no backfill. The bound of the check is `MAX_FILES_NOT_STORED`.
 *
 * Each row obeys the check already, thus it is added `NOT VALID` and no statement reads the table: the database checks
 * each later write. The earlier release does not write the column, thus it runs beside this check.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_step_executions` until the commit of the migrator, thus a read and
 * a write of a step wait for that long. It changes only the catalog, thus its duration does not grow with the count of the
 * rows.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheFilesThatAreNotStored: Migration = {
    async up(db) {
        // `jsonb_array_length` raises on a value that is not an array, and only `CASE` fixes the order of the two tests.
        await sql`ALTER TABLE cortex_step_executions
            ADD COLUMN IF NOT EXISTS files_not_stored JSONB,
            DROP CONSTRAINT IF EXISTS cortex_step_executions_files_not_stored_check,
            ADD CONSTRAINT cortex_step_executions_files_not_stored_check CHECK (
                CASE jsonb_typeof(files_not_stored)
                    WHEN 'array' THEN jsonb_array_length(files_not_stored) BETWEEN 1 AND 100
                    ELSE files_not_stored IS NULL
                END
            ) NOT VALID`.execute(db);
    },
};
