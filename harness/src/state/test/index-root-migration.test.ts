/**
 * The migration that renames the sources to index roots (`20261217130000_rename_sources_to_index_roots`): it keeps
 * each row, each renamed check, key, and index still holds, it can run again on a database that has its result, and
 * its down gives the names of the sources again.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Kysely, PostgresDialect } from "kysely";
import type { Pool } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { renameSourcesToIndexRoots } from "../migrations/20261217130000_rename_sources_to_index_roots.js";
import { queryPausesOfWork } from "../paused-work.js";
import { BEFORE_THE_LEASE_OBJECT, forgetMigrationsForReplay, migrateTo, renameIndexRootsBack, restoreTheOldLedgers } from "./migration-replay.js";

const MIGRATION_NAME = "20261217130000_rename_sources_to_index_roots";

const TABLES = [
    "cortex_source_profiles",
    "cortex_index_root_profiles",
    "cortex_source_files",
    "cortex_index_root_files",
    "cortex_sandbox_leases",
    "cortex_paused_work",
    "cortex_file_index",
];

const HASH = "a".repeat(64);

let rig: DbosTestRig;
let pool: Pool;
let schemaName: string;

beforeEach(async () => {
    rig = await setupDbosForTests("index-root-migration");
    ({ pool, schemaName } = rig);
    await restoreTheOldLedgers(pool);
});

afterEach(async () => {
    await rig.drop();
});

/** Run this migration alone. A later migration clears the profiles, thus a test of the kept rows does not run it. */
async function runUp(): Promise<void> {
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        await db.transaction().execute((tx) => renameSourcesToIndexRoots.up(tx));
    } finally {
        await db.destroy();
    }
}

/** Run the migration as a host start runs it, in the migrator transaction. */
async function migrate(): Promise<void> {
    // The migrator refuses a history in which a recorded migration sorts after an unrecorded one, thus each later record goes too.
    await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [MIGRATION_NAME]);
    await migrateTo(pool, BEFORE_THE_LEASE_OBJECT);
}

type Catalog = {
    readonly tables: string[];
    readonly columns: string[];
    readonly constraints: string[];
    readonly indexes: string[];
};

/** The names and the definitions of the tables that the migration renames, with no name of the schema of the test. */
async function catalog(): Promise<Catalog> {
    const unqualified = (text: string): string => text.replaceAll(`${schemaName}.`, "");
    const tables = await pool.query<{ name: string }>({
        text: "SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relname = ANY($1) ORDER BY 1",
        values: [TABLES],
    });
    const columns = await pool.query<{ name: string }>({
        text: `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS name FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = ANY($1) ORDER BY 1`,
        values: [TABLES],
    });
    const constraints = await pool.query<{ name: string }>({
        text: `SELECT conrelid::regclass::text || '.' || conname || ' ' || pg_get_constraintdef(oid) || ' ' || convalidated AS name FROM pg_constraint
               WHERE connamespace = current_schema()::regnamespace AND conrelid::regclass::text = ANY($1) ORDER BY 1`,
        values: [TABLES],
    });
    const indexes = await pool.query<{ name: string }>({
        text: "SELECT indexdef AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ANY($1) ORDER BY 1",
        values: [TABLES],
    });
    const names = (rows: { name: string }[]): string[] => rows.map((row) => unqualified(row.name)).sort();
    return { tables: names(tables.rows), columns: names(columns.rows), constraints: names(constraints.rows), indexes: names(indexes.rows) };
}

/** The rows of a database of the earlier release, written with the names of the sources. */
async function writeRowsOfTheSources(): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_source_profiles (source_id, status, workflow_id, started_at, completed_at, result, index_generation)
         VALUES ('s1', 'completed', NULL, NULL, '2026-12-16T10:00:00.000Z', NULL, 3),
                ('s2', 'pending', NULL, NULL, NULL, NULL, 0),
                ('s3', 'running', 'wf-src-3', '2026-12-16T11:00:00.000Z', NULL, NULL, 0)`,
    );
    await pool.query({
        text: `INSERT INTO cortex_source_files (source_id, path, version_tag, size_bytes, sha256, staged_at)
               VALUES ('s1', 'raw/a.csv', 'v1', 10, $1, '2026-12-16T09:00:00.000Z')`,
        values: [HASH],
    });
    await pool.query(
        `INSERT INTO cortex_sandbox_leases (lease_workflow_id, lease_key, generation, source_id, root_path, owner_workflow_id, work_kind, work_id, requested, state)
         VALUES ('lw-1', 'lw-1', 1, 's1', '/r/s1/profile', 'w', 'profile', 'profile-s1', '{"cpu":1,"memoryGb":2}', 'requested')`,
    );
    await pool.query(
        `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, source_id, state, cause, attempt, topic, paused_at)
         VALUES ('wf-1', 'profile-s1', 'profile', 's1', 'paused', '{"kind":"credential"}', 0, 't', now())`,
    );
    await pool.query(
        `INSERT INTO cortex_file_index (source_id, type, entry, embedding, generation)
         VALUES ('s1', 'input-group', 'group/g', '[1,0,0]', 3)`,
    );
}

/** The status of each profile row. The accessors read a later schema than the one of this migration. */
async function profileRows(on: Pool): Promise<{ index_root_id: string; status: string; ended: boolean }[]> {
    const { rows } = await on.query<{ index_root_id: string; status: string; ended: boolean }>(
        "SELECT index_root_id, status, completed_at IS NOT NULL AS ended FROM cortex_index_root_profiles ORDER BY index_root_id",
    );
    return rows;
}

/** Each row of `writeRowsOfTheSources`, under the names of the index roots. */
async function expectTheRowsOfTheIndexRoots(): Promise<void> {
    expect(await profileRows(pool)).toEqual([
        { index_root_id: "s1", status: "completed", ended: true },
        { index_root_id: "s2", status: "pending", ended: false },
        { index_root_id: "s3", status: "failed", ended: true },
    ]);
    const generations = await pool.query<{ index_root_id: string; index_generation: string }>(
        "SELECT index_root_id, index_generation FROM cortex_index_root_profiles ORDER BY index_root_id",
    );
    expect(generations.rows).toEqual([
        { index_root_id: "s1", index_generation: "3" },
        { index_root_id: "s2", index_generation: "0" },
        { index_root_id: "s3", index_generation: "0" },
    ]);
    const files = await pool.query(
        `SELECT path, version_tag, size_bytes::int, sha256, staged_at
         FROM cortex_index_root_files WHERE index_root_id = 's1'`,
    );
    expect(files.rows).toEqual([{ path: "raw/a.csv", version_tag: "v1", size_bytes: 10, sha256: HASH, staged_at: new Date("2026-12-16T09:00:00.000Z") }]);
    const leases = await pool.query("SELECT index_root_id, root_path, work_kind FROM cortex_sandbox_leases WHERE lease_workflow_id = 'lw-1'");
    expect(leases.rows).toEqual([{ index_root_id: "s1", root_path: "/r/s1/profile", work_kind: "profile" }]);
    expect((await queryPausesOfWork(pool, { indexRootId: "s1" }, "profile-s1"))._unsafeUnwrap()).toEqual([]);
    const notes = await pool.query("SELECT type, entry, embedding::text, generation FROM cortex_file_index WHERE index_root_id = 's1'");
    expect(notes.rows).toEqual([{ type: "input-group", entry: "group/g", embedding: "[1,0,0]", generation: "3" }]);
}

describe("the rename of the sources to index roots", () => {
    let renamed: Catalog;

    beforeEach(async () => {
        renamed = await catalog();
        await renameIndexRootsBack(pool);
    });

    it("gives the names of the sources after its down, and no name of an index root", async () => {
        const before = await catalog();

        expect(before.tables).toEqual(["cortex_file_index", "cortex_paused_work", "cortex_sandbox_leases", "cortex_source_files", "cortex_source_profiles"]);
        expect(JSON.stringify(before)).not.toContain("index_root");
        expect(before.constraints.some((line) => line.startsWith("cortex_file_index.cortex_file_index_source_id_fkey "))).toBe(true);
        expect(before.indexes.some((line) => line.startsWith("CREATE UNIQUE INDEX cortex_file_index_source_key "))).toBe(true);
    });

    it("keeps each row of the earlier release, under the names of the index roots", async () => {
        await writeRowsOfTheSources();

        await runUp();

        await expectTheRowsOfTheIndexRoots();
    });

    it("gives the catalog of a new database, with no name of a source", async () => {
        await migrate();

        const after = await catalog();
        expect(after).toEqual(renamed);
        expect(after.tables).toEqual([
            "cortex_file_index",
            "cortex_index_root_files",
            "cortex_index_root_profiles",
            "cortex_paused_work",
            "cortex_sandbox_leases",
        ]);
        expect(JSON.stringify(after)).not.toContain("source");
    });

    it("keeps each check, key, and index of the renamed tables", async () => {
        await writeRowsOfTheSources();
        await runUp();

        await expect(
            pool.query(
                `INSERT INTO cortex_index_root_files (index_root_id, path, version_tag, size_bytes)
             VALUES ('project', 'a.csv', 'v1', 1)`,
            ),
        ).rejects.toMatchObject({ constraint: "cortex_index_root_files_index_root_id_check" });
        await expect(pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('s1', 'pending')")).rejects.toMatchObject({
            constraint: "cortex_index_root_profiles_pkey",
        });
        await expect(pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('..', 'pending')")).rejects.toMatchObject({
            constraint: "cortex_index_root_profiles_index_root_id_check",
        });
        await expect(
            pool.query(`INSERT INTO cortex_index_root_files (index_root_id, path, version_tag, size_bytes, sha256, staged_at)
                        VALUES ('s1', 'raw/a.csv', 'v2', 1, NULL, NULL)`),
        ).rejects.toMatchObject({ constraint: "cortex_index_root_files_pkey" });
        await expect(
            pool.query(`INSERT INTO cortex_sandbox_leases (lease_workflow_id, lease_key, generation, index_root_id, root_path, owner_workflow_id, work_kind, work_id, requested, state)
                        VALUES ('lw-x', 'lw-x', 1, 'project', '/r/x/profile', 'w', 'profile', 'p', '{}', 'requested')`),
        ).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_index_root_id_check" });
        await expect(
            pool.query(`INSERT INTO cortex_sandbox_leases (lease_workflow_id, lease_key, generation, index_root_id, owner_workflow_id, work_kind, work_id, requested, state)
                        VALUES ('lw-y', 'lw-y', 1, 's1', 'w', 'profile', 'p', '{}', 'requested')`),
        ).rejects.toMatchObject({ constraint: "cortex_sandbox_leases_root_path_check" });
        await expect(
            pool.query(`INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, index_root_id, state, cause, attempt, topic, paused_at)
                        VALUES ('wf-x', 'w', 'profile', 'a1', 's1', 'paused', '{"kind":"credential"}', 0, 't', now())`),
        ).rejects.toMatchObject({ constraint: "cortex_paused_work_owner_check" });
        await expect(
            pool.query(`INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, index_root_id, state, cause, attempt, topic, paused_at)
                        VALUES ('wf-y', 'w', 'profile', 'project', 'paused', '{"kind":"credential"}', 0, 't', now())`),
        ).rejects.toMatchObject({ constraint: "cortex_paused_work_index_root_id_check" });
        await expect(
            pool.query("INSERT INTO cortex_file_index (index_root_id, type, entry, embedding) VALUES ('missing', 'input-group', 'group/g', '[1,0,0]')"),
        ).rejects.toMatchObject({ constraint: "cortex_file_index_index_root_id_fkey" });
        await expect(
            pool.query("INSERT INTO cortex_file_index (index_root_id, type, entry, embedding) VALUES ('s1', 'input-group', 'group/g', '[1,0,0]')"),
        ).rejects.toMatchObject({ constraint: "cortex_file_index_index_root_key" });
        await expect(
            pool.query("INSERT INTO cortex_file_index (index_root_id, type, entry, owner_kind, embedding) VALUES ('s1', 'output', 'x', 'run', '[1,0,0]')"),
        ).rejects.toMatchObject({ constraint: "cortex_file_index_index_root_owner_kind_check" });

        await pool.query("DELETE FROM cortex_index_root_profiles WHERE index_root_id = 's1'");
        const { rows } = await pool.query<{ count: string }>("SELECT count(*) AS count FROM cortex_file_index WHERE index_root_id = 's1'");
        expect(rows).toEqual([{ count: "0" }]);
    });

    it("keeps each row through its down and a second up", async () => {
        await writeRowsOfTheSources();
        await runUp();
        const first = await catalog();

        await renameIndexRootsBack(pool);
        expect((await pool.query("SELECT source_id FROM cortex_source_files")).rows).toEqual([{ source_id: "s1" }]);
        await runUp();

        await expectTheRowsOfTheIndexRoots();
        expect(await catalog()).toEqual(first);
    });
});

describe("a second run of the migration", () => {
    it("changes nothing when its up runs again on a database that has its result", async () => {
        const before = await catalog();
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('s1', 'pending')");
        await pool.query(
            `INSERT INTO cortex_index_root_files (index_root_id, path, version_tag, size_bytes, sha256, staged_at)
             VALUES ('s1', 'a.csv', 'v1', 1, $1, now())`,
            [HASH],
        );

        await runUp();
        await runUp();
        await migrate();

        expect(await catalog()).toEqual(before);
        expect((await pool.query("SELECT path FROM cortex_index_root_files WHERE index_root_id = 's1'")).rows).toEqual([{ path: "a.csv" }]);
    });

    it("changes nothing when its down runs again on a database that has the names of the sources", async () => {
        await renameIndexRootsBack(pool);
        const before = await catalog();

        await renameIndexRootsBack(pool);

        expect(await catalog()).toEqual(before);
    });

    it("keeps the catalog and the rows when each migration runs again", async () => {
        const before = await catalog();
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('s1', 'pending')");
        await pool.query(
            `INSERT INTO cortex_index_root_files (index_root_id, path, version_tag, size_bytes, sha256, staged_at)
             VALUES ('s1', 'a.csv', 'v1', 1, $1, now())`,
            [HASH],
        );

        await forgetMigrationsForReplay(pool);
        await migrateTo(pool, BEFORE_THE_LEASE_OBJECT);

        expect(await catalog()).toEqual(before);
        expect((await profileRows(pool)).map((row) => row.index_root_id)).toEqual(["s1"]);
        expect((await pool.query("SELECT path FROM cortex_index_root_files WHERE index_root_id = 's1'")).rows).toEqual([{ path: "a.csv" }]);
    });
});
