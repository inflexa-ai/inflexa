import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const reserveRetryAttempts: Migration = {
    async up(db) {
        // No foreign key on source_run_id: the binding must survive a change of the run lineage.
        await sql`CREATE TABLE IF NOT EXISTS cortex_retry_attempts (
            attempt_id UUID PRIMARY KEY,
            run_id TEXT NOT NULL UNIQUE REFERENCES cortex_runs(run_id) ON DELETE CASCADE,
            source_run_id TEXT NOT NULL,
            dispatch_token UUID NOT NULL,
            org_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            requested_thread_id TEXT,
            started BOOLEAN NOT NULL DEFAULT false
        )`.execute(db);
    },
};
