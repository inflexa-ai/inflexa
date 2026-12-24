/**
 * A row of the download ledger holds `reason`, the sentence that says why the project needs the file. A row with no
 * reason holds `NULL`, thus there is no backfill.
 *
 * Each row obeys the check already, thus it is added `NOT VALID` and no statement reads the table: the database checks
 * each later write.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_downloads` until the commit of the migrator, thus a read and a
 * write of the ledger wait for that long. It changes only the catalog, thus its duration does not grow with the count of
 * the rows. The host that runs the earlier release stops first: its write over the file of a different request would keep
 * the reason of that request.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheReasonOfADownload: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_downloads
            ADD COLUMN IF NOT EXISTS reason TEXT,
            DROP CONSTRAINT IF EXISTS cortex_downloads_reason_check,
            ADD CONSTRAINT cortex_downloads_reason_check CHECK (reason <> '') NOT VALID`.execute(db);
    },
};
