import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const recordReusedStepRuns: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_step_executions
            ADD COLUMN IF NOT EXISTS reused_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_step_executions_reused_from
            ON cortex_step_executions (reused_from_run_id) WHERE reused_from_run_id IS NOT NULL`.execute(db);
    },
};
