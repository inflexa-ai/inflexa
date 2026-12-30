/** The listed files: what a written row takes from the row or the output of its key. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { okAsync, type ResultAsync } from "neverthrow";
import type { Pool, QueryConfig } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { planRecording, rowsRead } from "../../__tests__/setup/plan-work.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { indexFilesOf } from "../../input-scan/companions.js";
import type { FolderShape } from "../../input-scan/datasets.js";
import type { DbError } from "../../lib/db-result.js";
import { presentAt } from "../../lib/present.js";
import type { Querier } from "../db.js";
import { queryEmbeddedDigests, readProfileWords, setListedGroups } from "../file-notes.js";
import { isItemPath, ITEM_PAGE_ROWS, PATH_MAX_BYTES } from "../file-rows.js";
import { deleteIndexRootProfiles, ensureIndexRootRow } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { queryDatasets } from "../outputs.js";
import {
    deleteListedFiles,
    queryListedFilePaths,
    readListedPage,
    upsertListedFiles,
    writeListedColumns,
    writeListedKeys,
    type ListedFile,
} from "../listed-files.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("listed_files"));
    await initCortexState(pool);
    (await ensureIndexRootRow(pool, "src1"))._unsafeUnwrap();
    (await ensureIndexRootRow(pool, "src2"))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

function keyedFile(path: string, fileKey: string | null, version: string, columns: string[] | null = null): ListedFile {
    return { kind: "file", path, sizeBytes: 1, format: null, columns, version, modifiedAt: "2026-12-01T00:00:00.000Z", fileKey };
}

async function look(indexRootId: string, ...files: ListedFile[]): Promise<void> {
    (await upsertListedFiles(pool, indexRootId, files))._unsafeUnwrap();
}

async function columnsOf(indexRootId: string): Promise<unknown[]> {
    const { rows } = await pool.query<{ path: string; columns: string[] | null }>(
        "SELECT path, columns FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path",
        [indexRootId],
    );
    return rows;
}

describe("the columns of a moved file", () => {
    it("come from the listed row of its key and version, also when two files change places", async () => {
        await look("src1", keyedFile("a.csv", "ka", "va", ["a"]), keyedFile("b.csv", "kb", "vb", ["b"]));

        await look("src1", keyedFile("a.csv", "kb", "vb"), keyedFile("b.csv", "ka", "va"));
        await look("src2", keyedFile("moved.csv", "ka", "va"), keyedFile("new.csv", "ka", "another version"));

        expect(await columnsOf("src1")).toEqual([
            { path: "a.csv", columns: ["b"] },
            { path: "b.csv", columns: ["a"] },
        ]);
        expect(await columnsOf("src2")).toEqual([
            { path: "moved.csv", columns: ["a"] },
            { path: "new.csv", columns: null },
        ]);
    });

    it("come from the output whose stored copy it is", async () => {
        await pool.query(
            `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, columns, hash, thread_id, file_key, stored_version)
             VALUES ('a1', 'x.csv', 'thread', 'file', 1, '{gene}', 'h', 't1', 'k1', 'v1')`,
        );

        await look("src1", keyedFile("x.csv", "k1", "v1"), keyedFile("y.csv", "k1", "v2"));

        expect(await columnsOf("src1")).toEqual([
            { path: "x.csv", columns: ["gene"] },
            { path: "y.csv", columns: null },
        ]);
    });
});

function listed(path: string, version = "v1", over: Partial<{ sizeBytes: number; columns: string[] | null; fileKey: string | null }> = {}): ListedFile {
    return { path, sizeBytes: 10, format: "csv", columns: null, version, modifiedAt: "2026-12-01T00:00:00.000Z", kind: "file", fileKey: null, ...over };
}

type ListedRow = { path: string; version: string; columns: string[] | null; group_key: string | null; changed_at: Date };

async function listedRows(indexRootId: string): Promise<ListedRow[]> {
    const { rows } = await pool.query<ListedRow>(
        "SELECT path, version, columns, group_key, changed_at FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path",
        [indexRootId],
    );
    return rows;
}

type KeyRow = { path: string; file_key: string | null; columns: string[] | null; changed_at: Date };

async function keyRows(indexRootId: string): Promise<KeyRow[]> {
    const { rows } = await pool.query<KeyRow>("SELECT path, file_key, columns, changed_at FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path", [
        indexRootId,
    ]);
    return rows;
}

describe("the group of a moved file", () => {
    const groupsOf = async (indexRootId: string): Promise<[string, string | null][]> => (await listedRows(indexRootId)).map((row) => [row.path, row.group_key]);

    it("comes from a listed row of its key in the same index root, not from its old row", async () => {
        await look("src1", keyedFile("a.csv", "ka", "va"), keyedFile("b.csv", "kb", "vb"), keyedFile("none.csv", null, "v"));
        await pool.query("UPDATE cortex_listed_files SET group_key = CASE path WHEN 'a.csv' THEN 'ga' WHEN 'b.csv' THEN 'gb' ELSE 'gn' END");

        // `b.csv` takes the key of `a.csv`, thus it is another file. A new version, or a first key, is the same file.
        await look(
            "src1",
            keyedFile("moved.csv", "ka", "another version"),
            keyedFile("a.csv", "ka", "v2"),
            keyedFile("b.csv", "ka", "va"),
            keyedFile("none.csv", "kn", "v"),
            keyedFile("plain.csv", null, "v"),
        );
        await look("src2", keyedFile("copy.csv", "ka", "va"));

        expect(await groupsOf("src1")).toEqual([
            ["a.csv", "ga"],
            ["b.csv", "ga"],
            ["moved.csv", "ga"],
            ["none.csv", "gn"],
            ["plain.csv", null],
        ]);
        expect(await groupsOf("src2")).toEqual([["copy.csv", null]]);
    });

    it("is that of the new key when a row gets another key at the same version, also when two files change places", async () => {
        await look("src1", keyedFile("a.csv", "ka", "v", ["a"]), keyedFile("b.csv", "kb", "v", ["b"]), keyedFile("c.csv", "kc", "v", ["c"]));
        await pool.query("UPDATE cortex_listed_files SET group_key = 'g' || left(path, 1)");
        const before = await keyRows("src1");

        await look("src1", keyedFile("a.csv", "kb", "v"), keyedFile("b.csv", "ka", "v"), keyedFile("c.csv", "k-new", "v"));

        expect(await groupsOf("src1")).toEqual([
            ["a.csv", "gb"],
            ["b.csv", "ga"],
            ["c.csv", null],
        ]);
        const after = await keyRows("src1");
        expect(after.map((row) => row.columns)).toEqual([["b"], ["a"], null]);
        expect(after.filter((row, at) => row.changed_at.getTime() === before[at]?.changed_at.getTime())).toEqual([]);
    });
});

describe("the listing", () => {
    const root = "src1";

    it("refuses a path that breaks the rule, and the predicate agrees", async () => {
        for (const path of ["../x", "/x", "a//b", "a\\b", "a\u202eb", "./a", "a/", "", "a\u2066b", "a\u2028b", "a\u0085b", "é".repeat(512) + "x"]) {
            expect(isItemPath(path)).toBe(false);
            await expect(
                pool.query({
                    text: `INSERT INTO cortex_listed_files (index_root_id, path, size_bytes, shape, version, modified_at)
                           VALUES ('src1', $1, 1, 'file', 'v', now())`,
                    values: [path],
                }),
            ).rejects.toMatchObject({ constraint: "cortex_listed_files_path_check" });
        }
        expect(isItemPath("a\u0000b")).toBe(false);
        expect(isItemPath("a\ud800b")).toBe(false);
    });

    it("accepts dotfiles and Unicode paths at the byte limit, and rejects a negative size", async () => {
        const owner = "src1";
        const paths = [".hidden", "dir/数据.csv", "é".repeat(512)];
        (
            await upsertListedFiles(
                pool,
                owner,
                paths.map((path) => listed(path)),
            )
        )._unsafeUnwrap();
        expect((await listedRows(owner)).map((row) => row.path)).toEqual(paths);
        const bad = await upsertListedFiles(pool, owner, [listed("bad.csv", "v1", { sizeBytes: -1 })]);
        expect(bad._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_listed_files_size_bytes_check" });
    });

    it("refuses an item of an index root with no profile row", async () => {
        await expect(
            pool.query(
                "INSERT INTO cortex_listed_files (index_root_id, path, version, size_bytes, shape, modified_at) VALUES ('no-root', 'a.csv', 'v', 1, 'file', now())",
            ),
        ).rejects.toMatchObject({
            constraint: "cortex_listed_files_index_root_fkey",
        });
    });
    it("writes the new and the changed items only, and a changed version loses its columns and keeps its group", async () => {
        const first = [listed("a.csv", "v1", { columns: ["x"] }), listed("b.csv", "v1"), listed("c.csv", "v1")];
        expect((await upsertListedFiles(pool, root, first))._unsafeUnwrap()).toEqual({ written: 3, refused: 0 });
        (await setListedGroups(pool, root, [{ path: "a.csv", key: "g" }], "0"))._unsafeUnwrap();
        const before = await listedRows(root);

        const second = [listed("a.csv", "v2"), listed("b.csv", "v1"), listed("d.csv", "v1")];
        expect((await upsertListedFiles(pool, root, second))._unsafeUnwrap()).toEqual({ written: 2, refused: 0 });
        expect((await deleteListedFiles(pool, root, ["c.csv", "none.csv"], []))._unsafeUnwrap()).toBe(1);

        const after = await listedRows(root);
        expect(after.map((row) => [row.path, row.version, row.columns, row.group_key])).toEqual([
            ["a.csv", "v2", null, "g"],
            ["b.csv", "v1", null, null],
            ["d.csv", "v1", null, null],
        ]);
        expect(after[0]?.changed_at).not.toEqual(before[0]?.changed_at);
        expect(after[1]?.changed_at).toEqual(before[1]?.changed_at);
    });

    it("refuses a file with an empty version, and writes the rest of its page", async () => {
        expect((await upsertListedFiles(pool, root, [listed("a.csv", ""), listed("b.csv")]))._unsafeUnwrap()).toEqual({ written: 1, refused: 1 });
        await expect(pool.query("UPDATE cortex_listed_files SET version = ''")).rejects.toMatchObject({ constraint: "cortex_listed_files_version_check" });
    });

    it("writes the last columns that one call gives for a path", async () => {
        (await upsertListedFiles(pool, root, [listed("col.csv")]))._unsafeUnwrap();

        const columns = ["first", "last"].map((name) => ({ path: "col.csv", version: "v1", columns: [name] }));
        (await writeListedColumns(pool, root, columns))._unsafeUnwrap();

        expect((await listedRows(root)).map((row) => row.columns)).toEqual([["last"]]);
    });

    it("reads the listed items in pages of 1000 in the byte order of the paths", async () => {
        const items = Array.from({ length: 1500 }, (_, i) => listed(`p/f${String(i).padStart(4, "0")}`));
        (await upsertListedFiles(pool, root, [...items, listed("B"), listed("a")]))._unsafeUnwrap();
        const owner = root;

        const first = (await readListedPage(pool, owner, null))._unsafeUnwrap();
        const second = (await readListedPage(pool, owner, first.at(-1)?.path ?? null))._unsafeUnwrap();

        expect(first.length).toBe(1000);
        expect(first.slice(0, 3)).toEqual([
            { path: "B", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
            { path: "a", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
            { path: "p/f0000", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
        ]);
        expect(second.length).toBe(502);
    });

    it("gives the size and the shape of each listed item", async () => {
        const owner = root;
        (
            await upsertListedFiles(pool, owner, [
                // Above the range of a 32-bit integer.
                listed("a.csv", "v1", { sizeBytes: 3_000_000_000 }),
                { ...listed("cells.zarr", "v2", { sizeBytes: 40 }), kind: "dataset", dataset: "zarr", members: 7 },
                { ...listed("reads.bam", "v3", { sizeBytes: 20 }), kind: "dataset", dataset: "indexed", members: 2 },
            ])
        )._unsafeUnwrap();

        expect((await readListedPage(pool, owner, null))._unsafeUnwrap()).toEqual([
            { path: "a.csv", version: "v1", sizeBytes: 3_000_000_000, kind: "file", fileKey: null },
            { path: "cells.zarr", version: "v2", sizeBytes: 40, kind: "dataset", dataset: "zarr", members: 7, fileKey: null },
            { path: "reads.bam", version: "v3", sizeBytes: 20, kind: "dataset", dataset: "indexed", members: 2, fileKey: null },
        ]);
    });

    it("rolls back listed writes and deletes in the transaction of the caller", async () => {
        const drive = "src1";
        (await upsertListedFiles(pool, drive, [listed("kept.csv")]))._unsafeUnwrap();
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            (await upsertListedFiles(client, drive, [listed("new.csv")]))._unsafeUnwrap();
            expect((await deleteListedFiles(client, drive, ["kept.csv"], []))._unsafeUnwrap()).toBe(1);
            expect((await readListedPage(client, drive, null))._unsafeUnwrap()).toEqual([
                { path: "new.csv", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
            ]);
        } finally {
            await client.query("ROLLBACK");
            client.release();
        }

        expect((await readListedPage(pool, drive, null))._unsafeUnwrap()).toEqual([
            { path: "kept.csv", version: "v1", sizeBytes: 10, kind: "file", fileKey: null },
        ]);
    });

    it("writes columns only at the same version, and only where they differ", async () => {
        (await upsertListedFiles(pool, root, [listed("col.csv", "v1")]))._unsafeUnwrap();
        const columnsOfCol = async (): Promise<unknown> => (await listedRows(root)).find((row) => row.path === "col.csv")?.columns;

        (await writeListedColumns(pool, root, [{ path: "col.csv", version: "v0", columns: ["stale"] }]))._unsafeUnwrap();
        expect(await columnsOfCol()).toBeNull();
        (await writeListedColumns(pool, root, [{ path: "col.csv", version: "v1", columns: ["gene\u0000", "padj"] }]))._unsafeUnwrap();
        expect(await columnsOfCol()).toEqual(["gene", "padj"]);
    });

    it("sets the group of exactly the given listed items, and writes only the rows that differ", async () => {
        const owner = "src1";
        const items = Array.from({ length: 2500 }, (_, i) => listed(`f${String(i).padStart(4, "0")}`));
        (await upsertListedFiles(pool, owner, items))._unsafeUnwrap();
        const all = items.map((item) => ({ path: item.path, key: "g1" }));

        expect((await setListedGroups(pool, owner, all, "0"))._unsafeUnwrap()).toBe(2500);
        expect((await setListedGroups(pool, owner, all, "0"))._unsafeUnwrap()).toBe(0);
        const next = [{ path: "f0000", key: "g2" }, ...all.slice(1, 1200)];
        expect((await setListedGroups(pool, owner, next, "0"))._unsafeUnwrap()).toBe(1301);
        const { rows } = await pool.query(
            "SELECT group_key, count(*)::int AS n FROM cortex_listed_files WHERE index_root_id = 'src1' GROUP BY 1 ORDER BY 1 NULLS LAST",
        );
        expect(rows).toEqual([
            { group_key: "g1", n: 1199 },
            { group_key: "g2", n: 1 },
            { group_key: null, n: 1300 },
        ]);
    });

    it("deletes the items of a removed index root with its profile, and a late writer writes nothing", async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('gone-root', 'pending')");
        const drive = "gone-root";
        (await upsertListedFiles(pool, drive, [listed("a.csv")]))._unsafeUnwrap();

        (await deleteIndexRootProfiles(pool, ["gone-root"]))._unsafeUnwrap();
        expect(await listedRows(drive)).toEqual([]);

        const late = await upsertListedFiles(pool, drive, [listed("late.csv")]);
        expect(await listedRows(drive)).toEqual([]);
        expect(late._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_listed_files_index_root_fkey" });
    });

    it("finds folder datasets and checks whether each folder contains other files", async () => {
        const files: ListedFile[] = [
            { ...listed("cells.zarr"), kind: "dataset", dataset: "zarr", members: 40 },
            { ...listed("sc"), kind: "dataset", dataset: "10x", members: 3 },
            listed("sc/qc/metrics.csv"),
            { ...listed("s1"), kind: "dataset", dataset: "dicom", members: 2, anySliceName: false },
            listed("s10/a.csv"),
            listed("plain.csv"),
            { ...listed("reads.bam"), kind: "dataset", dataset: "indexed", members: 2 },
        ];
        await look(root, ...files);
        const paths = [...files.map((file) => file.path), "missing"];
        const found = (await queryDatasets(pool, { kind: "index_root", indexRootId: root }, paths))._unsafeUnwrap();
        expect(found).toEqual(
            new Map([
                ["cells.zarr", { kind: "zarr", files: 40, sizeBytes: 10, otherFiles: false }],
                ["sc", { kind: "10x", files: 3, sizeBytes: 10, otherFiles: true }],
                ["s1", { kind: "dicom", files: 2, sizeBytes: 10, otherFiles: false }],
            ]),
        );
        expect((await queryDatasets(pool, { kind: "index_root", indexRootId: "src2" }, paths))._unsafeUnwrap()).toEqual(new Map());
    });

    it("keeps the slice name rule through successive DICOM listings", async () => {
        const path = "series";
        for (const [version, anySliceName] of [
            ["v1", true],
            ["v2", false],
            ["v3", true],
        ] as const) {
            await look(root, { ...listed(path, version), kind: "dataset", dataset: "dicom", members: 3, anySliceName });
            expect((await readListedPage(pool, root, null))._unsafeUnwrap()).toEqual([
                { path, version, sizeBytes: 10, kind: "dataset", dataset: "dicom", members: 3, anySliceName, fileKey: null },
            ]);
        }
    });
});

describe("the key of a file", () => {
    it("keeps the key of a listed file, and reads it", async () => {
        const owner = "src1";
        (await upsertListedFiles(pool, owner, [listed("a.csv", "v1", { fileKey: "k1" }), listed("b.csv")]))._unsafeUnwrap();

        const page = (await readListedPage(pool, owner, null))._unsafeUnwrap();

        expect(page.map(({ path, fileKey }) => ({ path, fileKey }))).toEqual([
            { path: "a.csv", fileKey: "k1" },
            { path: "b.csv", fileKey: null },
        ]);
    });

    it("writes a key that is new for a file of the same version, and keeps what a reader found", async () => {
        const owner = "src1";
        (await upsertListedFiles(pool, owner, [listed("a.csv")]))._unsafeUnwrap();
        (await writeListedColumns(pool, owner, [{ path: "a.csv", version: "v1", columns: ["gene"] }]))._unsafeUnwrap();
        const before = presentAt(await keyRows(owner), 0, "the item");

        expect((await upsertListedFiles(pool, owner, [listed("a.csv", "v1", { fileKey: "k1" })]))._unsafeUnwrap().written).toBe(1);

        expect(await keyRows(owner)).toEqual([{ path: "a.csv", file_key: "k1", columns: ["gene"], changed_at: before.changed_at }]);
        expect((await upsertListedFiles(pool, owner, [listed("a.csv", "v1", { fileKey: "k1" })]))._unsafeUnwrap().written).toBe(0);
    });

    it("takes no key that no file can have as a key", async () => {
        const owner = "src1";
        const bad = ["", "k".repeat(201), "a\u0000b"];
        (
            await upsertListedFiles(
                pool,
                owner,
                bad.map((fileKey, at) => listed(`${at}.csv`, "v1", { fileKey })),
            )
        )._unsafeUnwrap();

        expect((await keyRows(owner)).map((row) => row.file_key)).toEqual([null, null, null]);
    });
});

describe("writeListedKeys", () => {
    it("sets a key only on a listed file that has none and has the read version", async () => {
        await look("src1", listed("a.csv"), listed("b.csv", "v1", { fileKey: "kb" }), listed("c.csv", "v2"));
        const before = await keyRows("src1");

        const keys = [
            { path: "a.csv", version: "v1", fileKey: "ka" },
            { path: "b.csv", version: "v1", fileKey: "new" },
            { path: "c.csv", version: "v1", fileKey: "kc" },
            { path: "none.csv", version: "v1", fileKey: "kn" },
        ];
        (await writeListedKeys(pool, "src1", keys))._unsafeUnwrap();
        (await writeListedKeys(pool, "absent", keys))._unsafeUnwrap();

        expect(await keyRows("src1")).toEqual([
            { ...presentAt(before, 0, "a.csv"), file_key: "ka" },
            presentAt(before, 1, "b.csv"),
            presentAt(before, 2, "c.csv"),
        ]);
    });

    it("takes no key that no file can have as a key", async () => {
        await look("src1", listed("a.csv"));

        (await writeListedKeys(pool, "src1", [{ path: "a.csv", version: "v1", fileKey: "a\u0000b" }]))._unsafeUnwrap();

        expect((await keyRows("src1")).map((row) => row.file_key)).toEqual([null]);
    });
});

describe("the plan of a write", () => {
    it("compares no set of rows with each file directly after a mass write, before the statistics know the index root", async () => {
        const count = 40_000;
        const page = 1000;
        for (const table of ["cortex_listed_files", "cortex_outputs"]) {
            await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        }
        await pool.query(
            `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, columns, hash, thread_id, file_key, stored_version)
             SELECT 'a1', 'o/' || g || '.csv', 'thread', 'file', 1, '{gene}', 'h', 't1', 'other' || g, 'v1' FROM generate_series(1, $1::int) g`,
            [count],
        );
        await pool.query(
            `INSERT INTO cortex_listed_files (index_root_id, path, version, size_bytes, shape, modified_at)
             SELECT 'src1', g || '.csv', 'v1', 1, 'file', now() FROM generate_series(1, $1::int) g`,
            [count],
        );
        const sent: QueryConfig[] = [];
        const recording: Querier = {
            query: (config) => {
                if (typeof config !== "string") sent.push(config);
                return Promise.resolve({ rows: [], rowCount: 0 });
            },
        };
        const paths = Array.from({ length: page }, (_, i) => `${i + 1}.csv`);
        // The first look at new files with no key, then the look that gives listed files their first key.
        (
            await upsertListedFiles(
                recording,
                "src2",
                paths.map((path) => listed(path)),
            )
        )._unsafeUnwrap();
        (
            await upsertListedFiles(
                recording,
                "src1",
                paths.map((path) => listed(path, "v1", { fileKey: `k${path}` })),
            )
        )._unsafeUnwrap();
        type PlanNode = { "Rows Removed by Filter"?: number; "Rows Removed by Join Filter"?: number; "Actual Loops": number; Plans?: PlanNode[] };
        const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

        const thrownAway: number[] = [];
        for (const statement of sent) {
            const { rows } = await pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.values);
            const nodes = rows.flatMap((row) => nodesOf(row["QUERY PLAN"][0].Plan));
            thrownAway.push(
                nodes.reduce(
                    (sum, node) => sum + ((node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Join Filter"] ?? 0)) * node["Actual Loops"],
                    0,
                ),
            );
        }

        expect(thrownAway).toHaveLength(2);
        expect(thrownAway.filter((rows) => rows >= 10 * page)).toEqual([]);
    }, 30_000);
});

describe("the plan of a page", () => {
    const page = 1000;
    // With fewer rows and no statistics, the planner reads the whole table, whatever the form of the read.
    const large = 40_000;

    beforeEach(async () => {
        for (const table of ["cortex_listed_files", "cortex_file_notes"]) {
            await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        }
    });

    /** List `count` files in an index root, each with a key and with the words of a profile on it. */
    async function fill(indexRootId: string, count: number): Promise<void> {
        (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
        await pool.query(
            `INSERT INTO cortex_listed_files (index_root_id, path, version, size_bytes, shape, modified_at, file_key)
             SELECT $1, 'f' || lpad(g::text, 6, '0'), 'v1', 1, 'file', now(), $1 || '-' || g FROM generate_series(1, $2::int) g`,
            [indexRootId, count],
        );
        await pool.query(
            `INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, kind, words, text_digest, embedding)
             SELECT $1 || '-' || g, $1, 1, 'item', 'document', 'w', 'd', '[1]'::vector
             FROM generate_series(1, $2::int) g`,
            [indexRootId, count],
        );
    }

    /** Run a read, and give the count of the listed rows that each of its statements read. */
    async function listedRowsRead(read: (q: Querier) => ResultAsync<unknown, DbError>): Promise<number[]> {
        const { querier, statements } = planRecording(pool);
        (await read(querier))._unsafeUnwrap();
        return statements.filter(({ text }) => text.includes("cortex_listed_files")).map(({ plan }) => rowsRead(plan, "cortex_listed_files"));
    }

    async function mostListedRows(read: (q: Querier) => ResultAsync<unknown, DbError>): Promise<number> {
        return Math.max(0, ...(await listedRowsRead(read)));
    }

    /** Each page of the listing of an index root, as a look reads them. */
    function readListing(q: Querier, indexRootId: string, after: string | null = null): ResultAsync<unknown, DbError> {
        return readListedPage(q, indexRootId, after).andThen((files) => {
            const last = files.at(-1);
            return files.length < page || last === undefined ? okAsync(undefined) : readListing(q, indexRootId, last.path);
        });
    }

    const name = (at: number): string => `f${String(at).padStart(6, "0")}`;

    /** A middle page and the last page of `root` read about a page, and give no row of another index root. */
    async function expectPagesOf(root: string): Promise<void> {
        for (const [after, first, length] of [
            [name(large / 2), name(large / 2 + 1), page],
            [name(large - 10), name(large - 9), 10],
        ] as const) {
            const rows = (await readListedPage(pool, root, after))._unsafeUnwrap();
            expect([rows.length, rows[0]?.path, rows.at(-1)?.path]).toEqual([length, first, name(Number(first.slice(1)) + length - 1)]);
            expect(await mostListedRows((q) => readListedPage(q, root, after))).toBeLessThanOrEqual(2 * page);
        }
    }

    it("reads the rows of an index root about one time over all its pages, at two sizes with no statistics", async () => {
        const sizes = { src1: 30_000, src2: 60_000 };
        const reads = { listing: readListing, words: readProfileWords, digests: queryEmbeddedDigests };
        for (const [root, count] of Object.entries(sizes)) await fill(root, count);

        const passes: Record<string, number> = {};
        for (const [root, count] of Object.entries(sizes)) {
            for (const [read, run] of Object.entries(reads)) {
                const rows = (await listedRowsRead((q) => run(q, root))).reduce((sum, each) => sum + each, 0);
                passes[`${read} of ${count}`] = Math.round((10 * rows) / count) / 10;
            }
        }

        expect(passes).toEqual({
            "listing of 30000": 1,
            "words of 30000": 1,
            "digests of 30000": 1,
            "listing of 60000": 1,
            "words of 60000": 1,
            "digests of 60000": 1,
        });
    }, 60_000);

    it("reads about a page of a large index root with no statistics", async () => {
        await fill("src1", large);
        await fill("src2", 3 * page);

        await expectPagesOf("src1");
    }, 60_000);

    it("reads about a page of a large index root that the statistics do not know, between known roots and after each", async () => {
        await fill("src1", 3 * page);
        await fill("src3", 3 * page);
        await pool.query("ANALYZE cortex_listed_files, cortex_file_notes");
        await fill("src2", large);
        await expectPagesOf("src2");

        await fill("src4", large);
        await fill("src5", 3 * page);
        await expectPagesOf("src4");
    }, 60_000);

    it("reads about a page for each page of the words of a profile, in both states of the statistics", async () => {
        await fill("src1", 3 * page);
        await fill("src3", 3 * page);
        const reads = [(q: Querier) => readProfileWords(q, "src2"), (q: Querier) => queryEmbeddedDigests(q, "src2")];
        await fill("src2", large);
        for (const read of reads) expect(await mostListedRows(read)).toBeLessThanOrEqual(2 * page);

        // A drive with no words: the one page reads each of its files, and no file of the drive after it.
        await pool.query("DELETE FROM cortex_file_notes WHERE index_root_id = 'src1'");
        expect(await mostListedRows((q) => readProfileWords(q, "src1"))).toBeLessThanOrEqual(3 * page);

        await pool.query("DELETE FROM cortex_listed_files WHERE index_root_id = 'src2'");
        await pool.query("DELETE FROM cortex_file_notes WHERE index_root_id = 'src2'");
        // The statistics of now do not know the index root that comes next.
        await pool.query("VACUUM ANALYZE cortex_listed_files, cortex_file_notes");
        await fill("src2", large);
        for (const read of reads) expect(await mostListedRows(read)).toBeLessThanOrEqual(2 * page);
    }, 120_000);
});

describe("queryListedFilePaths", () => {
    const at = (indexRootId: string, ...paths: string[]) => paths.map((path) => ({ indexRootId, path }));
    const dataset = (path: string, shape: FolderShape | { readonly dataset: "indexed" }): ListedFile => ({
        ...listed(path),
        kind: "dataset",
        members: 2,
        ...shape,
    });
    const indexed = (path: string): ListedFile => dataset(path, { dataset: "indexed" });

    it("gives the files that their index root lists, also one with its index, and no folder dataset", async () => {
        await look(
            "src1",
            listed("a.csv"),
            indexed("a.bam"),
            dataset("cells.zarr", { dataset: "zarr" }),
            dataset("matrix", { dataset: "10x" }),
            dataset("series", { dataset: "dicom", anySliceName: true }),
        );
        await look("src2", listed("b.csv"));
        const places = at("src1", "a.csv", "b.csv", "a.bam", "cells.zarr", "cells.zarr/0", "matrix", "series", "a\u0000b", "a\ud800b");

        expect((await queryListedFilePaths(pool, places))._unsafeUnwrap()).toEqual(at("src1", "a.csv", "a.bam"));
        expect((await queryListedFilePaths(pool, at("src2", "b.csv")))._unsafeUnwrap()).toEqual(at("src2", "b.csv"));
    });

    it("gives an index file only when its index root lists the data file with an index", async () => {
        const longest = `${"p".repeat(PATH_MAX_BYTES - ".bam".length)}.bam`;
        await look("src1", indexed("a.bam"), indexed(longest), listed("plain.bam"), dataset("matrix", { dataset: "10x" }));
        await look("src2", indexed("other.bam"));
        const shown = at("src1", "a.bam.bai", "a.bai", `${longest}.bai`);
        const hidden = at("src1", "plain.bam.bai", "plain.bai", "other.bam.bai", "other.bai", "matrix.idx", "a.bam.md5", "a.bam/b.bai", "a\u0000.bam.bai");

        expect((await queryListedFilePaths(pool, [...hidden, ...shown]))._unsafeUnwrap()).toEqual(shown);
        expect((await queryListedFilePaths(pool, at("src2", "a.bam.bai", "other.bai")))._unsafeUnwrap()).toEqual(at("src2", "other.bai"));
    });

    it("gives each file of a listing one time, also when a data file and its index files are asked together", async () => {
        const paths = [
            "a.bam",
            "a.bam.bai",
            "a.bai",
            "b.BAM",
            "b.bai",
            "c.cram",
            "c.crai",
            "d.vcf.gz",
            "d.vcf.gz.tbi",
            "e.fa.gz",
            "e.fa.gz.fai",
            "e.fa.gz.gzi",
        ];
        const dataFiles = [...indexFilesOf(paths.map((path) => ({ path }))).keys()];
        expect(dataFiles).toEqual(["a.bam", "b.BAM", "c.cram", "d.vcf.gz", "e.fa.gz"]);
        await look("src1", ...dataFiles.map(indexed));

        expect((await queryListedFilePaths(pool, at("src1", ...paths)))._unsafeUnwrap()).toEqual(at("src1", ...paths));
    });

    it("gives an index file one time when the rows of two pages show it", async () => {
        await look("src1", indexed("ref.fa"), indexed("ref.fasta"));
        // The page ends after `ref.fai`, `ref`, and `ref.fa`, and `ref.fasta` is in the next one.
        const places = at("src1", ...Array.from({ length: ITEM_PAGE_ROWS - 3 }, (_, n) => `f${String(n)}`), "ref.fai");
        const { querier, calls } = countingQuerier(pool);

        expect((await queryListedFilePaths(querier, places))._unsafeUnwrap()).toEqual(at("src1", "ref.fai"));
        expect(calls()).toBe(2);
    });

    it("sends one statement for each page and none for an empty list, and reads no other file with no statistics", async () => {
        const all = 5 * ITEM_PAGE_ROWS;
        await pool.query({
            text: `INSERT INTO cortex_listed_files (index_root_id, path, version, shape, members, size_bytes, modified_at)
                   SELECT 'src1', 'f' || n, 'v1', 'file', NULL::int, 1, now() FROM generate_series(1, $1::int) n
                   UNION ALL SELECT 'src1', 'f' || n || '.vcf.gz', 'v1', 'indexed', 2, 1, now() FROM generate_series(1, $1::int) n`,
            values: [all],
        });
        const places = Array.from({ length: ITEM_PAGE_ROWS + 1 }, (_, n) => ({ indexRootId: "src1", path: `f${String(n + 1)}` }));
        const { querier, calls } = countingQuerier(pool);

        expect((await queryListedFilePaths(querier, []))._unsafeUnwrap()).toEqual([]);
        expect(calls()).toBe(0);
        expect((await queryListedFilePaths(querier, places))._unsafeUnwrap()).toHaveLength(places.length);
        expect(calls()).toBe(2);

        const recording = planRecording(pool);
        (await queryListedFilePaths(recording.querier, places))._unsafeUnwrap();
        expect(recording.statements.map(({ plan }) => rowsRead(plan, "cortex_listed_files"))).toEqual([ITEM_PAGE_ROWS, 1]);

        // Each index file is two places: its own path, and the one path that its data file can have.
        const indexes = places.slice(0, ITEM_PAGE_ROWS).map(({ indexRootId, path }) => ({ indexRootId, path: `${path}.vcf.gz.tbi` }));
        const ofIndexes = planRecording(pool);
        expect((await queryListedFilePaths(ofIndexes.querier, indexes))._unsafeUnwrap()).toEqual(indexes);
        expect(ofIndexes.statements.map(({ plan }) => rowsRead(plan, "cortex_listed_files"))).toEqual([ITEM_PAGE_ROWS / 2, ITEM_PAGE_ROWS / 2]);
    });
});
