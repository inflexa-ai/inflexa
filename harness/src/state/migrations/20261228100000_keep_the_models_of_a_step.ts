import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheModelsOfAStep: Migration = {
    async up(db) {
        // Existing rows have SQL NULL in the new column, so the check can skip the table scan.
        await sql`ALTER TABLE cortex_step_executions
            ADD COLUMN IF NOT EXISTS models JSONB,
            DROP CONSTRAINT IF EXISTS cortex_step_executions_models_check,
            ADD CONSTRAINT cortex_step_executions_models_check CHECK (jsonb_typeof(models) = 'array') NOT VALID`.execute(db);
    },
};
