/**
 * The tests of the production resolver. Each test writes a real file into a temp workspace, thus the read
 * strategy runs against bytes on disk. The identity layer, the host fast path, the cap, and the
 * fall-through each get a case. One case matches the outcome against the fixture realization, thus the two
 * realizations stay substitutable.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ArtifactTableReference, ArtifactValueReference, Reference } from "../../contracts/report-reference.js";
import { computeSha256File } from "../../lib/fs-helpers.js";
import { createFixtureResolver } from "../fixture-resolver.js";
import { coerceCell, createArtifactReadStore, createProductionResolver, decodeTable, parseDelimited, type TableDecodeOptions } from "../production-resolver.js";
import type { ArtifactSnapshot, ReportSnapshot, ResolvedValue } from "../reference-resolver.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { readAccessOver } from "../../workspace/__fixtures__/read-access.js";

/** The reads of a resolver whose own tree is `base`. */
function readsOver(base: string) {
    return {
        readAccess: readAccessOver(base),
        session: makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "P" } }),
        onRead: () => undefined,
    };
}

type Row = Record<string, string | number>;

// The table arm is the only one this suite reads; a different arm fails the test here, once.
function tableOf(value: ResolvedValue): { rows: Row[]; total?: number } {
    if (value.type !== "table") throw new Error(`expected the table arm, got ${value.type}`);
    return value;
}

const ANALYSIS = "analysis-prod";
const PARQUET_FIXTURE = fileURLToPath(new URL("../__fixtures__/sample.parquet", import.meta.url));

let root: string;

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "prod-resolver-"));
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
});

/** Write one artifact under the workspace root, and give back its on-disk content hash. */
async function writeArtifact(relPath: string, content: string | Buffer): Promise<string> {
    const absolute = join(root, relPath);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
    return computeSha256File(absolute);
}

/** Build a scalar reference that selects a cell by a column and an equality filter. */
function valueRef(
    path: string,
    hash: string,
    column: string,
    filterColumn: string,
    filterValue: string | number,
    assert?: { value: string | number; tolerance?: number },
): ArtifactValueReference {
    return {
        kind: "artifact-value",
        path,
        hash,
        locator: { column, rowFilter: { column: filterColumn, op: "eq", value: filterValue } },
        assert,
    };
}

/** Build a whole-table reference, or a projected-table reference when `columns` is present. */
function tableRef(path: string, hash: string, columns?: string[]): ArtifactTableReference {
    return { kind: "artifact-table", path, hash, columns };
}

/** Build a snapshot from the given entries. The fixture reads the `rows`, and the production reads the file. */
function snapshotOf(entries: Array<{ path: string; hash: string; fileType?: string | null; rows?: Row[] }>): ReportSnapshot {
    const artifacts: Record<string, ArtifactSnapshot> = {};
    for (const entry of entries) {
        artifacts[entry.path] = {
            hash: entry.hash,
            fileType: entry.fileType,
            rows: entry.rows,
        };
    }
    return { artifacts };
}

describe("production resolver, the identity layer", () => {
    test("a drifted file fails hash-mismatch", async () => {
        const onDisk = await writeArtifact("drift.csv", "gene,score\nBRCA1,0.9\n");
        const staleHash = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
        const reference = valueRef("drift.csv", staleHash, "score", "gene", "BRCA1");
        const snapshot = snapshotOf([{ path: "drift.csv", hash: staleHash }]);
        const resolver = createProductionResolver({ ...readsOver(root) });

        const result = await resolver.resolve(reference, snapshot);

        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr().reason).toBe("hash-mismatch");
        expect(result._unsafeUnwrapErr().detail).toContain(onDisk);
    });

    test("a missing artifact fails artifact-missing", async () => {
        const reference = valueRef("gone.csv", "sha256:abc", "score", "gene", "BRCA1");
        const resolver = createProductionResolver({ ...readsOver(root) });

        const result = await resolver.resolve(reference, snapshotOf([]));

        expect(result._unsafeUnwrapErr().reason).toBe("artifact-missing");
    });
});

describe("production resolver, the host fast path", () => {
    test("a CSV cell resolves in process", async () => {
        const hash = await writeArtifact("de.csv", "gene,score\nBRCA1,0.9\nTP53,0.8\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("de.csv", hash, "score", "gene", "BRCA1");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "de.csv", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.9" });
    });

    test("a TSV cell resolves in process", async () => {
        const hash = await writeArtifact("de.tsv", "gene\tscore\nBRCA1\t0.9\nTP53\t0.8\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("de.tsv", hash, "score", "gene", "TP53");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "de.tsv", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.8" });
    });

    test("a JSON cell resolves in process, and it keeps the numeric type", async () => {
        const hash = await writeArtifact(
            "de.json",
            JSON.stringify([
                { gene: "BRCA1", score: 0.9 },
                { gene: "TP53", score: 0.8 },
            ]),
        );
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("de.json", hash, "score", "gene", "BRCA1");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "de.json", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: 0.9 });
    });

    test("a parquet cell resolves in process through the pure-JavaScript reader", async () => {
        const bytes = await readFile(PARQUET_FIXTURE);
        const hash = await writeArtifact("de.parquet", bytes);
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("de.parquet", hash, "score", "gene", "EGFR");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "de.parquet", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: 0.7 });
    });

    test("a cell of a parquet file with zstd pages resolves in process", async () => {
        const hash = await writeArtifact("zstd.parquet", await readFile(new URL("../__fixtures__/zstd.parquet", import.meta.url)));
        const resolver = createProductionResolver({ ...readsOver(root) });

        const result = await resolver.resolve(valueRef("zstd.parquet", hash, "score", "gene", "KRAS"), snapshotOf([{ path: "zstd.parquet", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: 1.25 });
    });

    test("a quoted CSV field that holds the delimiter resolves", async () => {
        const hash = await writeArtifact("quoted.csv", 'gene,note\nBRCA1,"one, two"\n');
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("quoted.csv", hash, "note", "gene", "BRCA1");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "quoted.csv", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "one, two" });
    });
});

describe("production resolver, the cap", () => {
    test("a 4 MiB cap sends a larger file to the fall-through, and it fails extraction-unavailable", async () => {
        const bytes = Buffer.alloc(5 * 1024 * 1024, 0x61);
        const hash = await writeArtifact("big.csv", bytes);
        const resolver = createProductionResolver({ ...readsOver(root), cap: 4 * 1024 * 1024 });
        const reference = valueRef("big.csv", hash, "score", "gene", "BRCA1");

        const failure = (await resolver.resolve(reference, snapshotOf([{ path: "big.csv", hash }])))._unsafeUnwrapErr();

        expect(failure.reason).toBe("extraction-unavailable");
        expect(failure.detail).toContain("over the 4194304-byte cap");
    });

    test("the same larger file resolves in process under the default cap", async () => {
        // A quoted field holds a 5 MiB note with no delimiter and no line break, thus the file is a valid
        // CSV that is over 4 MiB and under the 16 MiB default. The default cap reads it in process.
        const note = "x".repeat(5 * 1024 * 1024);
        const hash = await writeArtifact("big-default.csv", `gene,score,note\nBRCA1,0.42,"${note}"\n`);
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("big-default.csv", hash, "score", "gene", "BRCA1");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "big-default.csv", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.42" });
    });
});

describe("production resolver, the fall-through", () => {
    test("an odd CSV dialect fails extraction-unavailable", async () => {
        const hash = await writeArtifact("odd2.csv", "gene;pvalue;score\nBRCA1;0.01;0.9\nTP53;0.02;0,8\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("odd2.csv", hash, "score", "gene", "TP53");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "odd2.csv", hash }]));

        const failure = result._unsafeUnwrapErr();
        expect(failure.reason).toBe("extraction-unavailable");
        expect(failure.detail).toContain("odd2.csv");
    });

    test("an unknown format fails extraction-unavailable", async () => {
        // An extension that names no tabular format decides no reader, thus the file refuses as unavailable.
        const hash = await writeArtifact("blob.dat", "some bytes that are not a table");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("blob.dat", hash, "score", "gene", "BRCA1");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "blob.dat", hash }]));

        const failure = result._unsafeUnwrapErr();
        expect(failure.reason).toBe("extraction-unavailable");
        expect(failure.detail).toContain("no supported tabular format");
    });
});

describe("production resolver, the cell budget", () => {
    test("a table over the cell budget fails extraction-unavailable, and names the cells", async () => {
        const hash = await writeArtifact("wide.csv", `gene,a,b,c,d\n${"G,1,2,3,4\n".repeat(200_001)}`);
        const resolver = createProductionResolver({ ...readsOver(root) });

        const failure = (await resolver.resolve(valueRef("wide.csv", hash, "a", "gene", "G"), snapshotOf([{ path: "wide.csv", hash }])))._unsafeUnwrapErr();

        expect(failure.reason).toBe("extraction-unavailable");
        expect(failure.detail).toContain("1000005 cells, over the 1000000-cell budget");
    });

    test("a parquet decode over the budget reads the metadata only, and the same file under it gives the kept rows", async () => {
        const bytes = new Uint8Array(await readFile(PARQUET_FIXTURE));

        const over = await decodeTable("parquet", bytes, { cellBudget: 8, numericText: false });
        const page = await decodeTable("parquet", bytes, { columns: ["gene", "rank"], offset: 2, cellBudget: 8, numericText: false });

        expect(over).toEqual({ kind: "over_budget", cells: 9, budget: 8, columns: ["gene", "score", "rank"], totalRows: 3 });
        expect(page).toEqual({ kind: "rows", columns: ["gene", "rank"], rows: [{ gene: "EGFR", rank: 3 }], totalRows: 3, cut: false });
    });

    test("a parquet decode gives the stored texts of one column, inside the range and the budget of its rows", async () => {
        // The file of pandas has two row groups of 200 rows, and `batch` changes its value between them.
        const bytes = new Uint8Array(await readFile(new URL("../../tools/display/__fixtures__/cells.parquet", import.meta.url)));
        const decoded = (column: string, more: Partial<TableDecodeOptions> = {}) =>
            decodeTable("parquet", bytes, { columns: [column], cellBudget: 400, numericText: false, storedTextsOf: column, ...more });

        expect(await decoded("cell_type")).toMatchObject({ storedTexts: ["Mast", "B cell", "NK", "T cell"] });
        expect(await decoded("batch")).toMatchObject({ storedTexts: ["first", "second"] });
        expect(await decoded("batch", { limit: 200 })).toMatchObject({ storedTexts: ["first"] });
        expect(await decoded("batch", { offset: 200 })).toMatchObject({ storedTexts: ["second"] });
        expect(await decoded("batch", { cellBudget: 200, cutAtBudget: true })).toMatchObject({ cut: true, storedTexts: ["first"] });
        expect(await decoded("treated")).toMatchObject({ storedTexts: [] });
        expect(await decoded("batch", { cellBudget: 10 })).toMatchObject({ kind: "over_budget" });
        expect(await decoded("batch", { columns: ["umap_1"] })).toMatchObject({ kind: "missing_columns", missing: ["batch"] });
    });

    test.each(["gzip", "brotli", "zstd"])("a parquet file with %s pages gives its rows", async (codec) => {
        const bytes = new Uint8Array(await readFile(new URL(`../__fixtures__/${codec}.parquet`, import.meta.url)));

        expect(await decodeTable("parquet", bytes, { cellBudget: 100, numericText: false })).toEqual({
            kind: "rows",
            columns: ["gene", "score", "rank"],
            rows: [
                { gene: "TP53", score: 0.5, rank: 1 },
                { gene: "KRAS", score: 1.25, rank: 2 },
                { gene: "EGFR", rank: 3 },
            ],
            totalRows: 3,
            cut: false,
        });
    });

    test("a small parquet file whose page declares 80 MiB does not decode", async () => {
        const bytes = new Uint8Array(await readFile(new URL("../__fixtures__/big-page.parquet", import.meta.url)));

        expect(await decodeTable("parquet", bytes, { cellBudget: 100, numericText: false })).toEqual({ kind: "unparsable" });
    });

    test("a decode that cuts at the budget keeps the first rows of its range that fit, in each format", async () => {
        const options = { offset: 1, cellBudget: 5, numericText: true, cutAtBudget: true };
        const parquet = new Uint8Array(await readFile(PARQUET_FIXTURE));
        const csv = new TextEncoder().encode("a,b\n1,2\n3,4\n5,6\n7,8\n");
        const json = new TextEncoder().encode(
            JSON.stringify([
                { a: 1, b: 2 },
                { a: 3, b: 4 },
                { a: 5, b: 6 },
                { a: 7, b: 8 },
            ]),
        );

        expect(await decodeTable("parquet", parquet, { ...options, columns: ["gene", "rank"], cellBudget: 3 })).toEqual({
            kind: "rows",
            columns: ["gene", "rank"],
            rows: [{ gene: "TP53", rank: 2 }],
            totalRows: 3,
            cut: true,
        });
        expect(await decodeTable("csv", csv, options)).toEqual({
            kind: "rows",
            columns: ["a", "b"],
            rows: [
                { a: 3, b: 4 },
                { a: 5, b: 6 },
            ],
            totalRows: 4,
            cut: true,
        });
        expect(await decodeTable("json", json, options)).toEqual({
            kind: "rows",
            columns: ["a", "b"],
            rows: [
                { a: 3, b: 4 },
                { a: 5, b: 6 },
            ],
            totalRows: 4,
            cut: true,
        });
        expect(await decodeTable("csv", csv, { ...options, cellBudget: 6 })).toEqual({
            kind: "rows",
            columns: ["a", "b"],
            rows: [
                { a: 3, b: 4 },
                { a: 5, b: 6 },
                { a: 7, b: 8 },
            ],
            totalRows: 4,
            cut: false,
        });
    });

    test("a parquet decode that cuts at the budget decodes no page past the rows that fit", async () => {
        const bytes = new Uint8Array(await readFile(new URL("../../lib/test/__fixtures__/twenty-million-rows.parquet", import.meta.url)));

        const cut = await decodeTable("parquet", bytes, { cellBudget: 500_000, numericText: false, cutAtBudget: true });

        // The whole table decodes to gigabytes, thus a decode past the rows that fit would not end in the test.
        expect(cut.kind === "rows" && { rows: cut.rows.length, totalRows: cut.totalRows, cut: cut.cut }).toEqual({
            rows: 500_000,
            totalRows: 20_000_000,
            cut: true,
        });
    });

    test("a JSON column named `__proto__` is a cell of its row", async () => {
        const decoded = await decodeTable("json", new TextEncoder().encode('[{"__proto__":1,"a":2},{"a":3,"constructor":"x"}]'), {
            cellBudget: 100,
            numericText: true,
        });

        expect(decoded.kind === "rows" && decoded.rows.map((row) => Object.entries(row))).toEqual([
            [
                ["__proto__", 1],
                ["a", 2],
            ],
            [
                ["a", 3],
                ["constructor", "x"],
            ],
        ]);
    });

    test("a decode counts a row with no column as one cell", async () => {
        const decoded = await decodeTable("json", new TextEncoder().encode("[{},{},{}]"), { cellBudget: 2, numericText: true });

        expect(decoded).toEqual({ kind: "over_budget", cells: 3, budget: 2, columns: [], totalRows: 3 });
    });

    test("a delimited decode over the budget counts each row, and holds no row", async () => {
        const decoded = await decodeTable("csv", new TextEncoder().encode("a,b\n1,2\n3,4\n5,6\n"), { cellBudget: 3, numericText: true });

        expect(decoded).toEqual({ kind: "over_budget", cells: 6, budget: 3, columns: ["a", "b"], totalRows: 3 });
    });
});

describe("production resolver, the read store", () => {
    /** Rows that hold `cells` cells, as one shared row of 1,000 cells, thus the test holds no large table. */
    function rowsOf(cells: number): Array<Record<string, string | number>> {
        const row = Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`c${String(i)}`, i]));
        return Array.from({ length: cells / 1_000 }, () => row);
    }

    test("drops the least recently used rows while the held cells pass the limit of the process", () => {
        const store = createArtifactReadStore();
        store.forAnalysis("a1").set("/t1", { version: "v", hash: "h1", rows: rowsOf(900_000) });
        store.forAnalysis("a2").set("/t2", { version: "v", hash: "h2", rows: rowsOf(900_000) });

        store.forAnalysis("a3").set("/t3", { version: "v", hash: "h3", rows: rowsOf(500_000) });

        expect(store.forAnalysis("a1").get("/t1")).toBeUndefined();
        expect(store.forAnalysis("a2").get("/t2")?.hash).toBe("h2");
        expect(store.forAnalysis("a3").get("/t3")?.hash).toBe("h3");
    });

    test("keeps the entries of two analyses apart", () => {
        const store = createArtifactReadStore();
        store.forAnalysis("a1").set("/same", { version: "v", hash: "h1" });

        expect(store.forAnalysis("a2").get("/same")).toBeUndefined();
        expect(store.forAnalysis("a1").get("/same")?.hash).toBe("h1");
    });
});

describe("production resolver, a fall-through beside under-cap successes", () => {
    test("nine under-cap references resolve, and the one over-cap reference fails extraction-unavailable", async () => {
        const references: Reference[] = [];
        const entries: Array<{ path: string; hash: string }> = [];
        for (let n = 0; n < 9; n += 1) {
            const path = `small-${n}.csv`;
            const hash = await writeArtifact(path, `gene,score\nBRCA1,0.${n}\n`);
            references.push(valueRef(path, hash, "score", "gene", "BRCA1"));
            entries.push({ path, hash });
        }
        const overCapHash = await writeArtifact("over-cap.csv", Buffer.alloc(5 * 1024 * 1024, 0x61));
        references.push(valueRef("over-cap.csv", overCapHash, "score", "gene", "BRCA1"));
        entries.push({ path: "over-cap.csv", hash: overCapHash });

        const resolver = createProductionResolver({ ...readsOver(root), cap: 4 * 1024 * 1024 });
        const snapshot = snapshotOf(entries);
        await resolver.prepare?.(references, snapshot);

        const outcomes = await Promise.all(references.map((reference) => resolver.resolve(reference, snapshot)));

        const under = outcomes.slice(0, 9);
        for (let n = 0; n < 9; n += 1) {
            expect(under[n]?._unsafeUnwrap()).toEqual({ type: "scalar", value: `0.${n}` });
        }
        expect(outcomes[9]?._unsafeUnwrapErr().reason).toBe("extraction-unavailable");
    });
});

describe("production resolver, the assert agreement with the fixture", () => {
    test("a passing tolerance gives the same outcome through both realizations", async () => {
        const rows: Row[] = [{ gene: "BRCA1", score: "0.104" }];
        const hash = await writeArtifact("assert.csv", "gene,score\nBRCA1,0.104\n");
        const reference = valueRef("assert.csv", hash, "score", "gene", "BRCA1", { value: 0.1, tolerance: 0.01 });

        const production = await createProductionResolver({ ...readsOver(root) }).resolve(reference, snapshotOf([{ path: "assert.csv", hash }]));
        const fixture = await createFixtureResolver().resolve(reference, snapshotOf([{ path: "assert.csv", hash, rows }]));

        expect(production._unsafeUnwrap()).toEqual(fixture._unsafeUnwrap());
        expect(production._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.104" });
    });

    test("a failing tolerance gives the same reason and detail through both realizations", async () => {
        const rows: Row[] = [{ gene: "BRCA1", score: "0.104" }];
        const hash = await writeArtifact("assert2.csv", "gene,score\nBRCA1,0.104\n");
        const reference = valueRef("assert2.csv", hash, "score", "gene", "BRCA1", { value: 0.1, tolerance: 0.001 });

        const production = await createProductionResolver({ ...readsOver(root) }).resolve(reference, snapshotOf([{ path: "assert2.csv", hash }]));
        const fixture = await createFixtureResolver().resolve(reference, snapshotOf([{ path: "assert2.csv", hash, rows }]));

        expect(production._unsafeUnwrapErr()).toEqual(fixture._unsafeUnwrapErr());
        expect(production._unsafeUnwrapErr().reason).toBe("assertion-failed");
    });
});

describe("production resolver, the table and chart values", () => {
    test("a whole-table reference gives rows, and the resolved table matches the file", async () => {
        const hash = await writeArtifact("table.csv", "gene,score\nBRCA1,0.9\nTP53,0.8\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = tableRef("table.csv", hash);

        const result = await resolver.resolve(reference, snapshotOf([{ path: "table.csv", hash }]));

        expect(result._unsafeUnwrap()).toEqual({
            type: "table",
            rows: [
                { gene: "BRCA1", score: "0.9" },
                { gene: "TP53", score: "0.8" },
            ],
        });
    });

    test("a projected-table reference keeps the named columns, and refuses an absent column", async () => {
        const hash = await writeArtifact("chart.csv", "gene,score,rank\nBRCA1,0.9,1\nTP53,0.8,2\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const snapshot = snapshotOf([{ path: "chart.csv", hash }]);

        const kept = await resolver.resolve(tableRef("chart.csv", hash, ["gene", "score"]), snapshot);
        expect(kept._unsafeUnwrap()).toEqual({
            type: "table",
            columns: ["gene", "score"],
            rows: [
                { gene: "BRCA1", score: "0.9" },
                { gene: "TP53", score: "0.8" },
            ],
        });

        const absent = await resolver.resolve(tableRef("chart.csv", hash, ["gene", "logfc"]), snapshot);
        expect(absent._unsafeUnwrapErr().reason).toBe("locator-out-of-range");
    });
});

describe("production resolver, the row bound", () => {
    /** A CSV of `count` rows. The score falls as the index rises, thus the top of a `desc` bound is the head. */
    function rankedCsv(count: number): string {
        const lines = ["gene,score"];
        for (let index = 0; index < count; index += 1) {
            lines.push(`G${index},${(count - index) / count}`);
        }
        return `${lines.join("\n")}\n`;
    }

    test("a bounded reference gives the top rows by the named column", async () => {
        const hash = await writeArtifact("bound.csv", rankedCsv(14201));
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("bound.csv", hash), rowBound: { column: "score", count: 20 } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "bound.csv", hash }]));

        const resolved = tableOf(result._unsafeUnwrap());
        // The resolved table is the bounded table. Thus the card, the data asset, and the gate read one set.
        expect(resolved.rows.length).toBe(20);
        expect(resolved.rows[0]?.gene).toBe("G0");
        expect(resolved.rows[19]?.gene).toBe("G19");
        // This read is the one step that holds the whole artifact, thus it carries the pre-bound total out
        // and the page states the shown count against it.
        expect(resolved.total).toBe(14201);
    });

    test("carries no total for a reference that no bound cut", async () => {
        const hash = await writeArtifact("whole.csv", rankedCsv(5));
        const resolver = createProductionResolver({ ...readsOver(root) });

        const result = await resolver.resolve(tableRef("whole.csv", hash), snapshotOf([{ path: "whole.csv", hash }]));

        // A whole table gives every row that the artifact holds, thus the row count is the total.
        expect(result._unsafeUnwrap()).not.toHaveProperty("total");
    });

    test("an ascending bound reads the numeric magnitude of a text cell", async () => {
        const hash = await writeArtifact("padj.csv", "gene,padj\nA,0.5\nB,1e-9\nC,0.02\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("padj.csv", hash), rowBound: { column: "padj", count: 2, order: "asc" } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "padj.csv", hash }]));

        // A CSV holds each cell as text. A text compare would rank `0.02` before `1e-9`.
        expect(tableOf(result._unsafeUnwrap()).rows.map((row) => row.gene)).toEqual(["B", "C"]);
    });

    test("a tie keeps the order of the file, thus two runs give one result", async () => {
        const hash = await writeArtifact("ties.csv", "gene,score\nA,1\nB,1\nC,1\nD,0\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("ties.csv", hash), rowBound: { column: "score", count: 3 } };
        const snapshot = snapshotOf([{ path: "ties.csv", hash }]);

        const first = await resolver.resolve(reference, snapshot);
        const second = await resolver.resolve(reference, snapshot);

        expect(tableOf(first._unsafeUnwrap()).rows.map((row) => row.gene)).toEqual(["A", "B", "C"]);
        expect(second._unsafeUnwrap()).toEqual(first._unsafeUnwrap());
    });

    test("a text column ranks in code-unit order, and never in the collation of the host", async () => {
        const hash = await writeArtifact("case.csv", "label,n\na,1\nB,2\nA,3\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("case.csv", hash), rowBound: { column: "label", count: 3, order: "asc" } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "case.csv", hash }]));

        // The code-unit order puts each capital before each lowercase letter. An ICU collation ranks `a`
        // before `A`, and it varies with the host. The bounded rows reach the bytes of the data asset,
        // thus the order of the bound is part of the content address of that asset.
        expect(tableOf(result._unsafeUnwrap()).rows.map((row) => row.label)).toEqual(["A", "B", "a"]);
        expect("a".localeCompare("A", "en")).toBeLessThan(0);
    });

    test("a sentinel of a numeric column ranks last under a descending bound", async () => {
        const hash = await writeArtifact("sentinel.csv", "gene,score\nA,0.1\nB,NA\nC,0.9\nD,NA\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("sentinel.csv", hash), rowBound: { column: "score", count: 2 } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "sentinel.csv", hash }]));

        // The column is numeric, thus `NA` is the absence of a measurement. A bound of the top two rows
        // gives the two measurements, and never the two sentinels.
        expect(tableOf(result._unsafeUnwrap()).rows.map((row) => row.gene)).toEqual(["C", "A"]);
    });

    test("a sentinel stays last under an ascending bound too", async () => {
        const hash = await writeArtifact("sentinel-asc.csv", "gene,score\nA,NA\nB,0.9\nC,0.1\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("sentinel-asc.csv", hash), rowBound: { column: "score", count: 3, order: "asc" } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "sentinel-asc.csv", hash }]));

        // The direction orders the measurements. It never lifts a row that holds no rank.
        expect(tableOf(result._unsafeUnwrap()).rows.map((row) => row.gene)).toEqual(["C", "B", "A"]);
    });

    test("a column where nothing parses ranks by its text", async () => {
        const hash = await writeArtifact("labels.csv", "gene,label\nA,beta\nB,alpha\nC,gamma\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("labels.csv", hash), rowBound: { column: "label", count: 2, order: "asc" } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "labels.csv", hash }]));

        expect(tableOf(result._unsafeUnwrap()).rows.map((row) => row.gene)).toEqual(["B", "A"]);
    });

    test("a bound over an inherited member of a plain object refuses, and it throws nothing", async () => {
        const hash = await writeArtifact("proto.csv", "gene,score\nA,1\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("proto.csv", hash), rowBound: { column: "constructor", count: 5 } };

        // A row parses into a plain object. A membership test with `in` would find the inherited function,
        // and the rank of it would throw inside the tool that promises no throw.
        const result = await resolver.resolve(reference, snapshotOf([{ path: "proto.csv", hash }]));

        expect(result._unsafeUnwrapErr().reason).toBe("locator-out-of-range");
        expect(result._unsafeUnwrapErr().detail).toContain("constructor");
    });

    test("a bound over a column that the table does not hold refuses", async () => {
        const hash = await writeArtifact("nobound.csv", "gene,score\nA,1\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("nobound.csv", hash), rowBound: { column: "padj", count: 5 } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "nobound.csv", hash }]));

        expect(result._unsafeUnwrapErr().reason).toBe("locator-out-of-range");
        expect(result._unsafeUnwrapErr().detail).toContain("padj");
    });

    test("the bound ranks before the projection, thus a subset that omits the bound column still bounds", async () => {
        const hash = await writeArtifact("subset.csv", "gene,score\nA,0.1\nB,0.9\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference: ArtifactTableReference = { ...tableRef("subset.csv", hash, ["gene"]), rowBound: { column: "score", count: 1 } };

        const result = await resolver.resolve(reference, snapshotOf([{ path: "subset.csv", hash }]));

        expect(tableOf(result._unsafeUnwrap()).rows).toEqual([{ gene: "B" }]);
    });

    test("the fixture realization bounds the same rows as the production one", async () => {
        const hash = await writeArtifact("agree.csv", "gene,score\nA,0.1\nB,0.9\nC,0.5\n");
        const rows: Row[] = [
            { gene: "A", score: "0.1" },
            { gene: "B", score: "0.9" },
            { gene: "C", score: "0.5" },
        ];
        const snapshot = snapshotOf([{ path: "agree.csv", hash, rows }]);
        const reference: ArtifactTableReference = { ...tableRef("agree.csv", hash), rowBound: { column: "score", count: 2 } };

        const production = await createProductionResolver({ ...readsOver(root) }).resolve(reference, snapshot);
        const fixture = await createFixtureResolver().resolve(reference, snapshot);

        // One rule of the bound serves both realizations, thus a fixture test states the production answer.
        expect(fixture._unsafeUnwrap()).toEqual(production._unsafeUnwrap());
    });
});

describe("production resolver, the prepare cache", () => {
    test("after a prepare, resolve answers from the cache even when the file is gone", async () => {
        const hash = await writeArtifact("cached.csv", "gene,score\nBRCA1,0.9\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("cached.csv", hash, "score", "gene", "BRCA1");
        const snapshot = snapshotOf([{ path: "cached.csv", hash }]);

        await resolver.prepare?.([reference], snapshot);
        await rm(join(root, "cached.csv"));

        const result = await resolver.resolve(reference, snapshot);

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.9" });
    });

    test("a resolve with no prior prepare reads the file fresh, thus a gone file fails", async () => {
        const hash = await writeArtifact("fresh.csv", "gene,score\nBRCA1,0.9\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("fresh.csv", hash, "score", "gene", "BRCA1");
        const snapshot = snapshotOf([{ path: "fresh.csv", hash }]);

        await rm(join(root, "fresh.csv"));

        const result = await resolver.resolve(reference, snapshot);

        expect(result._unsafeUnwrapErr().reason).toBe("unreadable-artifact");
    });
});

describe("production resolver, the prepare pass over fall-throughs", () => {
    test("prepare marks each fall-through extraction-unavailable, and each later resolve answers from the cache", async () => {
        // Each file holds an odd dialect, thus the strict host parser refuses the doubt and the file falls
        // through. The prepare decides the outcome, thus a later resolve reads nothing again.
        const odd = "gene;pvalue;score\nBRCA1;0.01;0.9\nTP53;0.02;0,8\n";
        const hashA = await writeArtifact("fall-a.csv", odd);
        const hashB = await writeArtifact("fall-b.csv", `${odd}EGFR;0.03;0,7\n`);
        const resolver = createProductionResolver({ ...readsOver(root) });
        const refA = valueRef("fall-a.csv", hashA, "score", "gene", "BRCA1");
        const refB = valueRef("fall-b.csv", hashB, "score", "gene", "BRCA1");
        const snapshot = snapshotOf([
            { path: "fall-a.csv", hash: hashA },
            { path: "fall-b.csv", hash: hashB },
        ]);

        await resolver.prepare?.([refA, refB], snapshot);

        expect((await resolver.resolve(refA, snapshot))._unsafeUnwrapErr().reason).toBe("extraction-unavailable");
        expect((await resolver.resolve(refB, snapshot))._unsafeUnwrapErr().reason).toBe("extraction-unavailable");
    });
});

describe("production resolver, the resolve path with no prepare", () => {
    test("two references at one path read the file one time", async () => {
        // A resolve with no prior prepare writes what it read into the per-pass cache. Thus the second
        // reference at the same path answers from the cache, also after the file is gone.
        const hash = await writeArtifact("no-prepare.csv", "gene,score\nBRCA1,0.11\nTP53,0.22\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const snapshot = snapshotOf([{ path: "no-prepare.csv", hash }]);

        const first = await resolver.resolve(valueRef("no-prepare.csv", hash, "score", "gene", "BRCA1"), snapshot);
        await rm(join(root, "no-prepare.csv"));
        const second = await resolver.resolve(valueRef("no-prepare.csv", hash, "score", "gene", "TP53"), snapshot);

        expect(first._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.11" });
        expect(second._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.22" });
    });
});

describe("production resolver, the shared read cache", () => {
    test("a file that changed on disk reads again", async () => {
        // The version of the file guards the shared rows. New bytes hold a new version, thus the cache answers
        // for the old bytes only and the new bytes cost one read of their own.
        const before = await writeArtifact("shared-change.csv", "gene,score\nBRCA1,0.33\n");
        const readCache = createArtifactReadStore().forAnalysis(ANALYSIS);
        const first = createProductionResolver({ ...readsOver(root), readCache });
        await first.prepare?.([valueRef("shared-change.csv", before, "score", "gene", "BRCA1")], snapshotOf([{ path: "shared-change.csv", hash: before }]));

        const after = await writeArtifact("shared-change.csv", "gene,score,rank\nBRCA1,0.44,1\nTP53,0.8,2\n");
        const reference = valueRef("shared-change.csv", after, "score", "gene", "BRCA1");
        const second = createProductionResolver({ ...readsOver(root), readCache });
        const result = await second.resolve(reference, snapshotOf([{ path: "shared-change.csv", hash: after }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.44" });
    });
});

describe("production resolver, the numeric row filter", () => {
    test("a numeric filter value selects a string cell, and both realizations agree", async () => {
        // A CSV holds the cluster id as the string "3". A filter value of the number 3 must select it, thus
        // the compare reads both sides as a number.
        const rows: Row[] = [
            { cluster: "3", score: "0.90" },
            { cluster: "10", score: "0.80" },
        ];
        const hash = await writeArtifact("cluster.csv", "cluster,score\n3,0.90\n10,0.80\n");
        const reference: ArtifactValueReference = {
            kind: "artifact-value",
            path: "cluster.csv",
            hash,
            locator: { column: "score", rowFilter: { column: "cluster", op: "eq", value: 3 } },
        };

        const production = await createProductionResolver({ ...readsOver(root) }).resolve(reference, snapshotOf([{ path: "cluster.csv", hash }]));
        const fixture = await createFixtureResolver().resolve(reference, snapshotOf([{ path: "cluster.csv", hash, rows }]));

        expect(production._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.90" });
        expect(production._unsafeUnwrap()).toEqual(fixture._unsafeUnwrap());
    });

    test("a non-numeric filter value still selects by its exact text", async () => {
        // A label that no side reads as a number compares by exact text, thus the string path is unchanged.
        const hash = await writeArtifact("label.csv", "label,score\nc3,0.90\nc10,0.80\n");
        const reference = valueRef("label.csv", hash, "score", "label", "c10");

        const result = await createProductionResolver({ ...readsOver(root) }).resolve(reference, snapshotOf([{ path: "label.csv", hash }]));

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.80" });
    });
});

describe("production resolver, a non-finite cell", () => {
    test("coerceCell drops a NaN and an Infinity, the same as the extraction script", () => {
        // The extraction script drops a NaN or an Infinity to `None`. The host coercion drops the same, thus
        // the two arms read one parquet float column the same way. A finite number stays a cell.
        expect(coerceCell(Number.NaN)).toBeUndefined();
        expect(coerceCell(Number.POSITIVE_INFINITY)).toBeUndefined();
        expect(coerceCell(Number.NEGATIVE_INFINITY)).toBeUndefined();
        expect(coerceCell(0.7)).toBe(0.7);
    });

    test("a JSON Infinity cell reads as absent, thus the reference fails locator-out-of-range", async () => {
        // `JSON.parse` reads an over-large literal as Infinity. The coercion drops it, thus the row omits the
        // column and the scalar reference finds no value.
        const hash = await writeArtifact("inf.json", '[{"gene":"BRCA1","score":1e999}]');
        const resolver = createProductionResolver({ ...readsOver(root) });
        const reference = valueRef("inf.json", hash, "score", "gene", "BRCA1");

        const result = await resolver.resolve(reference, snapshotOf([{ path: "inf.json", hash }]));

        expect(result._unsafeUnwrapErr().reason).toBe("locator-out-of-range");
    });
});

describe("production resolver, a blank line in a delimited file", () => {
    test("a blank line in the middle of a CSV parses clean in process", async () => {
        // The blank line drops, thus the file parses in process and needs no arm. A resolver with no arm
        // proves the in-process read, because a fall-through would fail extraction-unavailable.
        const hash = await writeArtifact("blank-mid.csv", "gene,score\nBRCA1,0.9\n\nTP53,0.8\n");
        const resolver = createProductionResolver({ ...readsOver(root) });
        const snapshot = snapshotOf([{ path: "blank-mid.csv", hash }]);

        const first = await resolver.resolve(valueRef("blank-mid.csv", hash, "score", "gene", "BRCA1"), snapshot);
        const second = await resolver.resolve(valueRef("blank-mid.csv", hash, "score", "gene", "TP53"), snapshot);

        expect(first._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.9" });
        expect(second._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.8" });
    });

    test("a doubled trailing newline parses clean in process", async () => {
        const hash = await writeArtifact("double-newline.csv", "gene,score\nBRCA1,0.9\nTP53,0.8\n\n");
        const resolver = createProductionResolver({ ...readsOver(root) });

        const result = await resolver.resolve(
            valueRef("double-newline.csv", hash, "score", "gene", "TP53"),
            snapshotOf([{ path: "double-newline.csv", hash }]),
        );

        expect(result._unsafeUnwrap()).toEqual({ type: "scalar", value: "0.8" });
    });
});

describe("the lines with a hash above a table", () => {
    test.each([
        ["a version", "#version 2.4\nHugo_Symbol\tClass\nTP53\tSilent\n", { Hugo_Symbol: "TP53", Class: "Silent" }],
        ["a header with a hash", "#chrom\tstart\nchr1\t100\n", { "#chrom": "chr1", start: "100" }],
        ["a header of numpy", "# a\tb\n1\t2\n", { "# a": "1", b: "2" }],
        ["a header of numpy over one column", "# value\n1.5\n", { "# value": "1.5" }],
        ["two hashes before a header", "##a\tb\n1\t2\n", { "##a": "1", b: "2" }],
        ["a comment and then a header with a hash", "# made by hand\n#chrom\tstart\nchr1\t100\n", { "#chrom": "chr1", start: "100" }],
        ["two comments of different widths", "#a\tb\tc\n#version 2.4\ngene\tclass\nTP53\tSilent\n", { gene: "TP53", class: "Silent" }],
        ["empty lines", "\n#version 2.4\n\ngene\tclass\nTP53\tSilent\n", { gene: "TP53", class: "Silent" }],
        ["a hash in a later line", "gene\tclass\n#1\tSilent\n", { gene: "#1", class: "Silent" }],
    ])("%s", (_name, text, row) => {
        expect(parseDelimited(text, "\t")).toEqual([row]);
    });

    test("a first row that starts with a hash stays below its header", () => {
        expect(parseDelimited("#id\tx\n#1\t5\n2\t6\n", "\t")).toEqual([
            { "#id": "#1", x: "5" },
            { "#id": "2", x: "6" },
        ]);
        expect(parseDelimited("#id\tx\n#1\t5\n", "\t")).toEqual([{ "#id": "#1", x: "5" }]);
    });

    test("a broken quote below a header with a hash refuses the table, and drops no row", () => {
        expect(parseDelimited('#id\tsize\n#1\t5" pipe\n2\t6\n', "\t")).toBeUndefined();
        expect(parseDelimited('# a 5" pipe\nid\tsize\n2\t6\n', "\t")).toEqual([{ id: "2", size: "6" }]);
    });

    test("a first line of spaces is the header, as each other text", () => {
        expect(parseDelimited(" \n15\n16\n", "\t")).toEqual([{ " ": "15" }, { " ": "16" }]);
    });

    test("a file with one comment holds no row", () => {
        expect(parseDelimited("#version 2.4\n", "\t")).toEqual([]);
    });
});
