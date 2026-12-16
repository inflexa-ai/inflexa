/**
 * The records of the staged files of a source (`cortex_source_files`, contract H6): the checks of the table, the
 * writes in the transaction of a caller, the read in pages, the read of the reconcile of a step, which compares
 * the staged time with the start of the step on the database clock, and the pages and the deletes of a sweep.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";
import { z } from "zod";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { insertStepExecution, seedStepExecutions } from "../step-executions.js";
import {
    clearSourceFileHashes,
    deleteSourceFiles,
    deleteSourceFilesOfSource,
    deleteSourceFilesOfSources,
    listStoredSourceIds,
    readSourceFilePage,
    readSourceFiles,
    readSourceFilesStagedBefore,
    SOURCE_FILE_PAGE_PATHS,
    STORED_SOURCE_ID_PAGE_MAX,
    summarizeSourceFiles,
    writeSourceFiles,
    type StagedFile,
} from "../source-files.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("source-files"));
});

afterEach(async () => {
    await drop();
});

function hashOf(n: number): string {
    return n.toString(16).padStart(64, "0");
}

function file(path: string, n = 1): StagedFile {
    return { path, versionTag: `v${n}`, sizeBytes: 100 * n, sha256: hashOf(n) };
}

/** The keys of the files of the source `s1` at the paths. */
function inS1(...paths: string[]): { sourceId: string; path: string }[] {
    return paths.map((path) => ({ sourceId: "s1", path }));
}

function byteOrder(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

async function insertProfiles(sourceIds: readonly string[]): Promise<void> {
    await pool.query({
        text: "INSERT INTO cortex_source_profiles (source_id, status) SELECT unnest($1::text[]), 'pending'",
        values: [sourceIds],
    });
}

async function paths(sourceId: string): Promise<string[]> {
    const { rows } = await pool.query<{ path: string }>({
        text: "SELECT path FROM cortex_source_files WHERE source_id = $1 ORDER BY path",
        values: [sourceId],
    });
    return rows.map((row) => row.path);
}

describe("the checks of the records", () => {
    it.each([
        ["a/../b", "a parent segment"],
        ["..", "a parent path"],
        ["./a", "a current segment"],
        ["/a", "an absolute path"],
        ["a//b", "an empty segment"],
        ["a/", "a trailing slash"],
        ["", "an empty path"],
        ["a\u202Eb.csv", "a bidi override"],
        ["a\u2066b", "a bidi isolate"],
        ["a\u200Fb", "a right-to-left mark"],
        ["a\u061Cb", "an Arabic letter mark"],
        ["a\u2028b", "a line separator"],
        ["a\u2029b", "a paragraph separator"],
        ["\uFEFFa", "a byte order mark"],
        ["a\tb", "a control character"],
        ["a\u0085b", "a C1 control character"],
        ["a\\b", "a backslash"],
        ["\u00E9".repeat(512) + "x", "more than 1024 bytes"],
    ])("refuses the path %p (%s)", async (path) => {
        const written = await writeSourceFiles(pool, "s1", [file(path)]);
        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_source_files_path_check" });
    });

    it("takes a path of exactly 1024 bytes, a name that starts with a dot, and characters outside ASCII", async () => {
        const accepted = ["\u00E9".repeat(512), "dir/.hidden", "..data/x", "\u6570\u636E/\u6837\u672C 1.tsv", "emoji/\u{1F9EC}.csv"];
        (
            await writeSourceFiles(
                pool,
                "s1",
                accepted.map((path) => file(path)),
            )
        )._unsafeUnwrap();
        expect(await paths("s1")).toEqual([...accepted].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    });

    it.each([[".."], ["project"], ["a/b"], [""]])("refuses the source id %p", async (sourceId) => {
        const written = await writeSourceFiles(pool, sourceId, [file("a.csv")]);
        expect(written._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_source_files_source_id_check" });
    });

    it("refuses a hash with no staged time, a staged time with no hash, a hash that is not lowercase hex, and a negative size", async () => {
        const insert = (values: string): Promise<unknown> =>
            pool.query(`INSERT INTO cortex_source_files (source_id, path, version_tag, size_bytes, sha256, staged_at) VALUES ${values}`);
        await expect(insert(`('s1', 'a', 'v1', 1, '${hashOf(1)}', NULL)`)).rejects.toMatchObject({ constraint: "cortex_source_files_staged_check" });
        await expect(insert("('s1', 'a', 'v1', 1, NULL, now())")).rejects.toMatchObject({ constraint: "cortex_source_files_staged_check" });
        await expect(insert(`('s1', 'a', 'v1', 1, '${hashOf(1).toUpperCase().replace("0", "A")}', now())`)).rejects.toMatchObject({
            constraint: "cortex_source_files_sha256_check",
        });
        await expect(insert(`('s1', 'a', 'v1', -1, '${hashOf(1)}', now())`)).rejects.toMatchObject({ constraint: "cortex_source_files_size_check" });
    });
});

describe("the writes of an embedder", () => {
    it("writes a record with its staged time, and a second write of the path replaces its values", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv", 1)]))._unsafeUnwrap();
        const [first] = (await readSourceFiles(pool, "s1", ["a.csv"]))._unsafeUnwrap();
        // The staged time has the resolution of a millisecond, thus the second write waits for the next one.
        await Bun.sleep(5);
        (await writeSourceFiles(pool, "s1", [file("a.csv", 2), file("b.csv", 3), file("b.csv", 4)]))._unsafeUnwrap();

        const records = (await readSourceFiles(pool, "s1", ["a.csv", "b.csv"]))._unsafeUnwrap().sort((a, b) => a.path.localeCompare(b.path));
        expect(records.map(({ stagedAt: _stagedAt, ...rest }) => rest)).toEqual([
            { path: "a.csv", versionTag: "v2", sizeBytes: 200, sha256: hashOf(2) },
            { path: "b.csv", versionTag: "v4", sizeBytes: 400, sha256: hashOf(4) },
        ]);
        const stagedAt = records[0]?.stagedAt ?? "";
        expect(new Date(stagedAt).toISOString()).toBe(stagedAt);
        expect(stagedAt > (first?.stagedAt ?? "")).toBe(true);
    });

    it("clears the hash and the staged time of a set of paths, and keeps the version tag and the size", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv", 1), file("b.csv", 2)]))._unsafeUnwrap();

        (await clearSourceFileHashes(pool, "s1", ["a.csv"]))._unsafeUnwrap();

        const records = (await readSourceFiles(pool, "s1", ["a.csv", "b.csv"]))._unsafeUnwrap().sort((a, b) => a.path.localeCompare(b.path));
        expect(records.map((record) => [record.path, record.versionTag, record.sizeBytes, record.sha256, record.stagedAt === null])).toEqual([
            ["a.csv", "v1", 100, null, true],
            ["b.csv", "v2", 200, hashOf(2), false],
        ]);
    });

    it("deletes a set of paths, and each record of a source, and leaves the records of another source", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv"), file("b.csv"), file("c.csv")]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s2", [file("a.csv")]))._unsafeUnwrap();

        (await deleteSourceFiles(pool, "s1", ["a.csv", "c.csv", "missing.csv"]))._unsafeUnwrap();
        expect(await paths("s1")).toEqual(["b.csv"]);

        expect((await deleteSourceFilesOfSource(pool, "s1"))._unsafeUnwrap()).toBe(1);
        expect(await paths("s1")).toEqual([]);
        expect(await paths("s2")).toEqual(["a.csv"]);
    });

    it("rolls back a write and a clear with the transaction of the caller", async () => {
        (await writeSourceFiles(pool, "s1", [file("kept.csv", 1)]))._unsafeUnwrap();
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            (await writeSourceFiles(client, "s1", [file("new.csv", 2)]))._unsafeUnwrap();
            (await clearSourceFileHashes(client, "s1", ["kept.csv"]))._unsafeUnwrap();
            expect((await readSourceFiles(client, "s1", ["new.csv"]))._unsafeUnwrap()).toHaveLength(1);
            await client.query("ROLLBACK");
        } finally {
            client.release();
        }

        expect(await paths("s1")).toEqual(["kept.csv"]);
        expect((await readSourceFiles(pool, "s1", ["kept.csv"]))._unsafeUnwrap()[0]?.sha256).toBe(hashOf(1));
    });
});

describe("the reads in pages", () => {
    it("reads more than one page of paths, with the hash, the size, and the staged time of each", async () => {
        const count = SOURCE_FILE_PAGE_PATHS * 2 + 500;
        const staged = Array.from({ length: count }, (_, index) => file(`dir/${String(index).padStart(5, "0")}.csv`, index + 1));
        (await writeSourceFiles(pool, "s1", staged))._unsafeUnwrap();

        const asked = [...staged.map((each) => each.path), "dir/missing.csv"];
        const records = (await readSourceFiles(pool, "s1", asked))._unsafeUnwrap();

        expect(records).toHaveLength(count);
        const byPath = new Map(records.map((record) => [record.path, record]));
        expect(byPath.get("dir/02499.csv")).toMatchObject({ sizeBytes: 250_000, sha256: hashOf(2500), versionTag: "v2500" });
        expect(records.every((record) => record.stagedAt !== null)).toBe(true);
    });

    it("gives to the reconcile the records staged before the start of a step, on the database clock", async () => {
        (await writeSourceFiles(pool, "s1", [file("before.csv", 1), file("cleared.csv", 2)]))._unsafeUnwrap();
        (await clearSourceFileHashes(pool, "s1", ["cleared.csv"]))._unsafeUnwrap();
        // The start of the step is cut to the millisecond, thus a stage in the same millisecond reads as later.
        await Bun.sleep(2);
        (await insertStepExecution(pool, { runId: "r1", stepId: "s1", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
        // The start of the step has a precision of one millisecond, thus a write in the same millisecond is not later.
        await Bun.sleep(2);
        (await writeSourceFiles(pool, "s1", [file("after.csv", 3)]))._unsafeUnwrap();

        const records = (
            await readSourceFilesStagedBefore(pool, inS1("before.csv", "cleared.csv", "after.csv", "missing.csv"), { runId: "r1", stepId: "s1" })
        )._unsafeUnwrap();

        expect(records).toEqual([{ sourceId: "s1", path: "before.csv", sizeBytes: 100, sha256: hashOf(1) }]);
    });

    it("drops a record that was staged again after the start of a step", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv", 1)]))._unsafeUnwrap();
        (await insertStepExecution(pool, { runId: "r1", stepId: "s1", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
        await Bun.sleep(2);
        (await clearSourceFileHashes(pool, "s1", ["a.csv"]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s1", [file("a.csv", 2)]))._unsafeUnwrap();

        expect((await readSourceFilesStagedBefore(pool, inS1("a.csv"), { runId: "r1", stepId: "s1" }))._unsafeUnwrap()).toEqual([]);
    });

    it("gives no record for a step with no row, or with a row that has no start", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv", 1)]))._unsafeUnwrap();
        await Bun.sleep(2);
        (await seedStepExecutions(pool, [{ runId: "r1", stepId: "pending", analysisId: "a1", wave: 0, agentId: "analyst" }]))._unsafeUnwrap();
        (await insertStepExecution(pool, { runId: "r1", stepId: "started", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();

        expect((await readSourceFilesStagedBefore(pool, inS1("a.csv"), { runId: "r1", stepId: "started" }))._unsafeUnwrap()).toEqual([
            { sourceId: "s1", path: "a.csv", sizeBytes: 100, sha256: hashOf(1) },
        ]);
        expect((await readSourceFilesStagedBefore(pool, inS1("a.csv"), { runId: "r1", stepId: "missing" }))._unsafeUnwrap()).toEqual([]);
        expect((await readSourceFilesStagedBefore(pool, inS1("a.csv"), { runId: "r1", stepId: "pending" }))._unsafeUnwrap()).toEqual([]);
    });

    it("gives to the reconcile the records of the files of many sources with one statement for each page of files", async () => {
        const sources = Array.from({ length: 40 }, (_, index) => `src${index}`);
        for (const [index, sourceId] of sources.entries()) {
            (
                await writeSourceFiles(
                    pool,
                    sourceId,
                    Array.from({ length: 30 }, (_, n) => file(`raw/${n}.csv`, index * 100 + n + 1)),
                )
            )._unsafeUnwrap();
        }
        (await writeSourceFiles(pool, "other", [file("raw/0.csv", 9999)]))._unsafeUnwrap();
        await Bun.sleep(2);
        (await insertStepExecution(pool, { runId: "r1", stepId: "s1", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
        const asked = [
            ...sources.flatMap((sourceId) => Array.from({ length: 30 }, (_, n) => ({ sourceId, path: `raw/${n}.csv` }))),
            { sourceId: "src0", path: "raw/0.csv" },
            { sourceId: "src0", path: "raw/missing.csv" },
            { sourceId: "missing", path: "raw/0.csv" },
        ];
        const counted = countingQuerier(pool);

        const records = (await readSourceFilesStagedBefore(counted.querier, asked, { runId: "r1", stepId: "s1" }))._unsafeUnwrap();

        expect(counted.calls()).toBe(Math.ceil((sources.length * 30 + 2) / SOURCE_FILE_PAGE_PATHS));
        expect(records).toHaveLength(sources.length * 30);
        const byFile = new Map(records.map((record) => [`${record.sourceId}/${record.path}`, record]));
        expect(byFile.get("src39/raw/29.csv")).toEqual({ sourceId: "src39", path: "raw/29.csv", sizeBytes: 100 * 3930, sha256: hashOf(3930) });
        expect(byFile.has("other/raw/0.csv")).toBe(false);
    });
});

describe("the summary of a source", () => {
    it("counts the records that name bytes, sums their sizes, and gives a digest that the order of the writes does not change", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv", 1), file("b.csv", 2), file("c.csv", 3)]))._unsafeUnwrap();
        (await clearSourceFileHashes(pool, "s1", ["c.csv"]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s2", [file("b.csv", 2), file("a.csv", 1)]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "other", [file("z.csv", 9)]))._unsafeUnwrap();

        const first = (await summarizeSourceFiles(pool, "s1"))._unsafeUnwrap();

        expect(first).toMatchObject({ count: 2, totalBytes: 300 });
        expect(z.hash("sha256").safeParse(first.digest).success).toBe(true);
        expect((await summarizeSourceFiles(pool, "s2"))._unsafeUnwrap()).toEqual(first);
    });

    it("gives a new digest for new bytes at a path, and a summary of zero for a source with no record", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv", 1)]))._unsafeUnwrap();
        const before = (await summarizeSourceFiles(pool, "s1"))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s1", [{ ...file("a.csv", 1), sha256: hashOf(7) }]))._unsafeUnwrap();

        expect((await summarizeSourceFiles(pool, "s1"))._unsafeUnwrap().digest).not.toBe(before.digest);
        expect((await summarizeSourceFiles(pool, "none"))._unsafeUnwrap()).toMatchObject({ count: 0, totalBytes: 0 });
    });
});

describe("the pages and the deletes of a sweep", () => {
    it("reads the records of a source in pages in the byte order of the paths after a path, and no record of another source", async () => {
        const special = ["Zeta.csv", "alpha.csv", "_under.csv", "\u00E9t\u00E9.csv", "dir/A.csv", "dir/a.csv", "emoji/\u{1F9EC}.csv"];
        const generated = Array.from({ length: SOURCE_FILE_PAGE_PATHS }, (_, index) => `gen/${String(index).padStart(5, "0")}.csv`);
        const all = [...special, ...generated];
        (
            await writeSourceFiles(
                pool,
                "s1",
                all.map((path, index) => file(path, index + 1)),
            )
        )._unsafeUnwrap();
        (await writeSourceFiles(pool, "s0", [file("alpha.csv"), file("beta.csv")]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s2", [file("gen/00000.csv"), file("zzz.csv")]))._unsafeUnwrap();
        const expected = [...all].sort(byteOrder);

        const first = (await readSourceFilePage(pool, "s1", null))._unsafeUnwrap();
        const second = (await readSourceFilePage(pool, "s1", first.at(-1)?.path ?? null))._unsafeUnwrap();
        const third = (await readSourceFilePage(pool, "s1", second.at(-1)?.path ?? null))._unsafeUnwrap();

        expect(first).toHaveLength(SOURCE_FILE_PAGE_PATHS);
        expect([...first, ...second].map((record) => record.path)).toEqual(expected);
        expect(third).toEqual([]);
        const index = all.indexOf("Zeta.csv");
        expect(first[0]).toMatchObject({ path: "Zeta.csv", versionTag: `v${index + 1}`, sizeBytes: 100 * (index + 1), sha256: hashOf(index + 1) });
        expect(first.every((record) => record.stagedAt !== null)).toBe(true);
        expect((await readSourceFilePage(pool, "s1", "dir/"))._unsafeUnwrap()[0]?.path).toBe("dir/A.csv");
    });

    it("lists the ids of the sources with files only, with a profile only, and with both, in order, after an id, and at most the limit", async () => {
        for (const sourceId of ["a1", "c3", "e5"]) (await writeSourceFiles(pool, sourceId, [file("x.csv"), file("y.csv"), file("z.csv")]))._unsafeUnwrap();
        await insertProfiles(["b2", "c3", "d4"]);

        expect((await listStoredSourceIds(pool, null, 10))._unsafeUnwrap()).toEqual(["a1", "b2", "c3", "d4", "e5"]);
        expect((await listStoredSourceIds(pool, "b2", 10))._unsafeUnwrap()).toEqual(["c3", "d4", "e5"]);
        expect((await listStoredSourceIds(pool, "c", 2))._unsafeUnwrap()).toEqual(["c3", "d4"]);
        expect((await listStoredSourceIds(pool, null, 2))._unsafeUnwrap()).toEqual(["a1", "b2"]);
        expect((await listStoredSourceIds(pool, "e5", 10))._unsafeUnwrap()).toEqual([]);
    });

    it("clamps the limit of the source ids to 1 to the maximum", async () => {
        const ids = Array.from({ length: STORED_SOURCE_ID_PAGE_MAX + 5 }, (_, index) => `p${String(index).padStart(5, "0")}`);
        await insertProfiles(ids);

        expect((await listStoredSourceIds(pool, null, 0))._unsafeUnwrap()).toEqual(["p00000"]);
        const page = (await listStoredSourceIds(pool, null, STORED_SOURCE_ID_PAGE_MAX * 5))._unsafeUnwrap();
        expect(page).toEqual(ids.slice(0, STORED_SOURCE_ID_PAGE_MAX));
    });

    it("deletes the records of a set of sources across chunks of ids, gives the count, and leaves another source", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv"), file("b.csv"), file("c.csv")]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s2", [file("a.csv"), file("b.csv")]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s3", [file("a.csv")]))._unsafeUnwrap();
        const filler = Array.from({ length: 1000 }, (_, index) => `missing-${index}`);
        const ids = ["s1", ...filler.slice(0, 549), "s2", ...filler.slice(549), "s1"];

        expect((await deleteSourceFilesOfSources(pool, ids))._unsafeUnwrap()).toBe(5);
        expect(await paths("s1")).toEqual([]);
        expect(await paths("s2")).toEqual([]);
        expect(await paths("s3")).toEqual(["a.csv"]);
        expect((await deleteSourceFilesOfSources(pool, []))._unsafeUnwrap()).toBe(0);
    });

    it("rolls back the delete of a set of sources with the transaction of the caller", async () => {
        (await writeSourceFiles(pool, "s1", [file("a.csv"), file("b.csv")]))._unsafeUnwrap();
        (await writeSourceFiles(pool, "s2", [file("a.csv")]))._unsafeUnwrap();
        const ids = ["s1", ...Array.from({ length: 600 }, (_, index) => `missing-${index}`), "s2"];
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            expect((await deleteSourceFilesOfSources(client, ids))._unsafeUnwrap()).toBe(3);
            expect((await readSourceFilePage(client, "s1", null))._unsafeUnwrap()).toEqual([]);
            await client.query("ROLLBACK");
        } finally {
            client.release();
        }

        expect(await paths("s1")).toEqual(["a.csv", "b.csv"]);
        expect(await paths("s2")).toEqual(["a.csv"]);
    });
});
