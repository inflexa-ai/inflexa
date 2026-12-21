/**
 * The download ledger (`cortex_downloads`): the writes, the lookup of a complete request, and the read of the sources,
 * all against the records of the staged files that the rows hang off.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { DownloadSource } from "../../downloads/source.js";
import { upsertAnalysis } from "../analyses.js";
import { findDownload, readDownloadSources, writeDownloads, type DownloadRow } from "../downloads.js";
import {
    clearIndexRootFileHashes,
    deleteIndexRootFiles,
    deleteIndexRootFilesOfIndexRoot,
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

const PATHS = ["downloads/x/a.csv", "downloads/x/b.csv", "downloads/x/c.csv"] as const;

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
        expect(read).toEqual([{ indexRootId: "s1", path: "downloads/x/a.csv", sha256: hashOf(1), source, downloadedAt }]);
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
