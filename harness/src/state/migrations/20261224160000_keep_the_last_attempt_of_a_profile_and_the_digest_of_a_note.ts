/**
 * The row of an index root holds its last attempt over a listing of the files: `attempt_digest`, the digest of that
 * listing, `attempt_failures`, the failures in a row over these files (0 for a success), `attempt_at`, the time of that
 * listing, and `attempt_error`, the reason of its failure, if it gave one. A row with no attempt holds `NULL` in each,
 * thus the next attempt of each row of now runs, and there is no backfill.
 *
 * Each row obeys the check already, thus it is added `NOT VALID` and no statement reads the table: the database checks
 * each later write. The earlier release writes none of these columns, thus it runs beside this check.
 *
 * A note holds `text_digest`, the digest of the text that it was embedded with. A note with `NULL` is embedded one more
 * time, thus there is no backfill. The earlier release does not write the column, thus its write over a note keeps the
 * digest of the text before.
 *
 * Each `ALTER TABLE` takes `ACCESS EXCLUSIVE` on its table, `cortex_index_root_profiles` and then `cortex_file_notes`,
 * until the commit of the migrator. Each changes only the catalog, thus its duration does not grow with the count of the
 * rows. A write of a page of notes of an index root locks the two tables in that order too.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheLastAttemptOfAProfileAndTheDigestOfANote: Migration = {
    async up(db) {
        // A check passes on `NULL`, thus the error arm reads an absent count as 0.
        await sql`ALTER TABLE cortex_index_root_profiles
            ADD COLUMN IF NOT EXISTS attempt_digest TEXT,
            ADD COLUMN IF NOT EXISTS attempt_failures INTEGER,
            ADD COLUMN IF NOT EXISTS attempt_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS attempt_error TEXT,
            DROP CONSTRAINT IF EXISTS cortex_index_root_profiles_attempt_check,
            ADD CONSTRAINT cortex_index_root_profiles_attempt_check CHECK (
                num_nulls(attempt_digest, attempt_failures, attempt_at) IN (0, 3)
                AND attempt_failures >= 0
                AND (attempt_error IS NULL OR COALESCE(attempt_failures, 0) > 0)
            ) NOT VALID`.execute(db);
        await sql`ALTER TABLE cortex_file_notes ADD COLUMN IF NOT EXISTS text_digest TEXT`.execute(db);
    },
};
