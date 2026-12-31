/** The download ledger (`cortex_downloads`): one row for each key, and the places of its file now. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { planRecording, rowsRead, workOf } from "../../__tests__/setup/plan-work.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { DownloadSource } from "../../downloads/source.js";
import { findDownloads, readDownloadSources, writeDownloads, type DownloadRow } from "../downloads.js";
import { ensureIndexRootRow } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { upsertListedFiles } from "../listed-files.js";
import { countOf, makeNotes, notesOf, REFUSED, refuseCommits, transactionsOf, writeNote, writeNoteAndFail } from "./__fixtures__/act-notes.js";
import { begin, blockedBehind } from "./__fixtures__/locks.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("downloads"));
    await initCortexState(pool);
    (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
    (await ensureIndexRootRow(pool, "s2"))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

const SOURCE: DownloadSource = { kind: "url", url: "https://zenodo.org/x" };

/** The rows of one request of the folder `dl` of `s1`; the key of a file is `k-` and its name. */
function request(names: readonly string[], over: Partial<DownloadRow> = {}): DownloadRow[] {
    return names.map((name) => ({
        fileKey: `k-${name}`,
        indexRootId: "s1",
        path: `dl/${name}`,
        version: "v1",
        sizeBytes: 10,
        requestKey: "url:x",
        requestPath: "dl",
        requestFiles: names.length,
        source: SOURCE,
        analysisId: "a1",
        reason: "why",
        ...over,
    }));
}

async function write(rows: readonly DownloadRow[]): Promise<void> {
    (await writeDownloads(pool, rows))._unsafeUnwrap();
}

async function list(indexRootId: string, ...files: [path: string, fileKey: string][]): Promise<void> {
    const listed = files.map(([path, fileKey]) => ({
        kind: "file" as const,
        path,
        sizeBytes: 10,
        format: null,
        columns: null,
        version: "v1",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey,
    }));
    (await upsertListedFiles(pool, indexRootId, listed))._unsafeUnwrap();
}

const found = async (...roots: string[]): Promise<unknown> =>
    (await findDownloads(pool, roots, "url:x"))
        ._unsafeUnwrap()
        .map((download) => ({ at: `${download.indexRootId}/${download.requestPath}`, files: download.files.map((file) => file.path) }));

const sourcesAt = async (...files: [indexRootId: string, path: string][]): Promise<string[]> =>
    (
        await readDownloadSources(
            pool,
            files.map(([indexRootId, path]) => ({ indexRootId, path })),
        )
    )
        ._unsafeUnwrap()
        .map((file) => `${file.indexRootId}/${file.path}`);

describe("findDownloads", () => {
    it("gives the placement of a request that no index root lists yet", async () => {
        await write(request(["a", "b"]));

        expect(await found("s1")).toEqual([{ at: "s1/dl", files: ["dl/a", "dl/b"] }]);
        expect(await found("s2")).toEqual([]);
    });

    it("follows a folder that moved to another drive, and gives no request whose files are in two folders", async () => {
        await write(request(["a", "b"]));
        await list("s2", ["new/a", "k-a"]);
        expect(await found("s1", "s2")).toEqual([]);

        await list("s2", ["new/b", "k-b"]);
        expect(await found("s1", "s2")).toEqual([{ at: "s2/new", files: ["new/a", "new/b"] }]);
    });

    it("gives the path of one file, and no request for a file with another name below a folder", async () => {
        await write(request(["a"], { requestPath: "dl/a" }));
        await list("s2", ["renamed", "k-a"]);
        expect(await found("s1", "s2")).toEqual([{ at: "s2/renamed", files: ["renamed"] }]);

        await write(request(["b"], { requestPath: "dl" }));
        await list("s2", ["renamed-b", "k-b"]);
        expect(await found("s2")).toEqual([{ at: "s2/renamed", files: ["renamed"] }]);
    });
});

describe("a write", () => {
    it("replaces the row of a key, and the rows of its request that it does not name", async () => {
        await write(request(["a", "b"]));
        await write(request(["a", "c"]));
        await write(request(["a"], { indexRootId: "s2", path: "z/a", requestPath: "z", requestKey: "url:y" }));

        const { rows } = await pool.query("SELECT file_key, index_root_id, request_key FROM cortex_downloads ORDER BY file_key");
        expect(rows).toEqual([
            { file_key: "k-a", index_root_id: "s2", request_key: "url:y" },
            { file_key: "k-c", index_root_id: "s1", request_key: "url:x" },
        ]);
    });
});

describe("a function that a write runs in its transaction", () => {
    beforeEach(async () => {
        await makeNotes(pool);
    });

    it("commits with the rows and their kept keys", async () => {
        (await writeDownloads(pool, request(["a", "b"]), (client) => writeNote(client, "placed")))._unsafeUnwrap();

        expect(await notesOf(pool)).toEqual(["placed"]);
        expect(await countOf(pool, "cortex_downloads")).toBe(2);
        expect(await transactionsOf(pool, ["cortex_downloads", "cortex_unlisted_keys", "notes"])).toBe(1);
    });

    it("rolls the write back when it fails, and the write gives its error", async () => {
        const written = await writeDownloads(pool, request(["a"]), (client) => writeNoteAndFail(client, "placed"));

        expect(written._unsafeUnwrapErr()).toBe(REFUSED);
        for (const table of ["cortex_downloads", "cortex_unlisted_keys", "notes"]) expect(await countOf(pool, table)).toBe(0);
    });

    it("leaves nothing when the write fails after it", async () => {
        await refuseCommits(pool, "cortex_downloads");
        let ran = 0;
        const written = await writeDownloads(pool, request(["a"]), (client) => {
            ran += 1;
            return writeNote(client, "placed");
        });

        expect(written._unsafeUnwrapErr().op).toBe("downloads.write:commit");
        expect(ran).toBe(1);
        for (const table of ["cortex_downloads", "notes"]) expect(await countOf(pool, table)).toBe(0);
    });

    it("runs alone in a transaction when no file has a row", async () => {
        const failed = await writeDownloads(pool, [], (client) => writeNoteAndFail(client, "lost"));
        expect(failed._unsafeUnwrapErr()).toBe(REFUSED);
        expect(await notesOf(pool)).toEqual([]);

        (await writeDownloads(pool, [], (client) => writeNote(client, "no key")))._unsafeUnwrap();
        expect(await notesOf(pool)).toEqual(["no key"]);
    });

    it("needs no connection when there is no row and no function", async () => {
        const away = { connect: () => Promise.reject(new Error("no connection")) };

        expect((await writeDownloads(away, [])).isOk()).toBe(true);
    });
});

describe("readDownloadSources", () => {
    it("gives the row of the key that a path lists, and the placement only while the key is listed nowhere else", async () => {
        await write(request(["a"]));
        expect(await sourcesAt(["s1", "dl/a"])).toEqual(["s1/dl/a"]);

        await list("s2", ["moved", "k-a"]);
        expect(await sourcesAt(["s1", "dl/a"], ["s2", "moved"])).toEqual(["s2/moved"]);
    });

    it("gives no row of the placement while the file is at the same path of another drive", async () => {
        await write(request(["a"]));
        await list("s2", ["dl/a", "k-a"]);

        expect(await sourcesAt(["s1", "dl/a"], ["s2", "dl/a"])).toEqual(["s2/dl/a"]);
    });

    it("gives no row of the placement to a new file at an old path", async () => {
        await write(request(["a"]));
        await list("s1", ["dl/a", "k-new"]);

        expect(await sourcesAt(["s1", "dl/a"])).toEqual([]);
    });
});

describe("the order of the locks of a write", () => {
    it("locks a row that it replaces before it deletes a row with a later key", async () => {
        await write(request(["a"], { requestKey: "url:y" }));
        await write(request(["b"]));
        const writer = await begin(pool);
        const take = (key: string) => writer.client.query("SELECT FROM cortex_downloads WHERE file_key = $1 FOR UPDATE", [key]);
        await take("k-a");

        const written = writeDownloads(pool, request(["a"]));
        try {
            await blockedBehind(pool, writer.pid, 1);
            await take("k-b");
        } finally {
            await writer.client.query("COMMIT");
            writer.client.release();
        }

        expect((await written).isOk()).toBe(true);
    });

    it("gives the pages of its insert in the order of the keys", async () => {
        const names = Array.from({ length: 1001 }, (_, i) => String(1000 - i).padStart(4, "0"));
        const writer = await begin(pool);
        const insert = (key: string) =>
            writer.client.query(
                `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
                 VALUES ($1, 's2', $1, 'v', 1, $1, $1, 1, '{}', 'a1')`,
                [key],
            );
        await insert("k-0000");

        const written = writeDownloads(pool, request(names));
        try {
            await blockedBehind(pool, writer.pid, 1);
            await insert("k-1000");
        } finally {
            await writer.client.query("COMMIT");
            writer.client.release();
        }

        expect((await written).isOk()).toBe(true);
    });
});

describe("the work of findDownloads", () => {
    // The table holds more rows than the request, thus the planner can use an index at each size of the request.
    const others = 30_000;
    const sizes = [4_000, 16_000] as const;

    /** One request of `count` files in an index root, with each file listed at its place. */
    async function fill(indexRootId: string, count: number): Promise<void> {
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        const name = "'dl/f' || lpad(g::text, 6, '0')";
        await pool.query(
            `INSERT INTO cortex_listed_files (index_root_id, path, version, size_bytes, shape, modified_at, file_key)
             SELECT $1, ${name}, 'v1', 1, 'file', now(), $1 || '-' || g FROM generate_series(1, $2::int) g`,
            [indexRootId, count],
        );
        await pool.query(
            `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
             SELECT $1 || '-' || g, $1, ${name}, 'v1', 1, 'url:' || $1, 'dl', $2::int, '{}', 'a1' FROM generate_series(1, $2::int) g`,
            [indexRootId, count],
        );
    }

    it("reads the same listed rows and buffers for each file of a request at two sizes, with no statistics", async () => {
        for (const table of ["cortex_listed_files", "cortex_downloads"]) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        for (const [at, count] of sizes.entries()) await fill(`r${at}`, count);
        await fill("other", others);

        const work: { rows: number; buffers: number }[] = [];
        for (const [at, count] of sizes.entries()) {
            const { querier, statements } = planRecording(pool);
            const found = (await findDownloads(querier, [`r${at}`], `url:r${at}`))._unsafeUnwrap();
            expect(found.map((download) => [download.indexRootId, download.requestPath, download.files.length])).toEqual([[`r${at}`, "dl", count]]);
            // The rows of the downloads are not in the count: each page of the files still reads each row of the request key.
            const listed = statements.reduce((sum, { plan }) => sum + rowsRead(plan, "cortex_listed_files"), 0);
            work.push({ rows: listed / count, buffers: workOf(statements).buffers / count });
        }

        const [small, large] = work;
        expect(large?.rows).toBeLessThanOrEqual(1.5 * (small?.rows ?? 0));
        expect(large?.buffers).toBeLessThanOrEqual(1.5 * (small?.buffers ?? 0));
        // A read of the whole table for each file or each page also has the same ratio at the two sizes.
        for (const { rows, buffers } of work) {
            expect(rows).toBeLessThanOrEqual(3);
            expect(buffers).toBeLessThanOrEqual(10);
        }
    }, 120_000);
});
