/**
 * A row of `cortex_workbench_states` holds the workbench of one person in one analysis. It has no foreign key to
 * `cortex_analysis_state`, because an analysis with no plan has no row there.
 *
 * The state is `json` and not `jsonb`, because `jsonb` refuses U+0000 and a lone surrogate, which a JSON string can
 * hold.
 *
 * The migration makes a new table and reads no other table, thus it blocks no statement of the earlier release, and its
 * duration does not grow with the size of the database.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepTheWorkbenchStates: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_workbench_states (
            analysis_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision >= 1),
            format INTEGER NOT NULL,
            state JSON NOT NULL CHECK (json_typeof(state) = 'object'),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (analysis_id, user_id)
        )`.execute(db);
    },
};
