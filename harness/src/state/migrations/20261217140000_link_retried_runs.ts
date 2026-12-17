import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const linkRetriedRuns: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_runs
            ADD COLUMN IF NOT EXISTS retried_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL`.execute(db);
        await sql`DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                     WHERE conname = 'cortex_runs_retried_from_not_self'
                       AND conrelid = 'cortex_runs'::regclass
                ) THEN
                    ALTER TABLE cortex_runs
                        ADD CONSTRAINT cortex_runs_retried_from_not_self
                        CHECK (retried_from_run_id IS NULL OR retried_from_run_id <> run_id);
                END IF;
            END $$`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_runs_retried_from
            ON cortex_runs (retried_from_run_id) WHERE retried_from_run_id IS NOT NULL`.execute(db);
    },
};
