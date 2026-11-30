/**
 * Keep the mandate of a thread that a managed host gives, with its expiry, its organization, and its subject. The OSS
 * host leaves each column null. oss-core-managed-ok: thread-mandate ledger (nullable; OSS leaves null)
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheMandateOfAThread: Migration = {
    async up(db) {
        // oss-core-managed-ok: thread-mandate ledger (nullable; OSS leaves null)
        await sql`ALTER TABLE cortex_analysis_threads
            ADD COLUMN IF NOT EXISTS thread_mandate_id TEXT,
            ADD COLUMN IF NOT EXISTS thread_mandate_expires_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS thread_mandate_org_id TEXT,
            ADD COLUMN IF NOT EXISTS thread_mandate_subject TEXT`.execute(db);
    },
};
