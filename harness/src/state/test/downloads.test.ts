/**
 * The download ledger (`cortex_downloads`): the writes, the newest complete request of each index root, the rows of a
 * set of files with their versions, and the life of a row.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool, PoolClient } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { DownloadSource } from "../../downloads/source.js";
import { upsertAnalysis } from "../analyses.js";
import type { Querier } from "../db.js";
import { deleteDownloads, findDownloads, readDownloadPage, readDownloadSources, writeDownloads, type DownloadRow } from "../downloads.js";
import { deleteIndexRootProfiles } from "../index-root-profiles.js";
import { upsertListedItems } from "../items.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("downloads"));
});

afterEach(async () => {
    await drop();
});

const URL_SOURCE: DownloadSource = { kind: "url", url: "https://ftp.ensembl.org/pub/x.fa.gz" };

/** The rows of one request in `s1`, one for each path, at the version `v1`. */
function request(paths: readonly string[], over: Partial<DownloadRow> = {}): DownloadRow[] {
    return paths.map((path) => ({
        indexRootId: "s1",
        path,
        version: "v1",
        sizeBytes: 10,
        requestKey: "url:x",
        requestPath: "downloads/x",
        requestFiles: paths.length,
        source: URL_SOURCE,
        analysisId: "a1",
        reason: "Validate the basal signature in an independent cohort",
        ...over,
    }));
}

async function write(rows: readonly DownloadRow[]): Promise<void> {
    (await writeDownloads(pool, rows))._unsafeUnwrap();
}

async function ledgerPaths(): Promise<string[]> {
    const { rows } = await pool.query<{ path: string }>("SELECT path FROM cortex_downloads ORDER BY index_root_id, path");
    return rows.map((row) => row.path);
}

const PATHS = ["downloads/x/a.csv", "downloads/x/b.csv", "downloads/x/c.csv"] as const;

/** The newest complete request of `s1` for the key of {@link request}. */
async function found(indexRootIds: readonly string[] = ["s1"]): Promise<Awaited<ReturnType<typeof findDownloads>>> {
    return findDownloads(pool, indexRootIds, "url:x");
}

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

describe("the round trip of a source", () => {
    it.each<[string, DownloadSource]>([
        ["a URL", URL_SOURCE],
        ["a GEO Series", { kind: "geo", accession: "GSE1", url: "https://ftp.ncbi.nlm.nih.gov/geo/series/GSEnnn/GSE1/suppl/a.tar" }],
        ["a repository", { kind: "repository", host: "github.com", repository: "acme/tools", commit: "0".repeat(40), path: "rnaseq/a.R" }],
        ["a dataset", { kind: "dataset", name: "msigdb-hallmark-human", version: "2026.1", url: "https://example.org/h.gmt" }],
    ])("gives %s as it was written", async (_name, source) => {
        const reason = "Test the signature in a second cohort";
        await write(request(["downloads/x/a.csv"], { source, reason }));

        const read = (await readDownloadSources(pool, [{ indexRootId: "s1", path: "downloads/x/a.csv" }]))._unsafeUnwrap();

        const downloadedAt = read[0]?.downloadedAt ?? "";
        expect(read).toEqual([{ indexRootId: "s1", path: "downloads/x/a.csv", version: "v1", sizeBytes: 10, source, downloadedAt, reason }]);
        expect(Date.parse(downloadedAt)).not.toBeNaN();
    });

    it("gives no row for a file that the ledger does not have, also for the path of a row in another index root", async () => {
        await write(request(["a.csv"]));

        const read = await readDownloadSources(pool, [
            { indexRootId: "s1", path: "a.csv" },
            { indexRootId: "s1", path: "mine.csv" },
            { indexRootId: "s2", path: "a.csv" },
        ]);

        expect(read._unsafeUnwrap().map((file) => `${file.indexRootId}/${file.path}`)).toEqual(["s1/a.csv"]);
    });

    it("gives the row with its own version and size when the file has another version now", async () => {
        await write(request(["a.csv"]));
        // The file has the version `v2` now. The read takes no version, thus the caller sees that the two differ.
        const now = { indexRootId: "s1", path: "a.csv", version: "v2" };

        const read = (await readDownloadSources(pool, [now]))._unsafeUnwrap();

        expect(read.map((file) => [file.path, file.version, file.sizeBytes])).toEqual([["a.csv", "v1", 10]]);
    });

    it("gives one row for a file that the list names two times", async () => {
        await write(request(["a.csv"]));

        const read = await readDownloadSources(pool, [
            { indexRootId: "s1", path: "a.csv" },
            { indexRootId: "s1", path: "a.csv" },
        ]);

        expect(read._unsafeUnwrap()).toHaveLength(1);
    });

    it("refuses an empty reason", async () => {
        const written = await writeDownloads(pool, request(["a.csv"], { reason: "" }));

        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_downloads_reason_check" });
    });

    it("gives no reason for a row that has none", async () => {
        await write(request(["a.csv"]));
        await pool.query("UPDATE cortex_downloads SET reason = NULL");

        const read = (await readDownloadSources(pool, [{ indexRootId: "s1", path: "a.csv" }]))._unsafeUnwrap();

        expect(read.map((file) => file.reason)).toEqual([null]);
    });

    it("reads in one statement for each page of files", async () => {
        const counted = countingQuerier(pool);
        const files = Array.from({ length: 1001 }, (_, i) => ({ indexRootId: "s1", path: `f${i}` }));

        (await readDownloadSources(counted.querier, [...files, ...files]))._unsafeUnwrap();

        expect(counted.calls()).toBe(2);
    });
});

describe("a complete request", () => {
    it("gives each file with its version and its size, in the order of the paths", async () => {
        await write(request([...PATHS].reverse()));

        expect((await found())._unsafeUnwrap()).toEqual([
            { indexRootId: "s1", requestPath: "downloads/x", files: PATHS.map((path) => ({ path, version: "v1", sizeBytes: 10 })) },
        ]);
    });

    it("is not found for another key, or in an index root outside the list", async () => {
        await write(request(PATHS));

        expect((await findDownloads(pool, ["s1"], "url:other"))._unsafeUnwrap()).toEqual([]);
        expect((await found(["s2"]))._unsafeUnwrap()).toEqual([]);
        expect((await found([]))._unsafeUnwrap()).toEqual([]);
    });

    it("is not complete when a row of it went", async () => {
        await write(request(PATHS));

        expect((await deleteDownloads(pool, "s1", [PATHS[1]], "infinity"))._unsafeUnwrap()).toBe(1);

        expect((await found())._unsafeUnwrap()).toEqual([]);
    });

    it("is not given in part when a row of it goes between the choice and the read of its files", async () => {
        await write(request(PATHS));
        let calls = 0;
        // Each statement goes to the pool. After the first one, a row of the chosen request goes.
        const deleting: Querier = {
            query: async (...args) => {
                const answer = await pool.query(...args);
                calls += 1;
                if (calls === 1) await pool.query("DELETE FROM cortex_downloads WHERE path = $1", [PATHS[1]]);
                return answer;
            },
        };

        expect((await findDownloads(deleting, ["s1"], "url:x"))._unsafeUnwrap()).toEqual([]);
    });

    it("is one of each index root, in the order of the list", async () => {
        await write(request(PATHS));
        await write(request(PATHS, { indexRootId: "s2" }));

        expect((await found(["s2", "s1"]))._unsafeUnwrap().map((download) => download.indexRootId)).toEqual(["s2", "s1"]);
        expect((await found(["s1", "s2"]))._unsafeUnwrap().map((download) => download.indexRootId)).toEqual(["s1", "s2"]);
    });

    it("is the newest complete one of an index root", async () => {
        await write(request(["old/a.csv", "old/b.csv"], { requestPath: "old" }));
        await write(request(["new/a.csv", "new/b.csv"], { requestPath: "new" }));

        expect((await found())._unsafeUnwrap().map((download) => download.requestPath)).toEqual(["new"]);
    });

    it("pages the files of a large request, and takes a request key that is longer than a btree entry", async () => {
        // Random text, because a btree compresses a repeated one and then takes it.
        const requestKey = Array.from({ length: 400 }, () => crypto.randomUUID()).join(" ");
        const paths = Array.from({ length: 2500 }, (_, i) => `g/f${String(i).padStart(4, "0")}`);
        await write(request(paths, { requestKey, requestPath: "g" }));
        const counted = countingQuerier(pool);

        const [download] = (await findDownloads(counted.querier, ["s1"], requestKey))._unsafeUnwrap();

        expect(download?.files.length).toBe(2500);
        expect(download?.files.map((file) => file.path)).toEqual(paths);
        expect(counted.calls()).toBe(4);
    });

    it("reads the ledger in pages by the path, for a sync", async () => {
        const paths = Array.from({ length: 1001 }, (_, i) => `f${String(i).padStart(4, "0")}`);
        await write(request(paths));

        const first = (await readDownloadPage(pool, "s1", null))._unsafeUnwrap();
        const second = (await readDownloadPage(pool, "s1", first.at(-1)?.path ?? null))._unsafeUnwrap();

        expect(first.length).toBe(1000);
        expect(first[0]).toEqual({ path: "f0000", version: "v1" });
        expect(second).toEqual([{ path: "f1000", version: "v1" }]);
    });
});

describe("the life of a row", () => {
    it("makes the profile row of an index root that has none", async () => {
        await write(request(PATHS));

        expect((await pool.query("SELECT index_root_id, status FROM cortex_index_root_profiles")).rows).toEqual([{ index_root_id: "s1", status: "pending" }]);
    });

    it("goes with the profile of its index root", async () => {
        await write(request(PATHS));
        await write(request(PATHS, { indexRootId: "s2" }));

        (await deleteIndexRootProfiles(pool, ["s1"]))._unsafeUnwrap();

        expect((await pool.query("SELECT DISTINCT index_root_id FROM cortex_downloads")).rows).toEqual([{ index_root_id: "s2" }]);
    });

    it("has no item as its parent: it stays when a sync records its folder as one dataset", async () => {
        await write(request(PATHS));

        (
            await upsertListedItems(pool, { kind: "index_root", indexRootId: "s1" }, [
                {
                    path: "downloads/x",
                    sizeBytes: 30,
                    format: null,
                    columns: null,
                    version: "d",
                    modifiedAt: "2026-12-01T00:00:00.000Z",
                    fileKey: null,
                    kind: "dataset",
                    dataset: "10x",
                    members: 3,
                },
            ])
        )._unsafeUnwrap();

        expect(await ledgerPaths()).toEqual([...PATHS]);
        expect((await found())._unsafeUnwrap()).toHaveLength(1);
    });

    it("stays when the row of the analysis goes", async () => {
        (await upsertAnalysis(pool, "a1"))._unsafeUnwrap();
        await write(request(PATHS));

        await pool.query("DELETE FROM cortex_analysis_state WHERE analysis_id = 'a1'");

        expect(await ledgerPaths()).toEqual([...PATHS]);
    });

    it("is not written for a path that breaks the rule, and the other rows of the batch go in", async () => {
        await write(request([PATHS[0], "../escape"]));

        expect(await ledgerPaths()).toEqual([PATHS[0]]);
        expect((await found())._unsafeUnwrap()).toEqual([]);
    });

    it("goes when a later download of its request does not name its file", async () => {
        const [first, second, third] = PATHS;
        await write(request([first, second]));
        await write(request([first, third]));

        expect(await ledgerPaths()).toEqual([first, third]);
    });

    it("is replaced by a later write of its file, and a batch keeps the last entry of a file", async () => {
        await write(request(["a.csv"]));
        const later: DownloadSource = { kind: "url", url: "https://zenodo.org/a.csv" };
        const [row] = request(["a.csv"], { source: later, requestKey: "url:y", analysisId: "a2", version: "v2", reason: "Find the orthologs" });
        if (row === undefined) throw new Error("the request has one row");

        await write([{ ...row, requestKey: "url:lost" }, row]);

        const { rows } = await pool.query("SELECT request_key, analysis_id, version, source, reason FROM cortex_downloads");
        expect(rows).toEqual([{ request_key: "url:y", analysis_id: "a2", version: "v2", source: later, reason: "Find the orthologs" }]);
    });

    it("keeps the old rows of its request when the insert of a later write fails", async () => {
        await write(request(PATHS));

        const written = await writeDownloads(
            pool,
            request(PATHS).map((row) => ({ ...row, version: "" })),
        );

        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_downloads_version_check" });
        expect(await ledgerPaths()).toEqual([...PATHS]);
    });

    it("holds the rows of exactly one of two writes of a request that overlap", async () => {
        const [first, second, third] = PATHS;
        await write(request([first]));
        const gate = await gateDeletes();

        const writes = Promise.all([write(request([first, second])), write(request([third]))]);
        try {
            await gate.blocked(2);
        } finally {
            await gate.open();
        }
        await writes;

        const either: string[][] = [[first, second], [third]];
        expect(either).toContainEqual(await ledgerPaths());
    });

    it("does not deadlock with a removal of its index root", async () => {
        await write(request(PATHS));
        const gate = await gateDeletes();

        const written = write(request(PATHS));
        let removal: Promise<unknown> | undefined;
        try {
            await gate.blocked(1);
            removal = (async () => (await deleteIndexRootProfiles(pool, ["s1"]))._unsafeUnwrap())();
            await gate.blocked(2);
        } finally {
            await gate.open();
        }

        await Promise.all([written, removal]);
        expect(await ledgerPaths()).toEqual([]);
    });

    it("does not deadlock with a delete of a sync of files of its request", async () => {
        const [first, second, third] = PATHS;
        await write(request(PATHS));
        const holder = await begin();
        await holder.client.query("SELECT 1 FROM cortex_downloads WHERE path = $1 FOR UPDATE", [second]);

        const written = write(request([third]));
        let removal: Promise<unknown> | undefined;
        try {
            await blockedBehind(holder.pid, 1);
            removal = (async () => (await deleteDownloads(pool, "s1", [first, second], "infinity"))._unsafeUnwrap())();
            await blockedBehind(holder.pid, 2);
        } finally {
            await holder.client.query("COMMIT");
            holder.client.release();
        }

        await Promise.all([written, removal]);
        expect(await ledgerPaths()).toEqual([third]);
    });
});
