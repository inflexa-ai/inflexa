/** `recordStoredFiles`, the key of a listed file, and the removal of a drive. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertStepNotes } from "../file-notes.js";
import { deleteIndexRootProfiles, ensureIndexRootRow } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { upsertListedFiles, type ListedFile } from "../listed-files.js";
import { recordStoredFiles, upsertStepOutputs, type OutputOf, type StoredFile } from "../outputs.js";
import { begin, blockedBehind } from "./__fixtures__/locks.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    const schema = await withSchema("outputs_stored");
    pool = schema.pool;
    drop = schema.drop;
    await initCortexState(pool);
    (await ensureIndexRootRow(pool, "src1"))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

const OWNER = { kind: "analysis", analysisId: "a1", projectId: "p1" } as const;
const PLACE = { analysisId: "a1", indexRootId: "src1", folder: "out/a1" };
const CSV = "runs/r1/de/output/de.csv";
const STORE = "runs/r1/de/output/cells.zarr";

function output(path: string, shape: "file" | "zarr" = "file"): OutputOf<"step"> {
    const facts = {
        path,
        sizeBytes: 120,
        format: null,
        columns: shape === "file" ? ["gene", "padj"] : null,
        origin: {
            by: "step",
            runId: "r1",
            stepId: "de",
            stepTitle: "de",
            role: "output",
            hash: "sha256:a",
            artifactType: "output",
            template: null,
            linkTarget: null,
        },
    } as const;
    return shape === "file" ? { ...facts, kind: "file" } : { ...facts, kind: "dataset", dataset: "zarr", members: 3 };
}

async function seed(...outputs: OutputOf<"step">[]): Promise<void> {
    (await upsertStepOutputs(pool, OWNER, outputs))._unsafeUnwrap();
}

async function words(path: string, text: string): Promise<void> {
    await pool.query("INSERT INTO cortex_file_notes (analysis_id, path, target, words, kind) VALUES ('a1', $1, 'item', $2, 'other')", [path, text]);
}

function stored(path: string, fileKey: string | null, sizeBytes = 120, version = "v3"): StoredFile {
    return { path, version, sizeBytes, fileKey };
}

async function record(...files: StoredFile[]): Promise<void> {
    (await recordStoredFiles(pool, PLACE, files))._unsafeUnwrap();
}

function listed(path: string, fileKey: string | null, version = "v3", columns: string[] | null = null): ListedFile {
    return { kind: "file", path, sizeBytes: 120, format: null, columns, version, modifiedAt: "2026-12-01T00:00:00.000Z", fileKey };
}

const rowsOf = async (text: string): Promise<unknown[]> => (await pool.query<Record<string, unknown>>(text)).rows;
const outputs = (): Promise<unknown[]> => rowsOf("SELECT path, file_key, stored_version FROM cortex_outputs ORDER BY path");
const notes = (): Promise<unknown[]> => rowsOf("SELECT file_key, path, words FROM cortex_file_notes ORDER BY words");
const listing = (): Promise<unknown[]> => rowsOf("SELECT path, shape, file_key, version, columns FROM cortex_listed_files ORDER BY index_root_id, path");

describe("recordStoredFiles", () => {
    it("writes the key and the version on the output, moves its words to the key, and lists the file", async () => {
        await seed(output(CSV));
        await words(CSV, "of the step");

        await record(stored(CSV, "k1"));

        expect(await outputs()).toEqual([{ path: CSV, file_key: "k1", stored_version: "v3" }]);
        expect(await notes()).toEqual([{ file_key: "k1", path: null, words: "of the step" }]);
        expect(await listing()).toEqual([{ path: `out/a1/${CSV}`, shape: "file", file_key: "k1", version: "v3", columns: ["gene", "padj"] }]);
    });

    it("replaces the words that the key had", async () => {
        await seed(output(CSV));
        await pool.query(
            "INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, words, kind) VALUES ('k1', 'src1', 1, 'item', 'old', 'other')",
        );
        await words(CSV, "of the step");

        await record(stored(CSV, "k1"));

        expect(await notes()).toEqual([{ file_key: "k1", path: null, words: "of the step" }]);
    });

    it("keeps the words on the output, and removes no key, for a null key", async () => {
        await seed(output(CSV), output("runs/r1/de/output/x.csv"));
        await words(CSV, "of the step");
        await record(stored(CSV, null), stored("runs/r1/de/output/x.csv", "k2"));
        await record(stored("runs/r1/de/output/x.csv", null));

        expect(await outputs()).toEqual([
            { path: CSV, file_key: null, stored_version: "v3" },
            { path: "runs/r1/de/output/x.csv", file_key: "k2", stored_version: "v3" },
        ]);
        expect(await notes()).toEqual([{ file_key: null, path: CSV, words: "of the step" }]);
    });

    it("changes and lists nothing for another size", async () => {
        await seed(output(CSV));
        await record(stored(CSV, "k1", 121));

        expect(await outputs()).toEqual([{ path: CSV, file_key: null, stored_version: null }]);
        expect(await listing()).toEqual([]);
    });

    it("gives a dataset the key of its entry file, and lists the folder", async () => {
        await seed(output(STORE, "zarr"));
        await words(STORE, "of the store");

        await record(stored(`${STORE}/.zattrs`, "k-attrs", 2), stored(`${STORE}/X/0.0`, "k-chunk", 9), stored(`${STORE}/zarr.json`, "k-meta", 5));

        expect(await outputs()).toEqual([{ path: STORE, file_key: "k-meta", stored_version: null }]);
        expect(await notes()).toEqual([{ file_key: "k-meta", path: null, words: "of the store" }]);
        expect(await listing()).toEqual([{ path: `out/a1/${STORE}`, shape: "zarr", file_key: "k-meta", version: "v3", columns: null }]);
    });

    it("lists no file of an index root with no profile row, and still writes the output", async () => {
        await seed(output(CSV));
        (await recordStoredFiles(pool, { ...PLACE, indexRootId: "gone" }, [stored(CSV, "k1")]))._unsafeUnwrap();

        expect(await outputs()).toEqual([{ path: CSV, file_key: "k1", stored_version: "v3" }]);
        expect(await listing()).toEqual([]);
    });

    it("gives one row with the key and the columns in each order of the listing and the record", async () => {
        await seed(output(CSV));
        (await upsertListedFiles(pool, "src1", [listed(`out/a1/${CSV}`, null)]))._unsafeUnwrap();
        await record(stored(CSV, "k1"));
        (await upsertListedFiles(pool, "src1", [listed(`out/a1/${CSV}`, null)]))._unsafeUnwrap();

        expect(await listing()).toEqual([{ path: `out/a1/${CSV}`, shape: "file", file_key: "k1", version: "v3", columns: ["gene", "padj"] }]);
    });
});

describe("the listed row of a stored output", () => {
    it("deletes no mark of a key whose file gets no listed row, because its path is too long there", async () => {
        const path = `runs/r1/de/output/${"x".repeat(1000)}.csv`;
        await seed(output(path));
        await pool.query("INSERT INTO cortex_gone_files (organization_id, file_key) VALUES ('o1', 'k1'), ('o1', 'k2')");
        await seed(output(CSV));

        await record(stored(path, "k1"), stored(CSV, "k2"));

        expect(await rowsOf("SELECT file_key FROM cortex_gone_files")).toEqual([{ file_key: "k1" }]);
    });

    it("gives a listed file the shape and the facts of the dataset that the output is", async () => {
        (await upsertListedFiles(pool, "src1", [{ ...listed(`out/a1/${STORE}`, "k-old", "v1", ["old"]), format: "bin", sizeBytes: 1 }]))._unsafeUnwrap();
        await seed({ ...output(STORE, "zarr"), format: "zarr" });

        await record(stored(`${STORE}/zarr.json`, "k-meta", 5));

        expect(
            await rowsOf("SELECT shape, members, any_slice_name, size_bytes::int AS size, format, columns, version, file_key FROM cortex_listed_files"),
        ).toEqual([{ shape: "zarr", members: 3, any_slice_name: false, size: 120, format: "zarr", columns: null, version: "v3", file_key: "k-meta" }]);
    });
});

describe("the key of a listed file", () => {
    it("stays for a null key of the same version, and goes with a new version", async () => {
        const write = async (file: ListedFile): Promise<void> => {
            (await upsertListedFiles(pool, "src1", [file]))._unsafeUnwrap();
        };
        await write(listed("a.csv", "k1", "v1"));
        await write({ ...listed("a.csv", null, "v1"), modifiedAt: "2026-12-02T00:00:00.000Z" });
        expect(await listing()).toEqual([{ path: "a.csv", shape: "file", file_key: "k1", version: "v1", columns: null }]);

        await write(listed("a.csv", null, "v2"));
        expect(await listing()).toEqual([{ path: "a.csv", shape: "file", file_key: null, version: "v2", columns: null }]);
    });

    it("deletes the mark of each key that a look writes, and no other mark", async () => {
        await pool.query("INSERT INTO cortex_gone_files (organization_id, file_key) VALUES ('o1', 'k1'), ('o2', 'k1'), ('o1', 'k2')");
        (await upsertListedFiles(pool, "src1", [listed("a.csv", "k1")]))._unsafeUnwrap();

        expect(await rowsOf("SELECT file_key FROM cortex_gone_files")).toEqual([{ file_key: "k2" }]);
    });
});

describe("the removal of a drive", () => {
    it("deletes the words of its profile and the downloads, but not those of a file that another drive lists, nor of a step", async () => {
        (await ensureIndexRootRow(pool, "src2"))._unsafeUnwrap();
        (await upsertListedFiles(pool, "src1", [listed("a.csv", "k-own"), listed("b.csv", "k-both")]))._unsafeUnwrap();
        (await upsertListedFiles(pool, "src2", [listed("b.csv", "k-both")]))._unsafeUnwrap();
        await pool.query(
            `INSERT INTO cortex_file_notes (file_key, index_root_id, generation, analysis_id, target, words, kind) VALUES
               ('k-own', 'src1', 1, NULL, 'item', 'own', 'other'),
               ('k-both', 'src1', 1, NULL, 'item', 'both', 'other'),
               ('k-moved-away', 'src1', 1, NULL, 'item', 'written for src1', 'other'),
               ('k-step', NULL, NULL, 'a1', 'item', 'of a step', 'other')`,
        );
        await pool.query(
            `INSERT INTO cortex_downloads (file_key, index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
             SELECT k, 'src1', k, 'v', 1, k, k, 1, '{}', 'a1' FROM unnest(ARRAY['k-own', 'k-both']) AS k`,
        );

        expect((await deleteIndexRootProfiles(pool, ["src1"]))._unsafeUnwrap()).toBe(1);

        expect(await rowsOf("SELECT words FROM cortex_file_notes ORDER BY words")).toEqual([{ words: "both" }, { words: "of a step" }]);
        expect(await rowsOf("SELECT file_key FROM cortex_downloads")).toEqual([{ file_key: "k-both" }]);
        expect(await rowsOf("SELECT path FROM cortex_listed_files")).toEqual([{ path: "b.csv" }]);
    });
});

describe("recordStoredFiles beside another writer", () => {
    it("leaves one note on the key when a write of words holds the output", async () => {
        await seed(output(CSV));
        const writer = await begin(pool);
        (
            await upsertStepNotes(writer.client, OWNER, [
                { note: { target: "item", path: CSV, note: { description: "late words", kind: "other" } }, embedding: null, textDigest: null },
            ])
        )._unsafeUnwrap();

        const recorded = record(stored(CSV, "k1"));
        try {
            await blockedBehind(pool, writer.pid, 1);
        } finally {
            await writer.client.query("COMMIT");
            writer.client.release();
        }
        await recorded;

        expect(await notes()).toEqual([{ file_key: "k1", path: null, words: "late words" }]);
    });

    it("locks the outputs in the order of the paths, as a write of words does", async () => {
        const paths = ["runs/r1/de/output/a.csv", "runs/r1/de/output/b.csv"] as const;
        // The rows lie in the reverse order of the paths, thus a scan of the table meets the last path first.
        await seed(output(paths[1]));
        await seed(output(paths[0]));
        const writer = await begin(pool);
        const take = (path: string) => writer.client.query("SELECT FROM cortex_outputs WHERE path = $1 FOR NO KEY UPDATE", [path]);
        let recorded: Promise<void> | undefined;
        try {
            await take(paths[0]);
            recorded = record(stored(paths[1], "kb"), stored(paths[0], "ka"));
            await blockedBehind(pool, writer.pid, 1);
            await take(paths[1]);
        } finally {
            await writer.client.query("COMMIT");
            writer.client.release();
        }
        await recorded;

        expect(await outputs()).toEqual([
            { path: paths[0], file_key: "ka", stored_version: "v3" },
            { path: paths[1], file_key: "kb", stored_version: "v3" },
        ]);
    });

    it("does not deadlock with a removal of its drive", async () => {
        await seed(output(CSV));
        await words(CSV, "of the step");
        await pool.query(
            "INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, words, kind) VALUES ('k1', 'src1', 1, 'item', 'old', 'other')",
        );
        const remover = await begin(pool);
        await remover.client.query("SELECT FROM cortex_index_root_profiles WHERE index_root_id = 'src1' FOR UPDATE");

        const recorded = record(stored(CSV, "k1"));
        try {
            await blockedBehind(pool, remover.pid, 1);
            (await deleteIndexRootProfiles(remover.client, ["src1"]))._unsafeUnwrap();
            await remover.client.query("COMMIT");
        } finally {
            remover.client.release();
        }
        await recorded;

        expect(await notes()).toEqual([{ file_key: "k1", path: null, words: "of the step" }]);
    });

    it("keeps the key of the entry file of a series when a later call holds a part of it", async () => {
        const series = "runs/r1/de/output/series";
        await seed({ ...output(series), kind: "dataset", dataset: "dicom", members: 3, anySliceName: false, columns: null });
        await record(stored(`${series}/1.dcm`, "k-1"), stored(`${series}/2.dcm`, "k-2"), stored(`${series}/3.dcm`, "k-3"));
        await record(stored(`${series}/2.dcm`, "k-2"), stored(`${series}/3.dcm`, "k-3"));

        expect(await outputs()).toEqual([{ path: series, file_key: "k-1", stored_version: null }]);
    });

    it("takes no key for a store from a call that does not hold its metadata", async () => {
        await seed(output(STORE, "zarr"));
        await record(stored(`${STORE}/.zattrs`, "k-attrs", 2), stored(`${STORE}/X`, "k-x", 9));

        expect(await outputs()).toEqual([{ path: STORE, file_key: null, stored_version: null }]);
    });
});

describe("recordStoredFiles of a listed row and of a call", () => {
    it("lets a write of words on the key finish first, and then puts the moved words on it", async () => {
        await seed(output(CSV));
        await words(CSV, "of the step");
        const writer = await begin(pool);
        await writer.client.query(
            "INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, words, kind) VALUES ('k1', 'src1', 1, 'item', 'of a profile', 'other')",
        );

        const recorded = record(stored(CSV, "k1"));
        try {
            await blockedBehind(pool, writer.pid, 1);
        } finally {
            await writer.client.query("COMMIT");
            writer.client.release();
        }
        await recorded;

        expect(await notes()).toEqual([{ file_key: "k1", path: null, words: "of the step" }]);
    });

    it("takes the old key from a listed file that gets another version and no key", async () => {
        await seed(output(CSV));
        (await upsertListedFiles(pool, "src1", [listed(`out/a1/${CSV}`, "k-old", "v1")]))._unsafeUnwrap();

        await record(stored(CSV, null));

        expect(await rowsOf("SELECT file_key, version FROM cortex_listed_files")).toEqual([{ file_key: null, version: "v3" }]);
    });

    it("keeps the key of a listed dataset when the entry is a file", async () => {
        await seed(output(CSV));
        (await upsertListedFiles(pool, "src1", [{ ...listed(`out/a1/${CSV}`, "k-set", "v1"), kind: "dataset", dataset: "zarr", members: 2 }]))._unsafeUnwrap();

        await record(stored(CSV, "k1"));

        expect(await rowsOf("SELECT shape, file_key, version FROM cortex_listed_files")).toEqual([{ shape: "zarr", file_key: "k-set", version: "v1" }]);
    });

    it("gives no entry for a folder at the path of a file of the call", async () => {
        await seed(output(CSV));

        await record(stored(CSV, "k1"), stored(`${CSV}/x`, "k2"));

        expect(await outputs()).toEqual([{ path: CSV, file_key: "k1", stored_version: "v3" }]);
    });
});

describe("the order of the locks of a removal of a drive", () => {
    it("locks the profile row before the words", async () => {
        (await upsertListedFiles(pool, "src1", [listed("a.csv", "k1")]))._unsafeUnwrap();
        await pool.query(
            "INSERT INTO cortex_file_notes (file_key, index_root_id, generation, target, words, kind) VALUES ('k1', 'src1', 1, 'item', 'w', 'other')",
        );
        const look = await begin(pool);
        await look.client.query("SELECT FROM cortex_index_root_profiles WHERE index_root_id = 'src1' FOR KEY SHARE");

        const removed = deleteIndexRootProfiles(pool, ["src1"]);
        try {
            await blockedBehind(pool, look.pid, 1);
            await look.client.query("SELECT FROM cortex_file_notes WHERE file_key = 'k1' FOR UPDATE");
        } finally {
            await look.client.query("COMMIT");
            look.client.release();
        }

        expect((await removed)._unsafeUnwrap()).toBe(1);
    });
});
