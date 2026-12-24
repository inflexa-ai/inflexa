/**
 * Mark the plan of an ad hoc call, and refuse a marked plan with no chat. No stored row gets the mark, thus there is no
 * backfill: each stored plan with a chat came from a planner.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_plans` until the commit of the migrator, thus a read and a write
 * of the plans wait for that long. The column has a constant default and rewrites no row, but the check reads each row
 * one time, thus the duration grows with the count of the rows: about 70 ms for 100 000 plans (156 MB, warm cache),
 * against less than 1 ms with no check. `NOT VALID` with a later `VALIDATE` in the same transaction keeps the same lock.
 * The earlier release does not name the column, thus each of its rows passes the check, and it runs beside it.
 *
 * The check is a part of the `ADD COLUMN`, thus a second run skips it together with the column.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const markAnAdHocPlan: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_plans ADD COLUMN IF NOT EXISTS ad_hoc BOOLEAN NOT NULL DEFAULT false
            CONSTRAINT cortex_plans_ad_hoc_has_a_chat CHECK (NOT ad_hoc OR thread_id IS NOT NULL)`.execute(db);
    },
};
