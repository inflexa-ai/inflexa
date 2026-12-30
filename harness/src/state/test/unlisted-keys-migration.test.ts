/**
 * The keys of the files that left. The schema stops at the migration before it, plain SQL writes the rows of that release,
 * then a host start applies the migration.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import type { OwnDatabase } from "../../__tests__/setup/own-database.js";
import { initCortexState } from "../init.js";
import { eraseGoneKeys, readKeysToAsk } from "../unlisted-keys.js";
import { databaseAt } from "./migration-replay.js";

const PREVIOUS = "20261229120000_remember_the_purged_analyses";
const MIGRATION = "20261230090000_ask_about_the_files_that_left";

let database: OwnDatabase;
let pool: Pool;

async function writeRowsOfTheLastRelease(): Promise<void> {
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('s1', 'pending'), ('s2', 'pending')");
    await pool.query(
        `INSERT INTO cortex_listed_files (index_root_id, path, file_key, version, size_bytes, shape, modified_at)
         VALUES ('s2', 'a.csv', 'k-listed', 'v', 1, 'file', now())`,
    );
    await pool.query(`
        INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, words, kind)
        SELECT k, r, 1, 'item', 'w', 'other'
        FROM (VALUES ('k-words', 's1'), ('k-listed', 's1'), ('k-no-profile', 'gone-root')) AS n(k, r)`);
    await pool.query(`
        INSERT INTO cortex_file_notes (file_key, analysis_id, target, words, kind) VALUES ('k-step', 'a1', 'item', 'w', 'other')`);
    await pool.query(`
        INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
        SELECT k, r, k, 'v', 1, k, k, 1, '{}', 'a1'
        FROM (VALUES ('k-words', 's2'), ('k-download', 's2'), ('k-listed', 's2'), ('k-nowhere', 'gone-root')) AS d(k, r)`);
    await pool.query(`
        INSERT INTO cortex_left_files (index_root_id, file_key, any_group)
        VALUES ('s1', 'k-left', false), ('s1', 'k-words', false), ('s2', 'k-listed', false)`);
    await pool.query("INSERT INTO cortex_gone_files (organization_id, file_key) VALUES ('o1', 'k-words'), ('o1', 'k-step')");
}

beforeEach(async () => {
    database = await databaseAt(PREVIOUS);
    pool = database.pool;
    await writeRowsOfTheLastRelease();
    await initCortexState(pool);
});

afterEach(async () => {
    await database.drop();
});

const rowsOf = async (text: string): Promise<unknown[]> => (await pool.query<Record<string, unknown>>(text)).rows;

const KEPT = `SELECT index_root_id, file_key FROM cortex_unlisted_keys ORDER BY index_root_id COLLATE "C", file_key COLLATE "C"`;

const EXPECTED = [
    { index_root_id: "s1", file_key: "k-left" },
    { index_root_id: "s1", file_key: "k-words" },
    { index_root_id: "s2", file_key: "k-download" },
    { index_root_id: "s2", file_key: "k-words" },
];

describe("the migration of the keys of the files that left", () => {
    it("keeps each key that no index root lists, for each index root with a profile that wrote its words, placed it, or lost it", async () => {
        expect(await rowsOf(KEPT)).toEqual(EXPECTED);
    });

    it("drops the marks of the cleanup", async () => {
        expect(await rowsOf("SELECT to_regclass('public.cortex_gone_files') AS marks")).toEqual([{ marks: null }]);
    });

    it("leaves what the earlier release left for the look to ask about", async () => {
        expect((await readKeysToAsk(pool, "s1", null))._unsafeUnwrap()).toEqual(["k-left", "k-words"]);
        expect((await readKeysToAsk(pool, "s2", null))._unsafeUnwrap()).toEqual(["k-download", "k-words"]);
    });

    it("loses no words of a file that an index root lists, also when the host calls each key gone", async () => {
        const words = `SELECT file_key FROM cortex_file_notes ORDER BY file_key COLLATE "C"`;
        const all = ["k-listed", "k-no-profile", "k-step", "k-words"].map((file_key) => ({ file_key }));
        expect(await rowsOf(words)).toEqual(all);

        for (const indexRootId of ["s1", "s2"]) {
            (await readKeysToAsk(pool, indexRootId, null))._unsafeUnwrap();
            (await eraseGoneKeys(pool, indexRootId, ["k-listed", "k-words", "k-download", "k-left"]))._unsafeUnwrap();
        }

        expect(await rowsOf(words)).toEqual(all.filter(({ file_key }) => file_key !== "k-words"));
        expect(await rowsOf(`SELECT file_key FROM cortex_downloads ORDER BY file_key COLLATE "C"`)).toEqual([
            { file_key: "k-listed" },
            { file_key: "k-nowhere" },
        ]);
        expect(await rowsOf("SELECT file_key FROM cortex_left_files")).toEqual([{ file_key: "k-listed" }]);
    });

    it("changes nothing on a second run", async () => {
        await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [MIGRATION]);

        await initCortexState(pool);

        expect(await rowsOf(KEPT)).toEqual(EXPECTED);
    });

    it("refuses an empty key and an index root with no profile row, and the kept keys go with their profile", async () => {
        const insert = (indexRootId: string, fileKey: string): Promise<unknown> =>
            pool.query("INSERT INTO cortex_unlisted_keys (index_root_id, file_key) VALUES ($1, $2)", [indexRootId, fileKey]);
        await expect(insert("s1", "")).rejects.toMatchObject({ constraint: "cortex_unlisted_keys_file_key_check" });
        await expect(insert("no-root", "k")).rejects.toMatchObject({ constraint: "cortex_unlisted_keys_index_root_fkey" });
        await expect(insert("s1", "k-left")).rejects.toMatchObject({ constraint: "cortex_unlisted_keys_pkey" });

        await pool.query("DELETE FROM cortex_index_root_profiles WHERE index_root_id = 's1'");

        expect(await rowsOf(KEPT)).toEqual(EXPECTED.slice(2));
    });
});
