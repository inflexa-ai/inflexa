/**
 * A released migration is immutable and runs on the names that it made. On the final schema, a replay of the source
 * migrations adds `source_id` again beside `index_root_id`, or makes an index whose name the rename took, and a replay
 * of an earlier migration reads columns of the leases that a later one dropped. Thus each helper reverses those later
 * migrations before the replay, and the replay runs them again.
 *
 * A reverse takes a lock only on a table that it changes. On a schema that it already reversed, a repeat takes no lock
 * on a state table, thus a test can hold such a lock, or try the replay again after a lock timeout.
 */

import { Kysely, PostgresDialect } from "kysely";
import { Migrator } from "kysely/migration";
import type { Pool } from "pg";

import { forgetMigrations } from "../../__tests__/setup/postgres.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { cortexMigrations } from "../migrations/index.js";
import { renameSourcesToIndexRoots } from "../migrations/20261217130000_rename_sources_to_index_roots.js";

const RENAME_OF_THE_SOURCES = "20261217130000_rename_sources_to_index_roots";
const LEASE_OBJECT = "20261222150000_guard_the_leases_with_an_object";

/** Apply the migrations up to `name` and no later one. The schema then has the shape of the release that ends at `name`. */
export async function migrateTo(pool: Pool, name: string): Promise<void> {
    const { rows } = await pool.query<{ schema: string }>("SELECT current_schema() AS schema");
    const [current] = rows;
    if (current === undefined) throw new Error("the database names no current schema");
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        const migrator = new Migrator({
            db,
            provider: { getMigrations: () => Promise.resolve(cortexMigrations(createNoopLogger())) },
            migrationTableName: "cortex_migration",
            migrationLockTableName: "cortex_migration_lock",
            migrationTableSchema: current.schema,
        });
        const { error } = await migrator.migrateTo(name);
        if (error !== undefined) throw new Error("the migrations did not apply", { cause: error });
    } finally {
        await db.destroy();
    }
}

/** Give the lease table the shape that it had before `20261222150000_guard_the_leases_with_an_object`. */
export async function restoreTheLeaseColumns(pool: Pool): Promise<void> {
    await pool.query(`DO $$
        BEGIN
            IF EXISTS (SELECT FROM information_schema.columns
                       WHERE table_schema = current_schema() AND table_name = 'cortex_sandbox_leases' AND column_name = 'lease_id') THEN
                ALTER TABLE cortex_sandbox_leases RENAME COLUMN lease_id TO lease_workflow_id;
                ALTER TABLE cortex_sandbox_leases
                    DROP CONSTRAINT cortex_sandbox_leases_state_check,
                    DROP CONSTRAINT cortex_sandbox_leases_grant_check,
                    DROP CONSTRAINT cortex_sandbox_leases_machine_check,
                    DROP COLUMN sandbox_id,
                    ADD COLUMN generation INTEGER NOT NULL DEFAULT 1,
                    ADD COLUMN machine_generation INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN release_reason TEXT,
                    ADD COLUMN granted_at TIMESTAMPTZ,
                    ADD COLUMN released_at TIMESTAMPTZ,
                    ADD COLUMN IF NOT EXISTS exec_salt TEXT NOT NULL DEFAULT gen_random_uuid()::text,
                    ALTER COLUMN last_used_at DROP NOT NULL,
                    ALTER COLUMN last_used_at DROP DEFAULT;
                CREATE INDEX idx_cortex_sandbox_leases_index_root ON cortex_sandbox_leases(index_root_id) WHERE index_root_id IS NOT NULL;
            END IF;
        END
        $$`);
}

export async function renameIndexRootsBack(pool: Pool): Promise<void> {
    // The schema of the sources is from before the lease object too.
    await restoreTheLeaseColumns(pool);
    if (renameSourcesToIndexRoots.down === undefined) throw new Error("the rename of the sources to index roots has no down");
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        await renameSourcesToIndexRoots.down(db);
    } finally {
        await db.destroy();
    }
}

export async function forgetMigrationsForReplay(pool: Pool): Promise<void> {
    await renameIndexRootsBack(pool);
    await forgetMigrations(pool);
}

/** Forget the record of the migration `name` and of each later one, thus the next `initCortexState` runs them again. */
export async function forgetMigrationsFrom(pool: Pool, name: string): Promise<void> {
    // A replay from a later migration does not run the rename again, thus its tables keep the names of the index roots.
    if (name <= RENAME_OF_THE_SOURCES) await renameIndexRootsBack(pool);
    else if (name <= LEASE_OBJECT) await restoreTheLeaseColumns(pool);
    // The migrator refuses a history in which a recorded migration sorts after an unrecorded one, thus each later record goes too.
    await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [name]);
}
