/**
 * A row of `cortex_file_regions` is one region that a project has on a file. The host gives the key of the file, and the
 * row holds no path. The row has no foreign key, because the removal of an index root keeps the regions, and a region
 * does not come again.
 *
 * The first index leads with the key. Thus it serves the read of the keys of one file in a project, and the change of a
 * key over all projects. The index on the project serves the delete of a project.
 *
 * `cortex_items.file_id` holds the key of the file of an item, now also for an item of a listing or of a run. The index
 * on it finds the items of a key. The index on the targets of the links that name a file finds the findings of a moved
 * file, over all analyses. `cortex_file_notes_item_fkey` becomes deferrable, because a look moves an item and its
 * note to a new path in one transaction. It stays `INITIALLY IMMEDIATE`, thus each other writer is checked at once.
 *
 * The new kind check permits each row that the old check permits, and no earlier writer gives a `file_id` that the
 * length check refuses, thus both are added `NOT VALID` and no statement reads the table for them.
 *
 * The indexes of the two tables that exist are made first. Each one reads its whole table under `SHARE`, which stops
 * the writes and lets the reads continue, and its duration grows with the count of the rows. The index on the links
 * takes about 1.3 s for 1,000,000 links of the two relations. The `ALTER TABLE` statements then take `ACCESS EXCLUSIVE`
 * on `cortex_items` and on `cortex_file_notes` until the commit of the migrator. They change only the catalog. The
 * migrator runs in one transaction, thus `CONCURRENTLY` is not possible. The earlier release runs beside each change.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheRegionsOfAFile: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_file_regions (
            id UUID PRIMARY KEY,
            project_id TEXT NOT NULL CONSTRAINT cortex_file_regions_project_id_check CHECK (project_id <> ''),
            file_key TEXT NOT NULL CONSTRAINT cortex_file_regions_file_key_check CHECK (char_length(file_key) BETWEEN 1 AND 200),
            version_tag TEXT,
            name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
            place JSONB NOT NULL CHECK (jsonb_typeof(place) = 'object'),
            author TEXT,
            by_agent BOOLEAN NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS cortex_file_regions_file_idx
            ON cortex_file_regions (file_key, project_id, created_at, id)`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS cortex_file_regions_project_idx ON cortex_file_regions (project_id)`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_items_file ON cortex_items (file_id) WHERE file_id IS NOT NULL`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_memory_links_file_target
            ON cortex_memory_links (target) WHERE relation IN ('file', 'deliverable')`.execute(db);
        await sql`ALTER TABLE cortex_items
            DROP CONSTRAINT IF EXISTS cortex_items_file_id_check,
            ADD CONSTRAINT cortex_items_file_id_check CHECK (char_length(file_id) BETWEEN 1 AND 200) NOT VALID,
            DROP CONSTRAINT IF EXISTS cortex_items_kind_check,
            ADD CONSTRAINT cortex_items_kind_check CHECK (CASE origin
                WHEN 'listed' THEN size_bytes IS NOT NULL AND version IS NOT NULL AND modified_at IS NOT NULL
                    AND num_nonnulls(hash, run_id, step_id, step_title, thread_id, role, artifact_type, template, artifact_id) = 0
                WHEN 'step' THEN owner_kind = 'analysis' AND shape IN ('file', 'zarr', '10x', 'dicom') AND size_bytes IS NOT NULL
                    AND num_nulls(hash, run_id, step_id, step_title, role, artifact_type) = 0 AND role IN ('output', 'summary')
                    AND (shape = 'file' OR (role = 'output' AND num_nonnulls(template, artifact_id, file_id) = 0))
                    AND num_nonnulls(version, modified_at, thread_id) = 0
                -- The synthesis of the earlier release has no size, because no table held it.
                WHEN 'run' THEN owner_kind = 'analysis' AND shape = 'file' AND run_id IS NOT NULL AND role IS NOT DISTINCT FROM 'synthesis'
                    AND num_nonnulls(version, modified_at, hash, step_id, step_title, thread_id, artifact_type, template, artifact_id) = 0
                WHEN 'thread' THEN owner_kind = 'analysis' AND shape = 'file' AND size_bytes IS NOT NULL
                    AND hash IS NOT NULL AND thread_id IS NOT NULL
                    AND num_nonnulls(version, modified_at, run_id, step_id, step_title, role, artifact_type, template) = 0
                WHEN 'analysis' THEN owner_kind = 'analysis' AND shape = 'file' AND size_bytes IS NOT NULL AND hash IS NOT NULL
                    AND num_nonnulls(version, modified_at, run_id, step_id, step_title, thread_id, role, artifact_type, template) = 0
                ELSE false
            END) NOT VALID`.execute(db);
        await sql`ALTER TABLE cortex_file_notes ALTER CONSTRAINT cortex_file_notes_item_fkey DEFERRABLE INITIALLY IMMEDIATE`.execute(db);
    },
};
