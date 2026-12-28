/** The marks of the cleanup (file-key spec, "The facts of a gone file go after 30 days"). */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { planRecording, workOf } from "../../__tests__/setup/plan-work.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { readUnlistedKeys, recordGoneAnswer } from "../gone-files.js";
import { ensureIndexRootRow } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { upsertListedFiles } from "../listed-files.js";
import { begin, blockedBehind } from "./__fixtures__/locks.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("gone_files"));
    await initCortexState(pool);
    (await ensureIndexRootRow(pool, "src1"))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

async function know(...keys: string[]): Promise<void> {
    await pool.query(
        "INSERT INTO cortex_file_notes (file_key, analysis_id, target, words, kind) SELECT k, 'a1', 'item', k, 'other' FROM unnest($1::text[]) AS k",
        [keys],
    );
    await pool.query(
        `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
         SELECT k, 'src1', k, 'v', 1, k, k, 1, '{}', 'a1' FROM unnest($1::text[]) AS k`,
        [keys],
    );
    await pool.query(
        `INSERT INTO cortex_file_regions (id, project_id, file_key, name, place, by_agent)
         SELECT gen_random_uuid(), 'p1', k, 'r', '{}', false FROM unnest($1::text[]) AS k`,
        [keys],
    );
}

const listedFile = (path: string, fileKey: string) =>
    ({ kind: "file", path, sizeBytes: 1, format: null, columns: null, version: "v", modifiedAt: "2026-12-01T00:00:00.000Z", fileKey }) as const;

async function answer(organizationId: string, asked: string[], gone: string[]): Promise<{ marked: number; deleted: number }> {
    return (await recordGoneAnswer(pool, organizationId, { asked, gone }))._unsafeUnwrap();
}

async function age(days: number): Promise<void> {
    await pool.query("UPDATE cortex_gone_files SET gone_since = gone_since - make_interval(days => $1)", [days]);
}

async function keysIn(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ file_key: string }>(`SELECT file_key FROM ${table} ORDER BY file_key`);
    return rows.map((row) => row.file_key);
}

describe("readUnlistedKeys", () => {
    it("gives the keys with words or a download row that no index root lists, in pages of 1,000", async () => {
        const keys = Array.from({ length: 1200 }, (_, i) => `k${String(i).padStart(4, "0")}`);
        await know(...keys);
        (await upsertListedFiles(pool, "src1", [listedFile("a", "k0000")]))._unsafeUnwrap();

        const first = (await readUnlistedKeys(pool, null))._unsafeUnwrap();
        const second = (await readUnlistedKeys(pool, first.at(-1) ?? null))._unsafeUnwrap();

        expect(first).toEqual(keys.slice(1, 1001));
        expect(second).toEqual(keys.slice(1001));
    });
});

describe("the start of a cleanup", () => {
    it("deletes the mark of a key that has no words, no download row, and no left file", async () => {
        await know("k1");
        await pool.query("INSERT INTO cortex_left_files (index_root_id, file_key, any_group) VALUES ('src1', 'k-left', false)");
        await pool.query("INSERT INTO cortex_gone_files (organization_id, file_key) VALUES ('o1', 'k1'), ('o1', 'k-left'), ('o1', 'k-none')");

        (await readUnlistedKeys(pool, null))._unsafeUnwrap();

        expect(await keysIn("cortex_gone_files")).toEqual(["k1", "k-left"]);
    });
});

describe("recordGoneAnswer", () => {
    it("locks the words before the download rows", async () => {
        await know("k1");
        await answer("o1", ["k1"], ["k1"]);
        await age(30);
        const writer = await begin(pool);
        const take = (table: string) => writer.client.query(`SELECT FROM ${table} WHERE file_key = 'k1' FOR UPDATE`);
        await take("cortex_file_notes");

        const cleaned = recordGoneAnswer(pool, "o1", { asked: ["k1"], gone: ["k1"] });
        try {
            await blockedBehind(pool, writer.pid, 1);
            await take("cortex_downloads");
        } finally {
            await writer.client.query("COMMIT");
            writer.client.release();
        }

        expect((await cleaned)._unsafeUnwrap()).toEqual({ marked: 0, deleted: 1 });
    });

    it("only marks at the first answer, and also 29 days later", async () => {
        await know("k1", "k2");

        expect(await answer("o1", ["k1", "k2"], ["k1", "k2", "not asked"])).toEqual({ marked: 2, deleted: 0 });
        await age(29);
        expect(await answer("o1", ["k1", "k2"], ["k1", "k2"])).toEqual({ marked: 0, deleted: 0 });

        expect(await keysIn("cortex_file_notes")).toEqual(["k1", "k2"]);
        expect(await keysIn("cortex_gone_files")).toEqual(["k1", "k2"]);
    });

    it("deletes the words, the download row, and each mark after 30 days, and keeps the regions", async () => {
        await know("k1", "k2");
        await answer("o1", ["k1", "k2"], ["k1"]);
        await answer("o2", ["k1"], ["k1"]);
        await age(30);

        expect(await answer("o1", ["k1", "k2"], ["k1"])).toEqual({ marked: 0, deleted: 1 });

        expect(await keysIn("cortex_file_notes")).toEqual(["k2"]);
        expect(await keysIn("cortex_downloads")).toEqual(["k2"]);
        expect(await keysIn("cortex_gone_files")).toEqual([]);
        expect(await keysIn("cortex_file_regions")).toEqual(["k1", "k2"]);
    });

    it("keeps the mark of one organization when the key is not gone for another", async () => {
        await know("k1");
        await answer("o1", ["k1"], ["k1"]);
        await age(30);
        await answer("o2", ["k1"], []);

        expect(await answer("o1", ["k1"], ["k1"])).toEqual({ marked: 0, deleted: 1 });
    });

    it("starts a new mark for a key that a look listed", async () => {
        await know("k1");
        await answer("o1", ["k1"], ["k1"]);
        await age(29);
        (await upsertListedFiles(pool, "src1", [listedFile("a", "k1")]))._unsafeUnwrap();
        await pool.query("DELETE FROM cortex_listed_files");
        await age(2);

        expect(await answer("o1", ["k1"], ["k1"])).toEqual({ marked: 1, deleted: 0 });
    });

    it("counts no mark that a cleanup took while a look that was not committed listed the key", async () => {
        await know("k1");
        const look = await begin(pool);
        try {
            (await upsertListedFiles(look.client, "src1", [listedFile("a", "k1")]))._unsafeUnwrap();
            expect(await answer("o1", ["k1"], ["k1"])).toEqual({ marked: 1, deleted: 0 });
        } finally {
            await look.client.query("COMMIT");
            look.client.release();
        }

        // The cleanup of the next day finds no key to ask about, thus it reads one page and records no answer.
        expect((await readUnlistedKeys(pool, null))._unsafeUnwrap()).toEqual([]);
        await pool.query("DELETE FROM cortex_listed_files");
        await age(30);

        expect(await answer("o1", ["k1"], ["k1"])).toEqual({ marked: 1, deleted: 0 });
        expect(await keysIn("cortex_file_notes")).toEqual(["k1"]);
    });

    it("does not deadlock with a look that lists a key that it asks about and a key that it calls gone", async () => {
        await know("k1", "k5");
        await answer("o1", ["k1", "k5"], ["k1", "k5"]);
        // A look takes the marks of its keys by key, one after the other.
        const look = await begin(pool);
        const take = (key: string) => look.client.query("SELECT FROM cortex_gone_files WHERE file_key = $1 FOR UPDATE", [key]);
        let cleaned: Promise<{ marked: number; deleted: number }> | undefined;
        try {
            await take("k1");
            cleaned = answer("o1", ["k1", "k5"], ["k1"]);
            await blockedBehind(pool, look.pid, 1);
            await take("k5");
        } finally {
            await look.client.query("COMMIT");
            look.client.release();
        }

        expect(await cleaned).toEqual({ marked: 0, deleted: 0 });
        expect(await keysIn("cortex_gone_files")).toEqual(["k1"]);
    });

    it("keeps all of a key that a look lists while the cleanup runs", async () => {
        await know("k1");
        await answer("o1", ["k1"], ["k1"]);
        await age(30);
        const look = await begin(pool);
        (await upsertListedFiles(look.client, "src1", [listedFile("a", "k1")]))._unsafeUnwrap();

        const cleaned = answer("o1", ["k1"], ["k1"]);
        try {
            await blockedBehind(pool, look.pid, 1);
        } finally {
            await look.client.query("COMMIT");
            look.client.release();
        }

        expect(await cleaned).toEqual({ marked: 0, deleted: 0 });
        expect(await keysIn("cortex_file_notes")).toEqual(["k1"]);
        expect(await keysIn("cortex_downloads")).toEqual(["k1"]);
    });
});

describe("the work of the gone keys", () => {
    const sizes = [30_000, 60_000] as const;

    /** Words, a download row, and a left file for each key from `first` to `last`, with no index root that lists it. */
    async function fill(first: number, last: number): Promise<void> {
        const keys = "(SELECT 'k' || lpad(g::text, 6, '0') AS k FROM generate_series($1::int, $2::int) g) AS s";
        await pool.query(
            `INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, kind, words)
             SELECT k, 'src1', 1, 'item', 'document', 'w' FROM ${keys}`,
            [first, last],
        );
        await pool.query(
            `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
             SELECT k, 'src1', k, 'v1', 1, 'url:x', '', 1, '{}', 'a1' FROM ${keys}`,
            [first, last],
        );
        await pool.query(`INSERT INTO cortex_left_files (index_root_id, file_key, any_group) SELECT 'src1', k, false FROM ${keys}`, [first, last]);
    }

    it("reads the same rows for each key over all the pages at two sizes, with no statistics", async () => {
        for (const table of ["cortex_listed_files", "cortex_file_notes", "cortex_downloads", "cortex_left_files"])
            await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);

        const rows: number[] = [];
        let filled = 0;
        for (const count of sizes) {
            await fill(filled + 1, count);
            filled = count;
            const { querier, statements } = planRecording(pool);
            let given = 0;
            let after: string | null = null;
            for (;;) {
                const page: string[] = (await readUnlistedKeys(querier, after))._unsafeUnwrap();
                given += page.length;
                after = page.at(-1) ?? null;
                if (after === null) break;
            }
            expect(given).toBe(count);
            rows.push(workOf(statements).rows / count);
        }

        const [small, large] = rows;
        expect(large).toBeLessThanOrEqual(1.5 * (small ?? 0));
        // A walk of the key index reads one row of each table for each key. A table that a page reads whole gives many more.
        expect(Math.max(...rows)).toBeLessThanOrEqual(6);
    }, 120_000);
});
