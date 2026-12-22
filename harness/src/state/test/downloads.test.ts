/**
 * The download ledger (`cortex_downloads`): the writes, the lookup of a complete request, and the read of the sources,
 * all against the records of the staged files that the rows hang off.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool, PoolClient } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { DownloadSource } from "../../downloads/source.js";
import { upsertAnalysis } from "../analyses.js";
import { findDownload, readDownloadSources, writeDownloads, type DownloadRow } from "../downloads.js";
import {
    clearIndexRootFileHashes,
    deleteIndexRootFiles,
    deleteIndexRootFilesOfIndexRoot,
    deleteIndexRootFilesOfIndexRoots,
    INDEX_ROOT_FILE_PAGE_PATHS,
    writeIndexRootFiles,
} from "../index-root-files.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("downloads"));
});

afterEach(async () => {
    await drop();
});

function hashOf(n: number): string {
    return n.toString(16).padStart(64, "0");
}

const URL_SOURCE: DownloadSource = { kind: "url", url: "https://ftp.ensembl.org/pub/x.fa.gz" };

/** Stage each file in its index root, with the hash of the row and a size of 10 bytes. */
async function stage(rows: readonly DownloadRow[]): Promise<void> {
    for (const indexRootId of new Set(rows.map((row) => row.indexRootId))) {
        const files = rows.filter((row) => row.indexRootId === indexRootId);
        (
            await writeIndexRootFiles(
                pool,
                indexRootId,
                files.map((row) => ({ path: row.path, versionTag: "v1", sizeBytes: 10, sha256: row.sha256 })),
            )
        )._unsafeUnwrap();
    }
}

/** The rows of one request in `s1`, one for each path. */
function request(paths: readonly string[], over: Partial<DownloadRow> = {}): DownloadRow[] {
    return paths.map((path, i) => ({
        indexRootId: "s1",
        path,
        sha256: hashOf(i + 1),
        requestKey: "url:x",
        requestPath: "downloads/x",
        requestFiles: paths.length,
        source: URL_SOURCE,
        analysisId: "a1",
        ...over,
    }));
}

async function download(rows: readonly DownloadRow[]): Promise<void> {
    await stage(rows);
    (await writeDownloads(pool, rows))._unsafeUnwrap();
}

async function ledgerPaths(): Promise<string[]> {
    const { rows } = await pool.query<{ path: string }>("SELECT path FROM cortex_downloads ORDER BY index_root_id, path");
    return rows.map((row) => row.path);
}

async function write(rows: readonly DownloadRow[]): Promise<void> {
    (await writeDownloads(pool, rows))._unsafeUnwrap();
}

async function removeRecord(path: string): Promise<void> {
    (await deleteIndexRootFiles(pool, "s1", [path]))._unsafeUnwrap();
}

const PATHS = ["downloads/x/a.csv", "downloads/x/b.csv", "downloads/x/c.csv"] as const;

const GATE_KEY = 918_273;

/** Resolve when `count` backends wait for the backend `pid`, directly or through each other. */
async function blockedBehind(pid: number, count: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    for (;;) {
        const { rows: chain } = await pool.query<{ count: number }>(
            `WITH RECURSIVE chain(pid) AS (
                 SELECT $1::int
                 UNION
                 SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
             )
             SELECT count(*)::int - 1 AS count FROM chain`,
            [pid],
        );
        const waiting = chain[0]?.count ?? 0;
        if (waiting === count) return;
        if (Date.now() > deadline) throw new Error(`${waiting} backends wait, not ${count}`);
        await sleep(10);
    }
}

/** A client in a transaction, with its backend, so that a test can see who waits for it. */
async function begin(): Promise<{ client: PoolClient; pid: number }> {
    const client = await pool.connect();
    await client.query("BEGIN");
    const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    return { client, pid: rows[0]?.pid ?? 0 };
}

/**
 * Hold each writer just after its delete, until `open`. `blocked` resolves when `count` backends wait for the gate,
 * directly or through each other, thus a test fixes the order of two writes that overlap.
 */
async function gateDeletes(): Promise<{ blocked: (count: number) => Promise<void>; open: () => Promise<void> }> {
    await pool.query(
        `CREATE FUNCTION wait_at_gate() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${GATE_KEY}); RETURN NULL; END $$`,
    );
    await pool.query("CREATE TRIGGER gate AFTER DELETE ON cortex_downloads FOR EACH STATEMENT EXECUTE FUNCTION wait_at_gate()");
    const gate = await pool.connect();
    const { rows } = await gate.query<{ pid: number }>("SELECT pg_backend_pid() AS pid, pg_advisory_lock($1)", [GATE_KEY]);
    return {
        blocked: (count) => blockedBehind(rows[0]?.pid ?? 0, count),
        open: async () => {
            await gate.query("SELECT pg_advisory_unlock($1)", [GATE_KEY]);
            gate.release();
        },
    };
}

/**
 * Stage the files one at a time, in the reverse of the path order, thus a scan of the table gives them in the other
 * order than the key does.
 */
async function stageReversed(rows: readonly DownloadRow[]): Promise<void> {
    for (const row of [...rows].reverse()) await stage([row]);
}

describe("the round trip of a source", () => {
    it.each<[string, DownloadSource]>([
        ["a URL", URL_SOURCE],
        ["a GEO Series", { kind: "geo", accession: "GSE1", url: "https://ftp.ncbi.nlm.nih.gov/geo/series/GSEnnn/GSE1/suppl/a.tar" }],
        ["a repository", { kind: "repository", host: "github.com", repository: "acme/tools", commit: "0".repeat(40), path: "rnaseq/a.R" }],
        ["a dataset", { kind: "dataset", name: "msigdb-hallmark-human", version: "2026.1", url: "https://example.org/h.gmt" }],
    ])("gives %s as it was written", async (_name, source) => {
        await download(request(["downloads/x/a.csv"], { source }));

        const read = (await readDownloadSources(pool, [{ indexRootId: "s1", path: "downloads/x/a.csv" }]))._unsafeUnwrap();

        const downloadedAt = read[0]?.downloadedAt ?? "";
        expect(read).toEqual([{ indexRootId: "s1", path: "downloads/x/a.csv", sha256: hashOf(1), sizeBytes: 10, source, downloadedAt }]);
        expect(Date.parse(downloadedAt)).not.toBeNaN();
    });

    it("reads the files of different index roots, and leaves out a file with no row", async () => {
        await download(request(["a.csv"]));
        await download(request(["a.csv"], { indexRootId: "s2", requestKey: "url:y" }));

        const read = (
            await readDownloadSources(pool, [
                { indexRootId: "s1", path: "a.csv" },
                { indexRootId: "s2", path: "a.csv" },
                { indexRootId: "s2", path: "a.csv" },
                { indexRootId: "s1", path: "mine.csv" },
            ])
        )._unsafeUnwrap();

        expect(read.map((file) => `${file.indexRootId}/${file.path}`).sort()).toEqual(["s1/a.csv", "s2/a.csv"]);
    });

    it("reads in one statement for each page", async () => {
        const counted = countingQuerier(pool);
        const keys = Array.from({ length: INDEX_ROOT_FILE_PAGE_PATHS + 1 }, (_, i) => ({ indexRootId: "s1", path: `f${i}` }));

        (await readDownloadSources(counted.querier, keys))._unsafeUnwrap();

        expect(counted.calls()).toBe(2);
    });
});

describe("a complete request", () => {
    it("gives its count, its bytes, and its first paths in the order of the key", async () => {
        await download(request([...PATHS].reverse()));

        const found = (await findDownload(pool, ["s1"], "url:x", 2))._unsafeUnwrap();

        expect(found).toEqual({ indexRootId: "s1", requestPath: "downloads/x", files: 3, bytes: 30, paths: PATHS.slice(0, 2) });
    });

    it("is not found for another key, or in an index root outside the list", async () => {
        await download(request(PATHS));

        expect((await findDownload(pool, ["s1"], "url:other", 10))._unsafeUnwrap()).toBeNull();
        expect((await findDownload(pool, ["s2"], "url:x", 10))._unsafeUnwrap()).toBeNull();
        expect((await findDownload(pool, [], "url:x", 10))._unsafeUnwrap()).toBeNull();
    });

    it("is not complete when a file of it was deleted", async () => {
        await download(request(PATHS));
        (await deleteIndexRootFiles(pool, "s1", [PATHS[1]]))._unsafeUnwrap();

        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()).toBeNull();
    });

    it("is not complete when the hash of a file changed or went, and that file has no source", async () => {
        await download(request(PATHS));
        const [first, second] = PATHS;
        (await writeIndexRootFiles(pool, "s1", [{ path: first, versionTag: "v2", sizeBytes: 10, sha256: hashOf(99) }]))._unsafeUnwrap();

        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()).toBeNull();
        expect((await readDownloadSources(pool, [{ indexRootId: "s1", path: first }]))._unsafeUnwrap()).toEqual([]);

        (await writeIndexRootFiles(pool, "s1", [{ path: first, versionTag: "v1", sizeBytes: 10, sha256: hashOf(1) }]))._unsafeUnwrap();
        (await clearIndexRootFileHashes(pool, "s1", [second]))._unsafeUnwrap();

        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()).toBeNull();
    });

    it("is the one of the first index root of the list", async () => {
        await download(request(PATHS));
        await download(request(PATHS, { indexRootId: "s2" }));

        expect((await findDownload(pool, ["s2", "s1"], "url:x", 1))._unsafeUnwrap()?.indexRootId).toBe("s2");
        expect((await findDownload(pool, ["s1", "s2"], "url:x", 1))._unsafeUnwrap()?.indexRootId).toBe("s1");
    });

    it("is found beside an earlier download of the same request to another folder", async () => {
        await download(request(["old/a.csv", "old/b.csv"], { requestPath: "old" }));
        await download(request(["new/a.csv", "new/b.csv"], { requestPath: "new" }));

        const found = (await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap();

        expect(found).toMatchObject({ requestPath: "new", files: 2 });
    });

    it("takes a request key that is longer than a btree entry", async () => {
        // Random text, because a btree compresses a repeated one and then takes it.
        const requestKey = Array.from({ length: 400 }, () => crypto.randomUUID()).join(" ");
        await download(request(["a.csv"], { requestKey }));

        expect((await findDownload(pool, ["s1"], requestKey, 10))._unsafeUnwrap()?.files).toBe(1);
    });
});

describe("the life of a row", () => {
    it("goes with the record of its file", async () => {
        await download(request(PATHS));
        (await deleteIndexRootFiles(pool, "s1", [PATHS[0]]))._unsafeUnwrap();

        expect(await ledgerPaths()).toEqual(PATHS.slice(1));

        (await deleteIndexRootFilesOfIndexRoot(pool, "s1"))._unsafeUnwrap();

        expect(await ledgerPaths()).toEqual([]);
    });

    it("stays when the row of the analysis goes", async () => {
        (await upsertAnalysis(pool, "a1", null))._unsafeUnwrap();
        await download(request(PATHS));

        const { rowCount } = await pool.query("DELETE FROM cortex_analysis_state WHERE analysis_id = 'a1'");

        expect(rowCount).toBe(1);
        expect(await ledgerPaths()).toEqual([...PATHS]);
    });

    it("is not written for a file with no record, and the other rows of the batch go in", async () => {
        const rows = request(PATHS);
        await stage(rows.slice(0, 2));

        (await writeDownloads(pool, rows))._unsafeUnwrap();

        expect(await ledgerPaths()).toEqual(PATHS.slice(0, 2));
        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()).toBeNull();
    });

    it("goes when a later download of its request does not name its file", async () => {
        const [first, second, third] = PATHS;
        await download(request([first, second]));
        await download(request([first, third]));

        expect(await ledgerPaths()).toEqual([first, third]);
        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()).toMatchObject({ files: 2, paths: [first, third] });

        (await deleteIndexRootFiles(pool, "s1", [third]))._unsafeUnwrap();

        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()).toBeNull();
    });

    it("is replaced by a later write of its file, and a batch keeps the last entry of a file", async () => {
        await download(request(["a.csv"]));
        const later: DownloadSource = { kind: "url", url: "https://zenodo.org/a.csv" };
        const [row] = request(["a.csv"], { source: later, requestKey: "url:y", analysisId: "a2" });
        if (row === undefined) throw new Error("the request has one row");

        (await writeDownloads(pool, [{ ...row, requestKey: "url:lost" }, row]))._unsafeUnwrap();

        const { rows } = await pool.query<{ request_key: string; analysis_id: string; source: DownloadSource }>(
            "SELECT request_key, analysis_id, source FROM cortex_downloads",
        );
        expect(rows).toEqual([{ request_key: "url:y", analysis_id: "a2", source: later }]);
    });

    it("keeps the old rows of its request when the insert of a later write fails", async () => {
        await download(request(PATHS));

        const written = await writeDownloads(
            pool,
            request(PATHS).map((row) => ({ ...row, sha256: "A".repeat(64) })),
        );

        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_downloads_sha256_check" });
        expect(await ledgerPaths()).toEqual([...PATHS]);
        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()?.files).toBe(3);
    });

    it("holds the rows of exactly one of two writes of a request that overlap", async () => {
        const [first, second, third] = PATHS;
        const pair = request([first, second]);
        const single = request([third]);
        await stage([...pair, ...single]);
        const gate = await gateDeletes();

        const writes = Promise.all([write(pair), write(single)]);
        try {
            await gate.blocked(2);
        } finally {
            await gate.open();
        }
        await writes;

        const either: string[][] = [[first, second], [third]];
        expect(either).toContainEqual(await ledgerPaths());
        expect((await findDownload(pool, ["s1"], "url:x", 10))._unsafeUnwrap()).not.toBeNull();
    });

    it("takes two writes that overlap, each of a file of the request of the other", async () => {
        const [first, second] = PATHS;
        await download(request([first], { requestKey: "url:left" }));
        await download(request([second], { requestKey: "url:right" }));
        await stage(request([first, second]));
        const gate = await gateDeletes();

        const writes = Promise.all([
            write(request([second], { requestKey: "url:left", sha256: hashOf(2) })),
            write(request([first], { requestKey: "url:right" })),
        ]);
        try {
            await gate.blocked(2);
        } finally {
            await gate.open();
        }

        await writes;
        expect(await ledgerPaths()).toEqual([first, second]);
    });

    it("does not deadlock with a delete of the record of a file of its batch", async () => {
        await download(request(PATHS));
        const gate = await gateDeletes();

        const written = write(request(PATHS));
        let removal: Promise<void> | undefined;
        try {
            await gate.blocked(1);
            removal = removeRecord(PATHS[0]);
            await gate.blocked(2);
        } finally {
            await gate.open();
        }

        await Promise.all([written, removal]);
        expect(await ledgerPaths()).toEqual(PATHS.slice(1));
    });

    it("does not deadlock with a delete of the records of files that only the old request has", async () => {
        const [first, second, third] = PATHS;
        await download(request(PATHS));
        // The row of the first path goes to the end of the ledger, thus the ledger and the key of the records differ in order.
        await pool.query("WITH gone AS (DELETE FROM cortex_downloads WHERE path = $1 RETURNING *) INSERT INTO cortex_downloads SELECT * FROM gone", [first]);
        const holder = await begin();
        await holder.client.query("SELECT 1 FROM cortex_downloads WHERE path = $1 FOR UPDATE", [second]);

        const written = write(request([third], { sha256: hashOf(3) }));
        let removal: Promise<unknown> | undefined;
        try {
            await blockedBehind(holder.pid, 1);
            removal = (async () => (await deleteIndexRootFiles(pool, "s1", [first, second]))._unsafeUnwrap())();
            await blockedBehind(holder.pid, 2);
        } finally {
            await holder.client.query("ROLLBACK");
            holder.client.release();
        }

        await Promise.all([written, removal]);
        expect(await ledgerPaths()).toEqual([third]);
    });

    it("does not deadlock with a transaction that deletes such records in more than one statement", async () => {
        const [first, second, third] = PATHS;
        await download(request(PATHS));
        const remover = await begin();
        let written: Promise<void> | undefined;
        try {
            (await deleteIndexRootFiles(remover.client, "s1", [second]))._unsafeUnwrap();
            written = write(request([third], { sha256: hashOf(3) }));
            // The handler is set before the await below, or a deadlock that ends the write is an unhandled rejection.
            written.catch(() => {});
            await blockedBehind(remover.pid, 1);
            (await deleteIndexRootFiles(remover.client, "s1", [first]))._unsafeUnwrap();
            await remover.client.query("COMMIT");
        } finally {
            await remover.client.query("ROLLBACK");
            remover.client.release();
        }

        await written;
        expect(await ledgerPaths()).toEqual([third]);
    });

    it.each<[string, () => PromiseLike<unknown>]>([
        ["one index root", async () => (await deleteIndexRootFilesOfIndexRoot(pool, "s1"))._unsafeUnwrap()],
        ["a set of index roots", async () => (await deleteIndexRootFilesOfIndexRoots(pool, ["s1"]))._unsafeUnwrap()],
    ])("does not deadlock with a delete of each record of %s", async (_name, remove) => {
        const rows = request(PATHS.slice(0, 2));
        await stageReversed(rows);
        const holder = await begin();
        await holder.client.query("SELECT 1 FROM cortex_index_root_files WHERE path = $1 FOR UPDATE", [PATHS[0]]);

        const written = write(rows);
        let removal: PromiseLike<unknown> | undefined;
        try {
            await blockedBehind(holder.pid, 1);
            removal = remove();
            await blockedBehind(holder.pid, 2);
        } finally {
            await holder.client.query("ROLLBACK");
            holder.client.release();
        }

        await Promise.all([written, removal]);
        expect(await ledgerPaths()).toEqual([]);
    });

    it("refuses a hash that is not 64 lowercase hex digits", async () => {
        const rows = request(["a.csv"]);
        await stage(rows);

        const written = await writeDownloads(
            pool,
            rows.map((row) => ({ ...row, sha256: "A".repeat(64) })),
        );

        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_downloads_sha256_check" });
    });
});
