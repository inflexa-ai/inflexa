/**
 * A step can have a folder dataset as one item. `cortex_items_kind_check` then permits the shape `zarr`, `10x`, or
 * `dicom` for the origin `step`, only with the role `output` and with no `template`, `artifact_id`, or `file_id`,
 * because each of these is a fact of one file. Each other origin keeps its rule.
 *
 * The new check still permits each row that the old check permits, thus it is added `NOT VALID` and no statement reads the
 * table: the database checks each later write, and each row that the table holds obeys the new rule already. The
 * earlier release writes the shape `file` for a step, thus it runs beside this check.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_items` until the commit of the migrator. It changes only the
 * catalog, thus its duration does not grow with the count of the items.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const permitADatasetOfAStep: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_items
            DROP CONSTRAINT IF EXISTS cortex_items_kind_check,
            ADD CONSTRAINT cortex_items_kind_check CHECK (CASE origin
                WHEN 'listed' THEN size_bytes IS NOT NULL AND version IS NOT NULL AND modified_at IS NOT NULL
                    AND num_nonnulls(hash, run_id, step_id, step_title, thread_id, role, artifact_type, template, artifact_id, file_id) = 0
                WHEN 'step' THEN owner_kind = 'analysis' AND shape IN ('file', 'zarr', '10x', 'dicom') AND size_bytes IS NOT NULL
                    AND num_nulls(hash, run_id, step_id, step_title, role, artifact_type) = 0 AND role IN ('output', 'summary')
                    AND (shape = 'file' OR (role = 'output' AND num_nonnulls(template, artifact_id, file_id) = 0))
                    AND num_nonnulls(version, modified_at, thread_id) = 0
                -- The synthesis of the earlier release has no size, because no table held it.
                WHEN 'run' THEN owner_kind = 'analysis' AND shape = 'file' AND run_id IS NOT NULL AND role IS NOT DISTINCT FROM 'synthesis'
                    AND num_nonnulls(version, modified_at, hash, step_id, step_title, thread_id, artifact_type, template, artifact_id, file_id) = 0
                WHEN 'thread' THEN owner_kind = 'analysis' AND shape = 'file' AND size_bytes IS NOT NULL
                    AND hash IS NOT NULL AND thread_id IS NOT NULL
                    AND num_nonnulls(version, modified_at, run_id, step_id, step_title, role, artifact_type, template) = 0
                WHEN 'analysis' THEN owner_kind = 'analysis' AND shape = 'file' AND size_bytes IS NOT NULL AND hash IS NOT NULL
                    AND num_nonnulls(version, modified_at, run_id, step_id, step_title, thread_id, role, artifact_type, template) = 0
                ELSE false
            END) NOT VALID`.execute(db);
    },
};
