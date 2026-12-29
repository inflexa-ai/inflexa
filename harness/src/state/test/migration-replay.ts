/**
 * A released migration is immutable and runs on the names that it made. On the final schema, a replay of the source
 * migrations adds `source_id` again beside `index_root_id`, or makes an index whose name the rename took, and a replay
 * of an earlier migration reads columns of the leases that a later one dropped. Thus each helper reverses those later
 * migrations before the replay, and the replay runs them again.
 *
 * The migration that keeps one item for each file drops tables that the released migrations read, thus each helper
 * first gives the schema those tables again, with no row. The split of the listing and the outputs drops the items too,
 * thus each helper first gives a stand-in for each table that the next step drops.
 *
 * A reverse takes a lock only on a table that it changes. On a schema that it already reversed, a repeat takes no lock
 * on a state table, thus a test can hold such a lock, or try the replay again after a lock timeout.
 */

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { Kysely, PostgresDialect, sql } from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import type { Pool } from "pg";

import { forgetMigrations } from "../../__tests__/setup/postgres.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { errorOf } from "../../lib/thrown.js";
import { textOf } from "../../lib/unknown-text.js";
import { recordTheTemplateOfAnArtifact } from "../migrations/20261116120000_record_the_template_of_an_artifact.js";
import { giveEachArtifactAnOwnerAndRecordTheTimeOfAVersion } from "../migrations/20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version.js";
import { recordTheStagedFilesOfTheSources } from "../migrations/20261216120200_record_the_staged_files_of_the_sources.js";
import { indexTheFilesOfTheProjects } from "../migrations/20261216120500_index_the_files_of_the_projects.js";
import { renameSourcesToIndexRoots } from "../migrations/20261217130000_rename_sources_to_index_roots.js";
import { recordTheDownloads } from "../migrations/20261222130000_record_the_downloads.js";
import { cortexMigrations } from "../migrations/index.js";

const RENAME_OF_THE_SOURCES = "20261217130000_rename_sources_to_index_roots";
export const LEASE_OBJECT = "20261222150000_guard_the_leases_with_an_object";
export const BEFORE_THE_LEASE_OBJECT = "20261222140000_clear_the_old_data_profiles";

/** Give the lease table the shape that it had before `20261222150000_guard_the_leases_with_an_object`. */
async function restoreTheLeaseColumns(db: Parameters<Migration["up"]>[0]): Promise<void> {
    await sql`DO $$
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
        $$`.execute(db);
}

/**
 * Give `cortex_analysis_state` and `cortex_index_root_profiles` the columns and the index that
 * `20261223140000_keep_one_data_profile` dropped, with no value: an earlier migration reads the columns, the earlier
 * schema has the index, and the next start drops them again. The check of the last attempt goes, because its name holds
 * the name of an index root, and a later migration makes it.
 */
async function restoreTheProfileColumns(db: Parameters<Migration["up"]>[0]): Promise<void> {
    await sql`DO $$
        BEGIN
            IF NOT EXISTS (SELECT FROM information_schema.columns
                           WHERE table_schema = current_schema() AND table_name = 'cortex_analysis_state' AND column_name = 'data_profile_status') THEN
                ALTER TABLE cortex_analysis_state
                    ADD COLUMN data_profile_status TEXT DEFAULT 'pending',
                    ADD COLUMN data_profile_error TEXT,
                    ADD COLUMN data_profile_started_at TEXT,
                    ADD COLUMN data_profile_completed_at TEXT,
                    ADD COLUMN data_profile_result JSONB,
                    ADD COLUMN data_profile_workflow_id TEXT,
                    ADD COLUMN data_profile_user_id TEXT,
                    ADD COLUMN seed_input_count INTEGER;
                ALTER TABLE cortex_index_root_profiles
                    DROP CONSTRAINT IF EXISTS cortex_index_root_profiles_attempt_check,
                    ADD COLUMN IF NOT EXISTS ended_by TEXT,
                    ADD COLUMN IF NOT EXISTS end_requested BOOLEAN,
                    ADD CONSTRAINT cortex_index_root_profiles_end_check
                        CHECK ((ended_by IS NULL) = (end_requested IS NULL) AND (status <> 'running' OR ended_by IS NULL));
                CREATE INDEX IF NOT EXISTS idx_cortex_index_root_profiles_running
                    ON cortex_index_root_profiles(index_root_id) WHERE status = 'running';
            END IF;
        END
        $$`.execute(db);
}

async function withKysely(pool: Pool, run: (db: Kysely<unknown>) => Promise<void>): Promise<void> {
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        await run(db);
    } finally {
        await db.destroy();
    }
}

/** Apply the migrations up to `name` and no later one. The schema then has the shape of the release that ends at `name`. */
export async function migrateTo(pool: Pool, name: string): Promise<void> {
    const { rows } = await pool.query<{ schema: string }>("SELECT current_schema() AS schema");
    const schema = rows[0]?.schema;
    if (schema === undefined) throw new Error("the migration pool has no current schema");
    await withKysely(pool, async (db) => {
        const migrator = new Migrator({
            db,
            provider: { getMigrations: () => Promise.resolve(cortexMigrations(createNoopLogger())) },
            migrationTableName: "cortex_migration",
            migrationLockTableName: "cortex_migration_lock",
            migrationTableSchema: schema,
        });
        const { error } = await migrator.migrateTo(name);
        if (error !== undefined) throw errorOf(error) ?? new Error(textOf(error));
    });
}

async function reverseTheRename(db: Parameters<Migration["up"]>[0]): Promise<void> {
    if (renameSourcesToIndexRoots.down === undefined) throw new Error("the rename of the sources to index roots has no down");
    await renameSourcesToIndexRoots.down(db);
}

/**
 * Drop the tables and the column that the split added, and give the schema a stand-in with no column for each table that
 * it replaced, and the column that it dropped. {@link restoreTheOldLedgers} drops the stand-ins, and the next start runs
 * the split again.
 */
async function reverseTheSplit(db: Parameters<Migration["up"]>[0]): Promise<void> {
    await sql`DO $$
        BEGIN
            IF to_regclass(format('%I.cortex_outputs', current_schema())) IS NOT NULL THEN
                DROP TABLE cortex_file_notes, cortex_group_notes, cortex_listed_files, cortex_outputs, cortex_downloads, cortex_left_files;
                DROP TABLE IF EXISTS cortex_gone_files, cortex_unlisted_keys;
                ALTER TABLE cortex_index_root_profiles DROP COLUMN protected;
                CREATE TABLE cortex_items ();
                CREATE TABLE cortex_file_notes ();
                CREATE TABLE cortex_downloads ();
                ALTER TABLE cortex_analysis_projects ADD COLUMN notes_generation BIGINT NOT NULL DEFAULT 0;
            END IF;
        END
        $$`.execute(db);
}

/**
 * Give the schema the tables that the migration of the items dropped, with their names of the index roots, the names of
 * the record of an analysis, and no row. The replay of those migrations reads the columns that the leases had then, thus
 * the leases go back too, and the next start runs both migrations again.
 */
export async function restoreTheOldLedgers(pool: Pool): Promise<void> {
    await withKysely(pool, (db) =>
        db.transaction().execute(async (db) => {
            await restoreTheLeaseColumns(db);
            await restoreTheProfileColumns(db);
            await reverseTheSplit(db);
            await sql`DELETE FROM cortex_migration WHERE name >= ${LEASE_OBJECT}`.execute(db);
            const { rows } = await sql<{ applied: boolean }>`SELECT to_regclass(format('%I.cortex_items', current_schema())) IS NOT NULL AS applied`.execute(
                db,
            );
            if (rows[0]?.applied !== true) return;
            await sql`DROP TABLE cortex_file_notes, cortex_items, cortex_downloads`.execute(db);
            await sql`ALTER TABLE cortex_analysis_projects RENAME TO cortex_file_index_projects`.execute(db);
            await sql`ALTER TABLE cortex_file_index_projects RENAME COLUMN notes_generation TO index_generation`.execute(db);
            await sql`ALTER TABLE cortex_index_root_profiles RENAME COLUMN notes_generation TO index_generation`.execute(db);
            await sql`ALTER INDEX idx_cortex_analysis_projects_project RENAME TO idx_cortex_file_index_projects_project`.execute(db);
            await sql`ALTER SEQUENCE cortex_notes_generation RENAME TO cortex_file_index_generation`.execute(db);
            await sql`DO $$
            DECLARE new record;
            BEGIN
                FOR new IN
                    SELECT c.conname, t.relname FROM pg_constraint c
                    JOIN pg_class t ON t.oid = c.conrelid
                    WHERE t.relnamespace = current_schema()::regnamespace
                      AND (c.conname LIKE '%analysis\\_projects%' OR c.conname LIKE '%notes\\_generation%')
                LOOP
                    EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', new.relname, new.conname,
                        replace(replace(new.conname, 'analysis_projects', 'file_index_projects'), 'notes_generation', 'index_generation'));
                END LOOP;
            END
            $$`.execute(db);
            // The released migrations that make the two tables run on the names of the sources. The rename needs a table of
            // each name, thus a table with no column stands in for each one, then it goes.
            await sql`CREATE TABLE cortex_index_root_files ()`.execute(db);
            await sql`CREATE TABLE cortex_file_index ()`.execute(db);
            await reverseTheRename(db);
            await sql`DROP TABLE cortex_source_files, cortex_file_index`.execute(db);
            await recordTheStagedFilesOfTheSources.up(db);
            await indexTheFilesOfTheProjects.up(db);
            await renameSourcesToIndexRoots.up(db);
            await sql`ALTER TABLE cortex_file_index DROP CONSTRAINT cortex_file_index_type_check, ADD CONSTRAINT cortex_file_index_type_check
                  CHECK (type IN ('output', 'output-group', 'summary', 'synthesis', 'input', 'input-group', 'input-dimension'))`.execute(db);
            await recordTheDownloads.up(db);
            await sql`CREATE TABLE cortex_artifacts (
            analysis_id TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, size BIGINT NOT NULL,
            role TEXT NOT NULL, source_step TEXT, source_run TEXT, artifact_id TEXT, file_id TEXT,
            created_at TEXT NOT NULL, unrecoverable_at TEXT, file_type TEXT,
            PRIMARY KEY (analysis_id, path)
        )`.execute(db);
            await sql`CREATE INDEX idx_cortex_artifacts_run ON cortex_artifacts (analysis_id, source_run)`.execute(db);
            await sql`CREATE INDEX idx_cortex_artifacts_artifact ON cortex_artifacts (analysis_id, artifact_id)`.execute(db);
            await giveEachArtifactAnOwnerAndRecordTheTimeOfAVersion.up(db);
            await recordTheTemplateOfAnArtifact.up(db);
        }),
    );
}

export async function renameIndexRootsBack(pool: Pool): Promise<void> {
    await restoreTheOldLedgers(pool);
    await withKysely(pool, (db) => db.transaction().execute(reverseTheRename));
}

export async function forgetMigrationsForReplay(pool: Pool): Promise<void> {
    await renameIndexRootsBack(pool);
    await forgetMigrations(pool);
}

/** Forget the record of the migration `name` and of each later one, thus the next `initCortexState` runs them again. */
export async function forgetMigrationsFrom(pool: Pool, name: string): Promise<void> {
    await restoreTheOldLedgers(pool);
    // A replay from a later migration does not run the rename again, thus its tables keep the names of the index roots.
    if (name <= RENAME_OF_THE_SOURCES) await renameIndexRootsBack(pool);
    // The migrator refuses a history in which a recorded migration sorts after an unrecorded one, thus each later record goes too.
    await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [name]);
}

/** An own database with each migration up to `last`. */
export async function databaseAt(last: string): Promise<OwnDatabase> {
    const database = await newDatabase();
    await migrateTo(database.pool, last);
    return database;
}
