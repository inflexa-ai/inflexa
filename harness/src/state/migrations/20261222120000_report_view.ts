import { sql } from "kysely";
import type { Migration } from "kysely/migration";

// Each statement changes the catalog only: a new column is NULL on each stored row, and a `NOT VALID` check reads no row.
// A view is `json`, because `jsonb` refuses `\u0000` in a cell and rewrites the whole value at each write. Nothing
// queries inside a view. lz4 writes a 32 MiB view in a third of the time of pglz.
export const reportView: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_report_versions
            ADD COLUMN IF NOT EXISTS view json COMPRESSION lz4`.execute(db);
        await sql`ALTER TABLE cortex_report_session_state
            DROP COLUMN IF EXISTS seen_document_hash,
            ADD COLUMN IF NOT EXISTS seen_charts jsonb,
            ADD COLUMN IF NOT EXISTS rendered_view json COMPRESSION lz4`.execute(db);
        await sql`DO $$
            BEGIN
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_report_versions'::regclass AND conname = 'cortex_report_versions_view_check') THEN
                    ALTER TABLE cortex_report_versions ADD CONSTRAINT cortex_report_versions_view_check
                        CHECK (json_typeof(view) = 'object') NOT VALID;
                END IF;
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_report_session_state'::regclass AND conname = 'cortex_report_session_state_rendered_view_check') THEN
                    ALTER TABLE cortex_report_session_state ADD CONSTRAINT cortex_report_session_state_rendered_view_check
                        CHECK (json_typeof(rendered_view) = 'object') NOT VALID;
                END IF;
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_report_session_state'::regclass AND conname = 'cortex_report_session_state_rendered_view_hash_check') THEN
                    ALTER TABLE cortex_report_session_state ADD CONSTRAINT cortex_report_session_state_rendered_view_hash_check
                        CHECK (rendered_view IS NULL OR rendered_document_hash IS NOT NULL) NOT VALID;
                END IF;
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_report_session_state'::regclass AND conname = 'cortex_report_session_state_seen_charts_check') THEN
                    ALTER TABLE cortex_report_session_state ADD CONSTRAINT cortex_report_session_state_seen_charts_check
                        CHECK (jsonb_typeof(seen_charts) = 'object') NOT VALID;
                END IF;
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_report_session_state'::regclass AND conname = 'cortex_report_session_state_seen_charts_strings_check') THEN
                    ALTER TABLE cortex_report_session_state ADD CONSTRAINT cortex_report_session_state_seen_charts_strings_check
                        CHECK (NOT (seen_charts @? 'strict $.* ? (@.type() != "string")')) NOT VALID;
                END IF;
            END $$`.execute(db);
    },
};
