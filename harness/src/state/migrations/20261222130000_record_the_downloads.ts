/**
 * Record the source of each downloaded file: the download ledger. A row hangs off the record of its staged file, thus
 * it goes with that record. `analysis_id` has no foreign key, because the row stays when the analysis goes. `path` has
 * the collation of the parent key, thus the key of the ledger joins the key of the records.
 *
 * The index holds `md5(request_key)`, not the key: a request key has no length limit, and a btree refuses an entry
 * past about 2,700 bytes. A lookup compares the digest for the index and then the key itself.
 *
 * The foreign key takes SHARE ROW EXCLUSIVE on `cortex_index_root_files` until the commit of the migrator, thus a
 * stage waits for that long and a read does not. The new table is empty, thus the key checks no row.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const recordTheDownloads: Migration = {
    async up(db) {
        await sql
            .raw(
                `CREATE TABLE IF NOT EXISTS cortex_downloads (
                    index_root_id TEXT NOT NULL,
                    path TEXT COLLATE "C" NOT NULL,
                    sha256 TEXT NOT NULL CONSTRAINT cortex_downloads_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
                    request_key TEXT NOT NULL CONSTRAINT cortex_downloads_request_key_check CHECK (request_key <> ''),
                    request_path TEXT NOT NULL,
                    request_files INTEGER NOT NULL CONSTRAINT cortex_downloads_request_files_check CHECK (request_files > 0),
                    source JSONB NOT NULL CONSTRAINT cortex_downloads_source_check CHECK (jsonb_typeof(source) = 'object'),
                    analysis_id TEXT NOT NULL,
                    downloaded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                    CONSTRAINT cortex_downloads_pkey PRIMARY KEY (index_root_id, path),
                    CONSTRAINT cortex_downloads_file_fkey FOREIGN KEY (index_root_id, path)
                        REFERENCES cortex_index_root_files (index_root_id, path) ON DELETE CASCADE
                )`,
            )
            .execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_downloads_request ON cortex_downloads (md5(request_key), index_root_id)`.execute(db);
    },
};
