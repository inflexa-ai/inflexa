/**
 * Record the time of the last record of a report version, and give each artifact row its owner.
 *
 * A version that a record replaces keeps its `created_at`, thus `recorded_at` is the time of the page that the
 * version holds. A version that no record wrote after this migration holds `NULL`, and a reader uses its `created_at`.
 * A backfill of `created_at` would hold the lock of the versions for longer than the whole change of the artifacts.
 *
 * The owner of a row is a run, a thread, or the analysis, the same as `owner_kind` of the artifacts of Nexus.
 * `owner_id` holds only the id that no other column holds: the thread of a thread owner. The run of a run owner is
 * `source_run`, and the analysis of an analysis owner is `analysis_id`. Thus the migration copies no id, and it
 * changes only the rows that no run wrote: the `input` rows, which get the analysis as their owner.
 *
 * A replica of an older release writes each row with no owner column, thus the default gives its insert the run owner.
 * Its `input` row thus gets the run owner and no run. As a result, this migration adds no check that a run owner has a
 * run: Postgres checks the proposed row of an upsert before the conflict, thus that check refuses each `input` write of
 * an old replica during a rolling deploy. A later migration, after each replica runs this release, gives the analysis
 * to each such row and adds that check.
 *
 * Each `ALTER TABLE` takes `ACCESS EXCLUSIVE` on its table until the commit. The artifacts come first: a reader of the
 * artifacts can be long, and the wait for it holds no lock of the versions. On `cortex_artifacts`, the default is a
 * change of the catalog, and the update finds the `input` rows through the index that holds `source_run`. Each check is
 * `NOT VALID`, because a validation reads each row under the lock. Each stored row satisfies each check: its owner is
 * the default or the value of the update, neither is a thread, and each writer of an `input` row wrote no run and no
 * step. Each write after the migration is checked.
 *
 * The versions come last, thus their lock is held only until the commit. A reader of the versions reads one row, but
 * the wait for it holds the lock of the artifacts, thus that wait stops at {@link VERSIONS_LOCK_TIMEOUT_MS}. A timeout
 * fails the whole migrator transaction, and the host runs it again at its next start. The purge of an analysis takes the
 * two tables in the same order.
 *
 * That bound stays above `deadlock_timeout` (1 s by default). A waiter runs the deadlock check after
 * `deadlock_timeout`, and the check cancels an autovacuum that blocks the waiter. With a bound that is not above it, the
 * lock timeout can fire first, and an autovacuum of the versions fails the migration.
 *
 * Each statement can run again on a database that has its result, because a test runs each migration again.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const VERSIONS_LOCK_TIMEOUT_MS = 2_000;

export const giveEachArtifactAnOwnerAndRecordTheTimeOfAVersion: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_artifacts ADD COLUMN IF NOT EXISTS owner_kind TEXT NOT NULL DEFAULT 'run'`.execute(db);
        await sql`ALTER TABLE cortex_artifacts ADD COLUMN IF NOT EXISTS owner_id TEXT`.execute(db);
        await sql`DO $$
            BEGIN
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_artifacts'::regclass AND conname = 'cortex_artifacts_owner_kind_check') THEN
                    ALTER TABLE cortex_artifacts ADD CONSTRAINT cortex_artifacts_owner_kind_check
                        CHECK (owner_kind IN ('run', 'thread', 'analysis')) NOT VALID;
                END IF;
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_artifacts'::regclass AND conname = 'cortex_artifacts_owner_id_check') THEN
                    ALTER TABLE cortex_artifacts ADD CONSTRAINT cortex_artifacts_owner_id_check
                        CHECK ((owner_kind = 'thread') = (owner_id IS NOT NULL)) NOT VALID;
                END IF;
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_artifacts'::regclass AND conname = 'cortex_artifacts_role_check') THEN
                    ALTER TABLE cortex_artifacts ADD CONSTRAINT cortex_artifacts_role_check
                        CHECK (role <> 'input' OR (source_run IS NULL AND source_step IS NULL)) NOT VALID;
                END IF;
            END
            $$`.execute(db);
        await sql`UPDATE cortex_artifacts SET owner_kind = 'analysis' WHERE source_run IS NULL AND owner_kind = 'run'`.execute(db);
        await sql`SELECT set_config('lock_timeout', ${`${VERSIONS_LOCK_TIMEOUT_MS}ms`}, true)`.execute(db);
        await sql`ALTER TABLE cortex_report_versions ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ`.execute(db);
    },
};
