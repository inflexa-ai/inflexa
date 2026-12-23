/**
 * The note of an item has a title. `cortex_file_notes_target_check` permits `title` for the target `item` only. There it
 * can be `NULL`: a note with no title is valid.
 *
 * Each row that the table holds gets a `NULL` title, thus it obeys the new check already. The check is added
 * `NOT VALID`: the database checks each later write, and no statement reads the table.
 *
 * The `ALTER TABLE` takes `ACCESS EXCLUSIVE` on `cortex_file_notes` until the commit of the migrator. A column with no
 * default changes only the catalog, thus the duration does not grow with the count of the notes.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const giveANoteATitle: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_file_notes
            ADD COLUMN IF NOT EXISTS title TEXT,
            DROP CONSTRAINT IF EXISTS cortex_file_notes_target_check,
            ADD CONSTRAINT cortex_file_notes_target_check CHECK (CASE target
                WHEN 'item' THEN words IS NOT NULL AND kind IS NOT NULL
                    AND num_nonnulls(name, pattern, files, header_path, header_columns, seen_in, run_id, step_id, step_title) = 0
                WHEN 'text' THEN words IS NOT NULL
                    AND num_nonnulls(title, kind, watch_out, name, pattern, files, header_path, header_columns, seen_in, run_id, step_id, step_title) = 0
                WHEN 'group' THEN num_nulls(name, pattern, files) = 0 AND num_nonnulls(title, seen_in) = 0
                    AND (words IS NULL) = (kind IS NULL) AND (watch_out IS NULL OR words IS NOT NULL)
                    AND (header_path IS NULL) = (header_columns IS NULL)
                    AND num_nonnulls(run_id, step_id, step_title) IN (0, 3) AND (run_id IS NULL OR owner_kind = 'analysis')
                WHEN 'dimension' THEN num_nulls(name, seen_in) = 0
                    AND num_nonnulls(title, words, kind, watch_out, pattern, files, header_path, header_columns, run_id, step_id, step_title) = 0
                ELSE false
            END) NOT VALID`.execute(db);
    },
};
