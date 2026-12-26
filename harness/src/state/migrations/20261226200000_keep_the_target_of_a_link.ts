/**
 * The item of a result that is a link holds `link_target`, the path of its target below the analysis. Only an item of a
 * step with the shape `file` has one, and the target obeys the rule of the path of an item. Each earlier item has none,
 * thus there is no backfill.
 *
 * Each row obeys the check already, thus it is added `NOT VALID` and no statement reads the table: the database checks
 * each later write. The earlier release does not write the column, thus it runs beside this check. Its registration of a
 * step keeps the target that a row already holds, thus the check refuses it only when it makes a link into a dataset.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_items` until the commit of the migrator, thus a read and a write
 * of an item wait for that long. It changes only the catalog, thus its duration does not grow with the count of the rows.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

// The rule of the path of an item, as `cortex_items_path_check` has it.
const REFUSED_CHARACTERS = String.raw`[\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff\\]`;
const BAD_SEGMENT = String.raw`(^|/)(\.{1,2})?(/|$)`;
const TARGET_PATH = `octet_length(link_target) <= 1024 AND link_target !~ '${BAD_SEGMENT}' AND link_target !~ '${REFUSED_CHARACTERS}'`;

export const keepTheTargetOfALink: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_items
            ADD COLUMN IF NOT EXISTS link_target TEXT,
            DROP CONSTRAINT IF EXISTS cortex_items_link_target_check,
            ADD CONSTRAINT cortex_items_link_target_check
                CHECK (link_target IS NULL OR (origin = 'step' AND shape = 'file' AND ${sql.raw(TARGET_PATH)})) NOT VALID`.execute(db);
    },
};
