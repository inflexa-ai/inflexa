/**
 * Keep the time of the last listing of an index root, thus a search can say which index roots it did not read.
 *
 * The status of the row does not hold the fact. A profile saves its listing in its first step and can fail later, thus a
 * `failed` row can have each file in the search. A refresh of the facts saves a listing with no workflow, and it leaves a
 * failed row `failed`.
 *
 * No statement fills the value, because no row says when its items were listed. The `ALTER TABLE` takes `ACCESS
 * EXCLUSIVE` on `cortex_index_root_profiles` until the commit of the migrator. It changes only the catalog, thus its
 * duration does not grow with the count of the rows. The earlier release does not name the column, thus it runs beside it.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheTimeOfAListing: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_index_root_profiles ADD COLUMN IF NOT EXISTS listed_at TIMESTAMPTZ`.execute(db);
    },
};
