/**
 * An item of a DICOM series holds `any_slice_name`: `false` when its slices are only `.dcm` files, and `true` when
 * `.ima` files and names with no extension are slices too. Each stored series has only `.dcm` slices, thus the default is
 * right for each row, and there is no backfill.
 *
 * Each row obeys the check already, thus it is added `NOT VALID` and no statement reads the table: the database checks
 * each later write. The earlier release does not write the column, thus it must not write an item after this migration.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_items` until the commit of the migrator, thus a read and a write
 * of an item wait for that long. The default is a constant, thus it changes only the catalog, and its duration does not
 * grow with the count of the rows.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheNamesOfTheSlices: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_items
            ADD COLUMN IF NOT EXISTS any_slice_name BOOLEAN NOT NULL DEFAULT false,
            DROP CONSTRAINT IF EXISTS cortex_items_any_slice_name_check,
            ADD CONSTRAINT cortex_items_any_slice_name_check CHECK (shape = 'dicom' OR NOT any_slice_name) NOT VALID`.execute(db);
    },
};
