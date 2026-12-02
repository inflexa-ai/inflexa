/**
 * Add the event of a watch of a step: the start or the end of the step. A thread can watch both events of one step,
 * thus the event is part of the key. Each row of the earlier table watched the end.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const watchTheStartOfAStep: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_step_watches ADD COLUMN IF NOT EXISTS event TEXT NOT NULL DEFAULT 'ended' CHECK (event IN ('started', 'ended'))`.execute(
            db,
        );
        await sql`ALTER TABLE cortex_step_watches DROP CONSTRAINT IF EXISTS cortex_step_watches_pkey`.execute(db);
        await sql`ALTER TABLE cortex_step_watches ADD PRIMARY KEY (run_id, step_id, event, thread_id)`.execute(db);
    },
};
