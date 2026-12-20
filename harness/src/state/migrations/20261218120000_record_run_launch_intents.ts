/**
 * Record each post-authorization run launch intent until the DBOS workflow starts.
 * A crash between authorization and `DBOS.startWorkflow` leaves the intent row so
 * boot recovery can resume the run under its original `run_id`.
 *
 * An intent belongs to the executor that wrote it (`owner_executor_id`), the same rule that DBOS
 * obeys for its own workflows. Only the boot of that executor resumes, fails, or deletes it, thus
 * an empty owner would make a row that no boot resolves and that shields its run from orphan
 * repair. Each boot query of an owner reads its own rows in `(created_at, run_id)` order, and
 * `idx_cortex_run_launch_intents_owner_created_at` serves that order.
 *
 * Lock level and duration: `CREATE TABLE` with `REFERENCES cortex_runs(run_id) ON DELETE CASCADE`
 * acquires `SHARE ROW EXCLUSIVE` on `cortex_runs` to attach the foreign-key cascade triggers,
 * blocking concurrent DML (`INSERT`/`UPDATE`/`DELETE`) on `cortex_runs` while reads continue.
 * `initCortexState` bounds lock acquisition to `5000 ms` via `lock_timeout`. Because the new
 * child table is empty, Postgres performs no foreign-key validation scan, so the lock hold and
 * the empty index build complete in sub-millisecond time once acquired.
 * `created_at` uses `TIMESTAMPTZ(3)` so stored timestamps match JavaScript `Date` millisecond
 * precision and keyset pagination on `(created_at, run_id)` never re-claims a row after
 * sub-millisecond truncation in the `pg` driver.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const recordRunLaunchIntents: Migration = {
    async up(db) {
        await sql`CREATE TABLE IF NOT EXISTS cortex_run_launch_intents (
            run_id TEXT PRIMARY KEY
                CHECK (length(run_id) > 0)
                REFERENCES cortex_runs(run_id) ON DELETE CASCADE,
            input_json JSONB NOT NULL
                CHECK (jsonb_typeof(input_json) = 'object'),
            approval_json JSONB
                CHECK (approval_json IS NULL OR jsonb_typeof(approval_json) = 'object'),
            owner_executor_id TEXT NOT NULL
                CHECK (length(owner_executor_id) > 0),
            attempts INTEGER NOT NULL DEFAULT 0
                CHECK (attempts >= 0),
            created_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
        )`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_run_launch_intents_owner_created_at
            ON cortex_run_launch_intents (owner_executor_id, created_at, run_id)`.execute(db);
    },
};
