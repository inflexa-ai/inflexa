/**
 * Keep on the row of a source profile which attempt ended it, and the request flag that the end cleared. The terminal
 * write of an attempt clears the flag, and it gives the flag back to the attempt: a set flag starts the next attempt. A
 * crash after that write commits and before DBOS records the step loses the flag, because the replay of the step finds
 * a row that is not `running` any more. With the end on the row, the replay of the same write reads it and gives the
 * same outcome, and the claim of the next attempt can tell its own earlier claim from the claim of a trigger.
 *
 * Both columns are `NULL` on a `running` row, and both are set after the terminal write of an attempt. A claim, a
 * reclaim, and an empty completion set both to `NULL` again.
 *
 * The statements add two nullable columns and one check to a small table, under an `ACCESS EXCLUSIVE` lock for the time
 * of each statement: a row of the table is one source, and the check is validated over those rows only. Each statement
 * can run again on a database that has its result, because a test runs each migration again.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheEndOfAnAttemptOfASourceProfile: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_source_profiles ADD COLUMN IF NOT EXISTS ended_by TEXT`.execute(db);
        await sql`ALTER TABLE cortex_source_profiles ADD COLUMN IF NOT EXISTS end_requested BOOLEAN`.execute(db);
        await sql`DO $$
            BEGIN
                IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'cortex_source_profiles'::regclass AND conname = 'cortex_source_profiles_end_check') THEN
                    ALTER TABLE cortex_source_profiles ADD CONSTRAINT cortex_source_profiles_end_check
                        CHECK ((ended_by IS NULL) = (end_requested IS NULL) AND (status <> 'running' OR ended_by IS NULL));
                END IF;
            END
            $$`.execute(db);
    },
};
