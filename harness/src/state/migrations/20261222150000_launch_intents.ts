import { sql } from "kysely";
import type { Migration } from "kysely/migration";

// The foreign key takes `SHARE ROW EXCLUSIVE` on `cortex_runs` until the migrator commits: a read goes on, and a write
// waits. The new table is empty, thus the key scans nothing. A replay finds the table and takes no lock on `cortex_runs`.
// `input` is `json`, because `jsonb` refuses the `\u0000` escape, and nothing queries inside it.
// `executor_id` has no index: the table holds only the launches in flight, and one read for each boot scans it.
export const launchIntents: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_launch_intents (
            run_id TEXT PRIMARY KEY REFERENCES cortex_runs(run_id) ON DELETE CASCADE,
            dispatch_token UUID NOT NULL,
            executor_id TEXT NOT NULL,
            input JSON COMPRESSION lz4 NOT NULL CHECK (json_typeof(input) = 'object'),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`.execute(db);
    },
};
