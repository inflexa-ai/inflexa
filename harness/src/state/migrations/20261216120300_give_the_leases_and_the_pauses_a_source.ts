/**
 * Let a sandbox lease and a paused workflow belong to a source: the profile of a source holds a lease, and it can
 * wait in a pause, and it belongs to no analysis. Each row names exactly one owner, an analysis or a source. A lease
 * of a source also records the host root of the profile tree of its source, because the lease module and the
 * reconciler remove the exec records of the lease from that root, and they have no session to resolve it.
 *
 * The embedder owns where the root of a source lives, thus the check of `root_path` names no part of the path above
 * `profile`. A source id obeys the rule of a safe id, and it is not the id `project`.
 *
 * Each `ALTER TABLE` takes `ACCESS EXCLUSIVE` on its table until the commit of the migrator transaction, and each is a
 * change of the catalog that reads no row: a nullable column with no default, the drop of `NOT NULL`, and a check that
 * is `NOT VALID`. Each stored row names an analysis, thus it satisfies each check, and a release from before this
 * migration writes only such rows. Each `CREATE INDEX` reads the whole table under the lock that the table already
 * holds, and it finds no row with a source.
 *
 * Each statement can run again on a database that has its result, because a test runs each migration again.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

const SAFE_SOURCE_ID = "source_id ~ '^[A-Za-z0-9_.-]+$' AND source_id NOT IN ('.', '..', 'project')";

export const giveTheLeasesAndThePausesASource: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_sandbox_leases ADD COLUMN IF NOT EXISTS source_id TEXT`.execute(db);
        await sql`ALTER TABLE cortex_sandbox_leases ADD COLUMN IF NOT EXISTS root_path TEXT`.execute(db);
        await sql`ALTER TABLE cortex_sandbox_leases ALTER COLUMN analysis_id DROP NOT NULL`.execute(db);
        await sql`ALTER TABLE cortex_paused_work ADD COLUMN IF NOT EXISTS source_id TEXT`.execute(db);
        await sql`ALTER TABLE cortex_paused_work ALTER COLUMN analysis_id DROP NOT NULL`.execute(db);
        await sql
            .raw(
                `DO $$
                BEGIN
                    IF NOT EXISTS (SELECT FROM pg_constraint
                                    WHERE conrelid = 'cortex_sandbox_leases'::regclass AND conname = 'cortex_sandbox_leases_owner_check') THEN
                        ALTER TABLE cortex_sandbox_leases ADD CONSTRAINT cortex_sandbox_leases_owner_check
                            CHECK (num_nonnulls(analysis_id, source_id) = 1) NOT VALID;
                    END IF;
                    IF NOT EXISTS (SELECT FROM pg_constraint
                                    WHERE conrelid = 'cortex_sandbox_leases'::regclass AND conname = 'cortex_sandbox_leases_source_id_check') THEN
                        ALTER TABLE cortex_sandbox_leases ADD CONSTRAINT cortex_sandbox_leases_source_id_check
                            CHECK (${SAFE_SOURCE_ID}) NOT VALID;
                    END IF;
                    IF NOT EXISTS (SELECT FROM pg_constraint
                                    WHERE conrelid = 'cortex_sandbox_leases'::regclass AND conname = 'cortex_sandbox_leases_root_path_check') THEN
                        ALTER TABLE cortex_sandbox_leases ADD CONSTRAINT cortex_sandbox_leases_root_path_check
                            CHECK ((source_id IS NULL AND root_path IS NULL)
                                OR (source_id IS NOT NULL AND root_path IS NOT NULL AND right(root_path, 8) = '/profile')) NOT VALID;
                    END IF;
                    IF NOT EXISTS (SELECT FROM pg_constraint
                                    WHERE conrelid = 'cortex_paused_work'::regclass AND conname = 'cortex_paused_work_owner_check') THEN
                        ALTER TABLE cortex_paused_work ADD CONSTRAINT cortex_paused_work_owner_check
                            CHECK (num_nonnulls(analysis_id, source_id) = 1) NOT VALID;
                    END IF;
                    IF NOT EXISTS (SELECT FROM pg_constraint
                                    WHERE conrelid = 'cortex_paused_work'::regclass AND conname = 'cortex_paused_work_source_id_check') THEN
                        ALTER TABLE cortex_paused_work ADD CONSTRAINT cortex_paused_work_source_id_check
                            CHECK (${SAFE_SOURCE_ID}) NOT VALID;
                    END IF;
                END
                $$`,
            )
            .execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_sandbox_leases_source ON cortex_sandbox_leases(source_id) WHERE source_id IS NOT NULL`.execute(db);
        await sql`CREATE INDEX IF NOT EXISTS idx_cortex_paused_work_source ON cortex_paused_work(source_id) WHERE source_id IS NOT NULL`.execute(db);
    },
};
