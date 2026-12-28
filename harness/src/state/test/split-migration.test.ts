/**
 * The split of the listing and the outputs. The schema stops at the migration before it, plain SQL writes the rows of
 * that release, then a host start applies the split.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { initCortexState } from "../init.js";
import { forgetMigrationsForReplay, migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261226210000_keep_the_regions_of_a_file";

let database: OwnDatabase;
let pool: Pool;

async function writeRowsOfTheLastRelease(): Promise<void> {
    const result = {
        items: [
            { id: "/project/s1/a.csv", target: { kind: "file", path: "/project/s1/a.csv" } },
            { id: "/project/s1/cells.zarr", target: { kind: "dataset", path: "/project/s1/cells.zarr" } },
            { id: "g", target: { kind: "group", name: "g", members: [] } },
        ],
    };
    await pool.query(
        `INSERT INTO cortex_index_root_profiles (index_root_id, status, started_at, completed_at, result, attempt_digest, attempt_failures, attempt_at)
         VALUES ('s1', 'completed', now(), now(), $1, 'd1', 0, now()), ('s2', 'completed', now(), now(), NULL, 'd2', 0, now())`,
        [JSON.stringify(result)],
    );
    await pool.query("INSERT INTO cortex_analysis_projects (analysis_id, project_id) VALUES ('a1', 'p1')");
    await pool.query(`
        INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, version, modified_at, file_id, group_key, columns)
        VALUES ('index_root', 's1', 'a.csv', 'listed', 'file', 10, 'v1', now(), 'k-a', 'group/g', ARRAY['gene']),
               ('index_root', 's1', 'b.csv', 'listed', 'file', 11, 'v1', now(), NULL, NULL, NULL),
               ('index_root', 's2', 'c.csv', 'listed', 'file', 12, 'v1', now(), NULL, NULL, NULL),
               ('index_root', 's2', 'out.csv', 'listed', 'file', 20, 'v7', now(), 'k-out', NULL, NULL)`);
    await pool.query(`
        INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, run_id, step_id, step_title, role, artifact_type,
                                  file_id, stored_version, stored_index_root_id, artifact_id)
        VALUES ('analysis', 'a1', 'runs/r1/s1/output/keyed.csv', 'step', 'file', 20, 'h1', 'r1', 's1', 'S', 'output', 'output', 'k-out', 'v7', 's2', 'art-1'),
               ('analysis', 'a1', 'runs/r1/s1/output/plain.csv', 'step', 'file', 21, 'h2', 'r1', 's1', 'S', 'output', 'output', NULL, NULL, NULL, NULL)`);
    await pool.query(`
        INSERT INTO cortex_file_notes (owner_kind, owner_id, target, key, words, kind, generation, updated_at)
        VALUES ('analysis', 'a1', 'item', 'runs/r1/s1/output/keyed.csv', 'of the keyed output', 'other', NULL, '2026-12-02'),
               ('analysis', 'a1', 'item', 'runs/r1/s1/output/plain.csv', 'of the plain output', 'other', NULL, '2026-12-02'),
               ('index_root', 's2', 'item', 'out.csv', 'older words of the drive', 'other', 1, '2026-12-01'),
               ('index_root', 's1', 'item', 'a.csv', 'of a', 'other', 2, '2026-12-01'),
               ('index_root', 's2', 'item', 'c.csv', 'of c', 'other', 3, '2026-12-01')`);
    await pool.query(`
        INSERT INTO cortex_file_notes (owner_kind, owner_id, target, key, name, pattern, files, generation)
        VALUES ('index_root', 's1', 'group', 'group/g', 'g', '{x}.csv', 2, 4)`);
    await pool.query(`
        INSERT INTO cortex_downloads (index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
        VALUES ('s1', 'a.csv', 'v1', 10, 'q1', 'a.csv', 1, '{}', 'a1'),
               ('s1', 'b.csv', 'v1', 11, 'q2', 'b.csv', 1, '{}', 'a1')`);
}

beforeEach(async () => {
    database = await newDatabase();
    pool = database.pool;
    await migrateTo(pool, PREVIOUS);
    await writeRowsOfTheLastRelease();
    await initCortexState(pool);
});

afterEach(async () => {
    await database.drop();
});

const rowsOf = async (text: string): Promise<unknown[]> => (await pool.query<Record<string, unknown>>(text)).rows;

describe("the split of the listing and the outputs", () => {
    it("changes nothing on a second run, and runs again after the replay helpers reverse it", async () => {
        await forgetMigrationsForReplay(pool);
        await initCortexState(pool);

        expect(await rowsOf("SELECT to_regclass('public.cortex_outputs') IS NOT NULL AS outputs, to_regclass('public.cortex_items') AS items")).toEqual([
            { outputs: true, items: null },
        ]);
    });

    it("carries the listed files and the outputs over with their keys, columns, and groups", async () => {
        expect(await rowsOf("SELECT index_root_id, path, file_key, columns, group_key FROM cortex_listed_files ORDER BY index_root_id, path")).toEqual([
            { index_root_id: "s1", path: "a.csv", file_key: "k-a", columns: ["gene"], group_key: "group/g" },
            { index_root_id: "s1", path: "b.csv", file_key: null, columns: null, group_key: null },
            { index_root_id: "s2", path: "c.csv", file_key: null, columns: null, group_key: null },
            { index_root_id: "s2", path: "out.csv", file_key: "k-out", columns: null, group_key: null },
        ]);
        expect(await rowsOf("SELECT path, file_key, stored_version, artifact_id FROM cortex_outputs ORDER BY path")).toEqual([
            { path: "runs/r1/s1/output/keyed.csv", file_key: "k-out", stored_version: "v7", artifact_id: "art-1" },
            { path: "runs/r1/s1/output/plain.csv", file_key: null, stored_version: null, artifact_id: null },
        ]);
        expect(await rowsOf("SELECT to_regclass('public.cortex_items') AS items")).toEqual([{ items: null }]);
    });

    it("gives an empty table of the left files with its checks, and each profile a `protected` of false", async () => {
        expect(await rowsOf("SELECT * FROM cortex_left_files")).toEqual([]);
        expect(await rowsOf("SELECT index_root_id, protected FROM cortex_index_root_profiles ORDER BY index_root_id")).toEqual([
            { index_root_id: "s1", protected: false },
            { index_root_id: "s2", protected: false },
        ]);
        const insert = (indexRootId: string, fileKey: string): Promise<unknown> =>
            pool.query("INSERT INTO cortex_left_files (index_root_id, file_key, any_group) VALUES ($1, $2, false)", [indexRootId, fileKey]);
        await expect(insert("s1", "")).rejects.toMatchObject({ constraint: "cortex_left_files_file_key_check" });
        await expect(insert("no-root", "k")).rejects.toMatchObject({ constraint: "cortex_left_files_index_root_fkey" });
    });

    it("puts each note on the key or on the output, and drops the note of a drive on a file with no key", async () => {
        expect(await rowsOf("SELECT file_key, analysis_id, path, index_root_id, words FROM cortex_file_notes ORDER BY words")).toEqual([
            { file_key: "k-a", analysis_id: null, path: null, index_root_id: "s1", words: "of a" },
            { file_key: "k-out", analysis_id: "a1", path: null, index_root_id: null, words: "of the keyed output" },
            { file_key: null, analysis_id: "a1", path: "runs/r1/s1/output/plain.csv", index_root_id: null, words: "of the plain output" },
        ]);
        expect(await rowsOf("SELECT index_root_id, attempt_digest FROM cortex_index_root_profiles ORDER BY index_root_id")).toEqual([
            { index_root_id: "s1", attempt_digest: "d1" },
            { index_root_id: "s2", attempt_digest: null },
        ]);
        expect(await rowsOf("SELECT owner_id, target, key, name, files FROM cortex_group_notes")).toEqual([
            { owner_id: "s1", target: "group", key: "group/g", name: "g", files: 2 },
        ]);
    });

    it("keeps the download of a file with a key, and drops the one with no key", async () => {
        expect(await rowsOf("SELECT file_key, index_root_id, path, request_key FROM cortex_downloads")).toEqual([
            { file_key: "k-a", index_root_id: "s1", path: "a.csv", request_key: "q1" },
        ]);
    });

    it("gives each file and dataset target of a stored result the key of the listed file at its path, and keeps the order of the items", async () => {
        const { rows } = await pool.query<{ result: { items: { target: unknown }[] } }>(
            "SELECT result FROM cortex_index_root_profiles WHERE index_root_id = 's1'",
        );
        expect(rows[0]?.result.items.map((item) => item.target)).toEqual([
            { kind: "file", path: "/project/s1/a.csv", fileKey: "k-a" },
            { kind: "dataset", path: "/project/s1/cells.zarr", fileKey: null },
            { kind: "group", name: "g", members: [] },
        ]);
    });

    it("copies a row that is older than a check of the new tables, and does not stop", async () => {
        const older = await newDatabase();
        try {
            // Before this migration the schema refuses no `file_id`, and it never refused an empty `version` of a listed row.
            await migrateTo(older.pool, "20261226200000_keep_the_target_of_a_link");
            await older.pool.query(`
                INSERT INTO cortex_index_root_profiles (index_root_id, status, attempt_digest, attempt_failures, attempt_at)
                VALUES ('s1', 'pending', 'd1', 0, now())`);
            // The kind check of this schema refuses each `file_id` of a listed row, thus the test drops it to write one.
            await older.pool.query("ALTER TABLE cortex_items DROP CONSTRAINT cortex_items_kind_check");
            await older.pool.query(
                `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, version, modified_at, file_id)
                 VALUES ('index_root', 's1', 'a.csv', 'listed', 'file', 10, '', now(), NULL),
                        ('index_root', 's1', 'e.csv', 'listed', 'file', 10, 'v1', now(), ''),
                        ('index_root', 's1', 'l.csv', 'listed', 'file', 10, 'v1', now(), $1)`,
                ["k".repeat(201)],
            );
            await older.pool.query(`
                INSERT INTO cortex_file_notes (owner_kind, owner_id, target, key, words, kind, generation)
                VALUES ('index_root', 's1', 'item', 'e.csv', 'of the empty key of the drive', 'other', 1),
                       ('index_root', 's1', 'item', 'l.csv', 'of the long key of the drive', 'other', 1)`);
            await older.pool.query(`
                INSERT INTO cortex_downloads (index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
                VALUES ('s1', 'e.csv', 'v1', 10, 'q1', 'e.csv', 1, '{}', 'a1'),
                       ('s1', 'l.csv', 'v1', 10, 'q2', 'l.csv', 1, '{}', 'a1')`);
            await older.pool.query(
                `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, thread_id, file_id)
                 VALUES ('analysis', 'a1', 'empty.csv', 'thread', 'file', 1, 'h', 't1', ''),
                        ('analysis', 'a1', 'long.csv', 'thread', 'file', 1, 'h', 't1', $1)`,
                ["k".repeat(201)],
            );
            await older.pool.query(`
                INSERT INTO cortex_file_notes (owner_kind, owner_id, target, key, words, kind)
                VALUES ('analysis', 'a1', 'item', 'empty.csv', 'of the empty key', 'other'),
                       ('analysis', 'a1', 'item', 'long.csv', 'of the long key', 'other')`);

            await initCortexState(older.pool);

            const rowsOfOlder = async (text: string): Promise<unknown[]> => (await older.pool.query<Record<string, unknown>>(text)).rows;
            expect(await rowsOfOlder("SELECT path, version, file_key FROM cortex_listed_files ORDER BY path")).toEqual([
                { path: "a.csv", version: "unknown", file_key: null },
                { path: "e.csv", version: "v1", file_key: null },
                { path: "l.csv", version: "v1", file_key: null },
            ]);
            expect(await rowsOfOlder("SELECT attempt_digest FROM cortex_index_root_profiles")).toEqual([{ attempt_digest: null }]);
            expect(await rowsOfOlder("SELECT file_key FROM cortex_downloads")).toEqual([]);
            expect(await rowsOfOlder("SELECT path, file_key FROM cortex_outputs ORDER BY path")).toEqual([
                { path: "empty.csv", file_key: null },
                { path: "long.csv", file_key: null },
            ]);
            expect(await rowsOfOlder("SELECT file_key, path, words FROM cortex_file_notes ORDER BY path")).toEqual([
                { file_key: null, path: "empty.csv", words: "of the empty key" },
                { file_key: null, path: "long.csv", words: "of the long key" },
            ]);
        } finally {
            await older.drop();
        }
    });
});
