/**
 * Keep the keys that left an index root in `cortex_unlisted_keys`, until a look of that index root drops them or the host
 * calls them gone, and drop the marks of the cleanup, `cortex_gone_files`.
 *
 * - Each key that no index root lists gets a row for each index root that names it: the writer of its words, the
 *   placement of its download row, and each left file of it. An index root with no profile row gets none.
 * - Words with no index root get no row, because no look can ask about them.
 *
 * A second run finds no `cortex_gone_files`, and it changes nothing.
 *
 * The migrator holds these locks until its commit:
 *
 * - `SHARE ROW EXCLUSIVE` on `cortex_index_root_profiles`, for the foreign key. Reads and row locks go on. Each insert,
 *   update, and delete of a profile row waits.
 * - `ACCESS EXCLUSIVE` on `cortex_gone_files`.
 * - `ACCESS SHARE` on the listed files, the words, the download rows, and the left files, thus their reads and writes go on.
 *
 * The duration grows with the count of the words, the download rows, the left files, and the listed files: about 0.45 s
 * for 200,000 listed files, 100,000 notes with vectors of 1536 numbers, 20,000 download rows, and 40,000 left files, of
 * which 50,000 keys get a row.
 *
 * A replica of the earlier release that still runs fails each statement that names `cortex_gone_files`: each write of the
 * listed files of a look, each write of their keys, each record of stored files, and the cleanup. Its reads go on. A key
 * that leaves through its delete of listed files gets no row here, thus no look asks about it. Thus the host stops each
 * replica of the earlier release before a replica of this release starts, and there is no way back.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const askAboutTheFilesThatLeft: Migration = {
    async up(db) {
        const { rows } = await sql<{ marks: boolean }>`SELECT to_regclass(format('%I.cortex_gone_files', current_schema())) IS NOT NULL AS marks`.execute(db);
        if (rows[0]?.marks !== true) return;

        await sql`CREATE TABLE cortex_unlisted_keys (
            index_root_id TEXT NOT NULL CHECK (index_root_id ~ '^[A-Za-z0-9_.-]+$' AND index_root_id NOT IN ('.', '..') AND index_root_id <> 'project'),
            file_key TEXT NOT NULL CONSTRAINT cortex_unlisted_keys_file_key_check CHECK (char_length(file_key) BETWEEN 1 AND 200),
            CONSTRAINT cortex_unlisted_keys_pkey PRIMARY KEY (index_root_id, file_key),
            CONSTRAINT cortex_unlisted_keys_index_root_fkey FOREIGN KEY (index_root_id)
                REFERENCES cortex_index_root_profiles (index_root_id) ON DELETE CASCADE
        )`.execute(db);
        // `UNION` keeps one row for a key that more than one of the sources names for one index root.
        await sql`INSERT INTO cortex_unlisted_keys (index_root_id, file_key)
            SELECT k.index_root_id, k.file_key
            FROM (SELECT index_root_id, file_key FROM cortex_file_notes WHERE index_root_id IS NOT NULL AND file_key IS NOT NULL
                  UNION SELECT index_root_id, file_key FROM cortex_downloads
                  UNION SELECT index_root_id, file_key FROM cortex_left_files) AS k
            WHERE EXISTS (SELECT FROM cortex_index_root_profiles p WHERE p.index_root_id = k.index_root_id)
              AND NOT EXISTS (SELECT FROM cortex_listed_files l WHERE l.file_key = k.file_key)`.execute(db);
        await sql`DROP TABLE cortex_gone_files`.execute(db);
    },
};
