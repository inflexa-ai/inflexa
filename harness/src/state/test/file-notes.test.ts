/**
 * The notes of agents (`cortex_file_notes`): the checks of the table, the upsert of the notes of a step, and the
 * replace of the notes of a profile with its generation.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import type { FileNote } from "../../contracts/file-notes.js";
import {
    hasUnembeddedNote,
    noteKeyOf,
    queryEmbeddedDigests,
    queryFileNotes,
    replaceProfileNotes,
    setItemGroups,
    upsertNotes,
    type FileNotesAccess,
    type NoteWrite,
    type StoredNote,
} from "../file-notes.js";
import { completeEmpty } from "../__fixtures__/index-root-profiles.js";
import type { Querier } from "../db.js";
import { deleteIndexRootProfiles } from "../index-root-profiles.js";
import {
    deleteListedItems,
    recordStoredFiles,
    upsertListedItems,
    upsertStepItems,
    upsertSynthesisItem,
    type AnalysisOwner,
    type ItemShape,
    type WriteOwner,
} from "../items.js";

let pool: Pool;
let drop: () => Promise<void>;

const ROOT = { kind: "index_root", indexRootId: "src1" } as const;
const ANALYSIS: AnalysisOwner = { kind: "analysis", analysisId: "a1", projectId: "p1" };
const STEP = { runId: "r1", stepId: "s1", stepTitle: "DE" };

beforeEach(async () => {
    const rig = await setupDbosForTests("file_notes");
    pool = rig.pool;
    drop = () => rig.drop();
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('src1', 'pending'), ('src2', 'pending')");
});

afterEach(async () => {
    await drop();
});

async function listedItems(owner: WriteOwner, paths: readonly string[]): Promise<void> {
    const items = paths.map((path) => ({
        path,
        sizeBytes: 1,
        format: "csv",
        columns: null,
        version: "v1",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey: null,
        kind: "file" as const,
    }));
    (await upsertListedItems(pool, owner, items))._unsafeUnwrap();
}

async function stepItems(paths: readonly string[]): Promise<void> {
    const items = paths.map((path) => ({
        path,
        sizeBytes: 1,
        format: null,
        columns: null,
        kind: "file" as const,
        origin: {
            by: "step" as const,
            runId: "r1",
            stepId: "s1",
            stepTitle: "DE",
            role: "output" as const,
            hash: "h",
            artifactType: "output",
            template: null,
            linkTarget: null,
        },
    }));
    (await upsertStepItems(pool, ANALYSIS, items))._unsafeUnwrap();
}

function itemNote(path: string, description = `the file ${path}`, embedding: number[] | null = [1, 0, 0]): NoteWrite {
    return { note: { target: "item", path, note: { description, kind: "result-table" } }, embedding, textDigest: null };
}

function groupNote(key: string, over: Partial<Extract<StoredNote, { target: "group" }>> = {}): NoteWrite {
    return {
        note: {
            target: "group",
            key,
            name: `the group ${key}`,
            pattern: "raw/{sample}.csv",
            files: 3,
            note: { description: `words of ${key}`, kind: "count-matrix", watchOut: "log scale" },
            header: { path: "raw/s1.csv", columns: ["gene", "padj\u0000"] },
            ...over,
        },
        embedding: [0, 1, 0],
        textDigest: null,
    };
}

function dimensionNote(key: string): NoteWrite {
    return {
        note: {
            target: "dimension",
            key,
            name: "visit\u202e",
            seenIn: [{ kind: "name", template: "{visit}.csv", slotIndex: 0, items: ["g1"], values: { distinct: 2, sample: ["v1", "v2\u0007"] } }],
        },
        embedding: [0, 0, 1],
        textDigest: null,
    };
}

async function keysOf(ownerId: string): Promise<string[]> {
    const { rows } = await pool.query<{ key: string }>({ text: "SELECT key FROM cortex_file_notes WHERE owner_id = $1 ORDER BY key", values: [ownerId] });
    return rows.map((row) => row.key);
}

describe("the checks of cortex_file_notes", () => {
    it("refuses a column that the kind does not have, and a missing column that it has", async () => {
        await listedItems(ROOT, ["a.csv"]);
        const insert = (columns: string, values: string): Promise<unknown> =>
            pool.query(`INSERT INTO cortex_file_notes (owner_kind, owner_id, ${columns}) VALUES ('index_root', 'src1', ${values})`);

        await expect(insert("target, key, words, kind, name", "'item', 'a.csv', 'w', 'other', 'n'")).rejects.toMatchObject({
            constraint: "cortex_file_notes_target_check",
        });
        await expect(insert("target, key, name, pattern, files, title", "'group', 'g', 'n', 'p', 1, 't'")).rejects.toMatchObject({
            constraint: "cortex_file_notes_target_check",
        });
        await expect(insert("target, key, words, title", "'text', 'a.csv', 'w', 't'")).rejects.toMatchObject({ constraint: "cortex_file_notes_target_check" });
        await expect(insert("target, key, name, seen_in, title", "'dimension', 'd', 'n', '[]', 't'")).rejects.toMatchObject({
            constraint: "cortex_file_notes_target_check",
        });
        await expect(insert("target, key, name, pattern", "'group', 'g', 'n', 'p'")).rejects.toMatchObject({ constraint: "cortex_file_notes_target_check" });
        await expect(insert("target, key, name", "'dimension', 'd', 'n'")).rejects.toMatchObject({ constraint: "cortex_file_notes_target_check" });
        await expect(insert("target, key, words, kind", "'item', 'none.csv', 'w', 'other'")).rejects.toMatchObject({
            constraint: "cortex_file_notes_item_fkey",
        });
        await expect(insert("target, key, words, kind", "'item', 'a.csv', 'w', 'other'")).resolves.toBeDefined();
        await expect(insert("target, key, words", "'text', 'a.csv', 'w'")).rejects.toMatchObject({ constraint: "cortex_file_notes_pkey" });
    });
});

describe("upsertNotes", () => {
    it("writes the notes of a step, skips a note on a path with no item, and makes the record", async () => {
        await stepItems(["runs/r1/s1/output/a.csv"]);
        await pool.query("DELETE FROM cortex_analysis_projects");

        const written = await upsertNotes(pool, ANALYSIS, [
            itemNote("runs/r1/s1/output/a.csv"),
            itemNote("runs/r1/s1/output/gone.csv"),
            { ...groupNote("runs/r1/s1/g1"), step: STEP },
            itemNote("../x"),
        ]);

        expect(written._unsafeUnwrap()).toEqual({ written: 2, refused: 2 });
        const { rows } = await pool.query(
            "SELECT target, key, words, kind, watch_out, header_columns, run_id, step_title, generation FROM cortex_file_notes ORDER BY key",
        );
        expect(rows).toEqual([
            {
                target: "group",
                key: "runs/r1/s1/g1",
                words: "words of runs/r1/s1/g1",
                kind: "count-matrix",
                watch_out: "log scale",
                header_columns: ["gene", "padj"],
                run_id: "r1",
                step_title: "DE",
                generation: null,
            },
            {
                target: "item",
                key: "runs/r1/s1/output/a.csv",
                words: "the file runs/r1/s1/output/a.csv",
                kind: "result-table",
                watch_out: null,
                header_columns: null,
                run_id: null,
                step_title: null,
                generation: null,
            },
        ]);
        expect((await pool.query("SELECT analysis_id, project_id FROM cortex_analysis_projects")).rows).toEqual([{ analysis_id: "a1", project_id: "p1" }]);
    });

    it("keeps a note with no embedding, a text note of a synthesis, and a group with no note", async () => {
        (
            await upsertSynthesisItem(pool, ANALYSIS, {
                path: "runs/r1/synthesis.json",
                sizeBytes: 1,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();

        const written = await upsertNotes(pool, ANALYSIS, [
            { note: { target: "text", path: "runs/r1/synthesis.json", words: "what the run found\u0000" }, embedding: null, textDigest: null },
            { ...groupNote("g-null", { note: null, header: null }), embedding: null },
        ]);

        expect(written._unsafeUnwrap()).toEqual({ written: 2, refused: 0 });
        const { rows } = await pool.query("SELECT key, words, kind, embedding IS NULL AS bare FROM cortex_file_notes ORDER BY key");
        expect(rows).toEqual([
            { key: "g-null", words: null, kind: null, bare: true },
            { key: "runs/r1/synthesis.json", words: "what the run found", kind: null, bare: true },
        ]);
    });

    it("writes one statement for each 1000 notes, and the later note of one key wins", async () => {
        const paths = Array.from({ length: 1500 }, (_, i) => `f${i}.csv`);
        await listedItems(ROOT, paths);
        const { querier, calls } = countingQuerier(pool);

        const written = await upsertNotes(querier, ROOT, [...paths.map((path) => itemNote(path)), itemNote("f0.csv", "later")]);

        expect(written._unsafeUnwrap()).toEqual({ written: 1500, refused: 0 });
        expect(calls()).toBe(2);
        expect((await pool.query("SELECT words FROM cortex_file_notes WHERE key = 'f0.csv'")).rows).toEqual([{ words: "later" }]);
    });

    it("writes nothing for a removed index root", async () => {
        await listedItems(ROOT, ["a.csv"]);
        (await deleteIndexRootProfiles(pool, ["src1"]))._unsafeUnwrap();

        const written = await upsertNotes(pool, ROOT, [itemNote("a.csv"), groupNote("g")]);

        expect(written.isOk() ? written.value.written : 0).toBe(0);
        expect(await keysOf("src1")).toEqual([]);
    });

    it("loses the note of an item with the item", async () => {
        await listedItems(ROOT, ["a.csv", "b.csv"]);
        (await upsertNotes(pool, ROOT, [itemNote("a.csv"), itemNote("b.csv")]))._unsafeUnwrap();

        (await deleteListedItems(pool, ROOT, ["a.csv"]))._unsafeUnwrap();

        expect(await keysOf("src1")).toEqual(["b.csv"]);
    });
});

describe("replaceProfileNotes", () => {
    it("commits each page before requesting the next and can replace a partial profile after a page source fails", async () => {
        (await replaceProfileNotes(pool, ROOT, [[groupNote("old")]]))._unsafeUnwrap();
        async function* pages(): AsyncGenerator<NoteWrite[]> {
            yield [groupNote("first")];
            expect(await keysOf("src1")).toEqual(["first", "old"]);
            await Promise.reject(new Error("the page source failed"));
        }

        await expect(
            replaceProfileNotes(pool, ROOT, pages()).match(
                () => "ok",
                () => "err",
            ),
        ).rejects.toThrow("the page source failed");
        expect(await keysOf("src1")).toEqual(["first", "old"]);
        expect((await replaceProfileNotes(pool, ROOT, [[groupNote("first")]]))._unsafeUnwrap()).toMatchObject({
            written: 1,
            refused: 0,
            deleted: 1,
        });
        expect(await keysOf("src1")).toEqual(["first"]);
    });

    it("keeps each older note when the caller says so, and the next replace with no such word deletes them", async () => {
        (await replaceProfileNotes(pool, ROOT, [[groupNote("old")]]))._unsafeUnwrap();

        const kept = await replaceProfileNotes(pool, ROOT, [[groupNote("first")]], { keepsOlder: true });
        expect(kept._unsafeUnwrap()).toMatchObject({ written: 1, refused: 0, deleted: 0 });
        expect(await keysOf("src1")).toEqual(["first", "old"]);

        expect((await replaceProfileNotes(pool, ROOT, [], { keepsOlder: true }))._unsafeUnwrap()).toMatchObject({ written: 0, deleted: 0 });
        expect(await keysOf("src1")).toEqual(["first", "old"]);

        expect((await replaceProfileNotes(pool, ROOT, [[groupNote("last")]]))._unsafeUnwrap()).toMatchObject({ written: 1, deleted: 2 });
        expect(await keysOf("src1")).toEqual(["last"]);
    });

    it("keeps earlier pages and old notes when a database constraint rejects a page", async () => {
        (await replaceProfileNotes(pool, ROOT, [[groupNote("old")]]))._unsafeUnwrap();

        const replaced = await replaceProfileNotes(pool, ROOT, [[groupNote("first")], [groupNote("bad", { files: -1 })], [groupNote("last")]]);

        expect(replaced._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_file_notes_files_check" });
        expect(await keysOf("src1")).toEqual(["first", "old"]);
    });

    it("counts invalid paths and writes the other notes of the profile", async () => {
        const replaced = await replaceProfileNotes(pool, ROOT, [[groupNote("good"), groupNote("bad/../path"), groupNote("a\u0000b")]]);

        expect(replaced._unsafeUnwrap()).toMatchObject({ written: 1, refused: 2, deleted: 0 });
        expect(await keysOf("src1")).toEqual(["good"]);
    });

    it("replaces the notes of one owner, keeps the items and the other owner, and writes pages lazily", async () => {
        await listedItems(ROOT, ["a.csv", "b.csv"]);
        await listedItems({ kind: "index_root", indexRootId: "src2" }, ["a.csv"]);
        (await replaceProfileNotes(pool, { kind: "index_root", indexRootId: "src2" }, [[itemNote("a.csv")]]))._unsafeUnwrap();
        (await replaceProfileNotes(pool, ROOT, [[itemNote("a.csv"), groupNote("g1"), dimensionNote("dimension/visit")]]))._unsafeUnwrap();

        const replaced = await replaceProfileNotes(pool, ROOT, [[itemNote("b.csv")], [groupNote("g2"), itemNote("gone.csv")]]);

        expect(replaced._unsafeUnwrap()).toMatchObject({ written: 2, refused: 1, deleted: 3 });
        expect(await keysOf("src1")).toEqual(["b.csv", "g2"]);
        expect(await keysOf("src2")).toEqual(["a.csv"]);
        const { rows } = await pool.query("SELECT count(*)::int AS n FROM cortex_items");
        expect(rows).toEqual([{ n: 3 }]);
    });

    it("cleans the facts of a dimension", async () => {
        (await replaceProfileNotes(pool, ROOT, [[dimensionNote("dimension/visit")]]))._unsafeUnwrap();

        const { rows } = await pool.query("SELECT name, seen_in -> 0 -> 'values' -> 'sample' AS sample FROM cortex_file_notes");
        expect(rows).toEqual([{ name: "visit", sample: ["v1", "v2"] }]);
    });

    it("keeps each note of a step and a run of an analysis, and replaces only the notes of the profile", async () => {
        await listedItems(ANALYSIS, ["data/inputs/f1/counts.csv"]);
        await stepItems(["runs/r1/s1/output/a.csv"]);
        (await upsertNotes(pool, ANALYSIS, [itemNote("runs/r1/s1/output/a.csv"), { ...groupNote("runs/r1/s1/g"), step: STEP }]))._unsafeUnwrap();
        (
            await replaceProfileNotes(pool, ANALYSIS, [[itemNote("data/inputs/f1/counts.csv"), groupNote("in-g"), dimensionNote("dimension/visit")]])
        )._unsafeUnwrap();

        const replaced = await replaceProfileNotes(pool, ANALYSIS, []);

        expect(replaced._unsafeUnwrap()).toMatchObject({ written: 0, refused: 0, deleted: 3 });
        expect(await keysOf("a1")).toEqual(["runs/r1/s1/g", "runs/r1/s1/output/a.csv"]);
    });

    it("does not take over a note of a step, and refuses a text note and a note on an output", async () => {
        await stepItems(["runs/r1/s1/output/a.csv"]);
        (await upsertNotes(pool, ANALYSIS, [itemNote("runs/r1/s1/output/a.csv", "of the step"), { ...groupNote("g"), step: STEP }]))._unsafeUnwrap();

        const replaced = await replaceProfileNotes(pool, ANALYSIS, [
            [
                itemNote("runs/r1/s1/output/a.csv", "of the profile"),
                groupNote("g"),
                { note: { target: "text", path: "runs/r1/s1/output/a.csv", words: "w" }, embedding: null, textDigest: null },
            ],
        ]);

        expect(replaced._unsafeUnwrap()).toMatchObject({ written: 0, refused: 2, deleted: 0 });
        const { rows } = await pool.query("SELECT words, run_id FROM cortex_file_notes ORDER BY key");
        expect(rows).toEqual([
            { words: "words of g", run_id: "r1" },
            { words: "of the step", run_id: null },
        ]);
    });

    it("fails for an index root with no profile row, and writes nothing", async () => {
        const replaced = await replaceProfileNotes(pool, { kind: "index_root", indexRootId: "none" }, [[groupNote("g")]]);

        expect(replaced._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", op: "fileNotes.replaceProfile.start" });
        expect(await keysOf("none")).toEqual([]);
    });

    it("writes nothing from a late page of an older replace, also after an empty newer one", async () => {
        await listedItems(ROOT, ["a.csv", "b.csv"]);
        async function* older(): AsyncGenerator<NoteWrite[]> {
            yield [itemNote("a.csv", "older")];
            (await replaceProfileNotes(pool, ROOT, []))._unsafeUnwrap();
            yield [itemNote("b.csv", "older, late")];
        }

        const replaced = await replaceProfileNotes(pool, ROOT, older());

        expect(replaced._unsafeUnwrap()).toMatchObject({ written: 1, refused: 0, deleted: 0 });
        expect(await keysOf("src1")).toEqual([]);
    });

    it("holds the notes of the later replace after two replaces that overlap, in any order", async () => {
        await listedItems(ROOT, ["a.csv", "b.csv", "c.csv"]);
        async function* first(): AsyncGenerator<NoteWrite[]> {
            yield [itemNote("a.csv", "first")];
            (await replaceProfileNotes(pool, ROOT, [[itemNote("a.csv", "second"), itemNote("b.csv", "second")]]))._unsafeUnwrap();
            yield [itemNote("c.csv", "first")];
        }

        (await replaceProfileNotes(pool, ROOT, first()))._unsafeUnwrap();

        const { rows } = await pool.query("SELECT key, words FROM cortex_file_notes ORDER BY key");
        expect(rows).toEqual([
            { key: "a.csv", words: "second" },
            { key: "b.csv", words: "second" },
        ]);
    });

    it("clears the notes of an empty index root, and keeps its items", async () => {
        await listedItems(ROOT, ["a.csv"]);
        (await replaceProfileNotes(pool, ROOT, [[itemNote("a.csv"), groupNote("g")]]))._unsafeUnwrap();

        (await completeEmpty(pool, "src1"))._unsafeUnwrap();

        expect(await keysOf("src1")).toEqual([]);
        expect((await pool.query("SELECT path FROM cortex_items WHERE owner_id = 'src1'")).rows).toEqual([{ path: "a.csv" }]);
    });
});

describe("the vector of a note with an equal digest", () => {
    const writers: [string, (writes: NoteWrite[]) => Promise<unknown>][] = [
        ["upsertNotes", async (writes) => (await upsertNotes(pool, ROOT, writes))._unsafeUnwrap()],
        ["replaceProfileNotes", async (writes) => (await replaceProfileNotes(pool, ROOT, [writes]))._unsafeUnwrap()],
    ];

    const write = (embedding: number[] | null, textDigest: string | null): NoteWrite => ({ ...itemNote("a.csv", "w", embedding), textDigest });

    async function vector(): Promise<string | null | undefined> {
        const { rows } = await pool.query<{ embedding: string | null }>("SELECT embedding::text AS embedding FROM cortex_file_notes WHERE key = 'a.csv'");
        return rows[0]?.embedding;
    }

    it.each(writers)("%s keeps it for the same digest, drops it for another one, and takes a new one", async (_name, send) => {
        await listedItems(ROOT, ["a.csv"]);
        await send([write([1, 0, 0], "d1")]);

        await send([write(null, "d1")]);
        expect(await vector()).toBe("[1,0,0]");

        await send([write(null, "d2")]);
        expect(await vector()).toBeNull();

        await send([write([0, 1, 0], "d2")]);
        expect(await vector()).toBe("[0,1,0]");

        await send([write(null, null)]);
        expect(await vector()).toBeNull();
    });

    it("stays through a replace, which deletes the notes of the older generation", async () => {
        await listedItems(ROOT, ["a.csv", "b.csv"]);
        (await replaceProfileNotes(pool, ROOT, [[write([1, 0, 0], "d1"), itemNote("b.csv")]]))._unsafeUnwrap();

        const replaced = (await replaceProfileNotes(pool, ROOT, [[write(null, "d1")]]))._unsafeUnwrap();

        expect(replaced).toMatchObject({ written: 1, deleted: 1 });
        expect(await keysOf("src1")).toEqual(["a.csv"]);
        expect(await vector()).toBe("[1,0,0]");
    });
});

describe("queryEmbeddedDigests", () => {
    it("gives the digest of each note of the profile of the owner that has a vector", async () => {
        const other = { kind: "index_root", indexRootId: "src2" } as const;
        await listedItems(ROOT, ["a.csv", "b.csv"]);
        await listedItems(other, ["a.csv"]);
        const item: NoteWrite = { ...itemNote("a.csv"), textDigest: "d-item" };
        const group: NoteWrite = { ...groupNote("a.csv"), textDigest: "d-group" };
        const bare: NoteWrite = { ...itemNote("b.csv", "w", null), textDigest: "d-bare" };
        (await replaceProfileNotes(pool, ROOT, [[item, group, bare]]))._unsafeUnwrap();
        (await replaceProfileNotes(pool, other, [[{ ...itemNote("a.csv"), textDigest: "d-other" }]]))._unsafeUnwrap();

        const digests = (await queryEmbeddedDigests(pool, ROOT))._unsafeUnwrap();

        expect(digests).toEqual(
            new Map([
                [noteKeyOf(item.note), "d-item"],
                [noteKeyOf(group.note), "d-group"],
            ]),
        );
    });

    it("leaves out the note of a step of an analysis, and reads past one page", async () => {
        const paths = Array.from({ length: 1001 }, (_, i) => `data/inputs/f1/${i}.csv`);
        await listedItems(ANALYSIS, paths);
        await stepItems(["runs/r1/s1/output/a.csv"]);
        (await upsertNotes(pool, ANALYSIS, [{ ...itemNote("runs/r1/s1/output/a.csv"), textDigest: "d-step" }]))._unsafeUnwrap();
        (await replaceProfileNotes(pool, ANALYSIS, [paths.map((path) => ({ ...itemNote(path), textDigest: path }))]))._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        const digests = (await queryEmbeddedDigests(querier, ANALYSIS))._unsafeUnwrap();

        expect(digests.size).toBe(1001);
        expect(calls()).toBe(2);
    });
});

describe("hasUnembeddedNote", () => {
    const unembedded = async (owner: WriteOwner, generation: string): Promise<boolean> => (await hasUnembeddedNote(pool, owner, generation))._unsafeUnwrap();
    const replaced = async (owner: WriteOwner, notes: readonly NoteWrite[]): Promise<string> =>
        (await replaceProfileNotes(pool, owner, [notes]))._unsafeUnwrap().generation;

    it("is false with no note, with a vector, and with no text to embed", async () => {
        await listedItems(ROOT, ["a.csv", "b.csv"]);
        expect(await unembedded(ROOT, await replaced(ROOT, []))).toBe(false);

        const generation = await replaced(ROOT, [{ ...itemNote("a.csv"), textDigest: "d" }, itemNote("b.csv", "w", null)]);

        expect(await unembedded(ROOT, generation)).toBe(false);
    });

    it("is true for a failed embedding, and only for its owner", async () => {
        await listedItems(ROOT, ["a.csv"]);
        const generation = await replaced(ROOT, [{ ...itemNote("a.csv", "w", null), textDigest: "d" }]);

        expect(await unembedded(ROOT, generation)).toBe(true);
        expect(await unembedded({ kind: "index_root", indexRootId: "src2" }, generation)).toBe(false);
    });

    it("leaves out the note of a step of an analysis, and counts a note of its profile", async () => {
        await stepItems(["runs/r1/s1/output/a.csv"]);
        (await upsertNotes(pool, ANALYSIS, [{ ...itemNote("runs/r1/s1/output/a.csv", "w", null), textDigest: "d-step" }]))._unsafeUnwrap();
        expect(await unembedded(ANALYSIS, await replaced(ANALYSIS, []))).toBe(false);

        await listedItems(ANALYSIS, ["data/inputs/f1/a.csv"]);
        const generation = await replaced(ANALYSIS, [{ ...itemNote("data/inputs/f1/a.csv", "w", null), textDigest: "d" }]);

        expect(await unembedded(ANALYSIS, generation)).toBe(true);
    });

    it("leaves out a failed note that a replace with `keepsOlder` kept, until a replace writes it again", async () => {
        await listedItems(ROOT, ["a.csv", "b.csv"]);
        const failed = { ...itemNote("a.csv", "w", null), textDigest: "d-a" };
        (await replaceProfileNotes(pool, ROOT, [[failed]]))._unsafeUnwrap();

        const later = (await replaceProfileNotes(pool, ROOT, [[{ ...itemNote("b.csv"), textDigest: "d-b" }]], { keepsOlder: true }))._unsafeUnwrap();

        expect(await keysOf("src1")).toEqual(["a.csv", "b.csv"]);
        expect((await hasUnembeddedNote(pool, ROOT, later.generation))._unsafeUnwrap()).toBe(false);

        const again = (await replaceProfileNotes(pool, ROOT, [[failed]], { keepsOlder: true }))._unsafeUnwrap();

        expect((await hasUnembeddedNote(pool, ROOT, again.generation))._unsafeUnwrap()).toBe(true);
    });
});

describe("queryFileNotes", () => {
    const TABLE = "runs/r1/s1/output/de.csv";
    const PLOT = "runs/r1/s1/figures/gene1.png";

    /** A view with no output place and no protected output. */
    const open = (indexRootId: string) => ({ indexRootId, protected: false });
    const reads = (...openIndexRootIds: string[]): FileNotesAccess => ({ indexRoots: openIndexRootIds.map(open), output: null, outputsProtected: false });

    it("gives the own note of a file, also when its group has a note", async () => {
        await stepItems([TABLE, PLOT]);
        const warned = { description: "the statistics of each gene", kind: "result-table", watchOut: "log scale" } as const;
        (
            await upsertNotes(pool, ANALYSIS, [
                { note: { target: "item", path: TABLE, note: warned }, embedding: null, textDigest: null },
                itemNote(PLOT, "the volcano plot"),
                { ...groupNote("g1"), step: STEP },
            ])
        )._unsafeUnwrap();
        (await setItemGroups(pool, ANALYSIS, [{ path: TABLE, key: "g1" }], { kind: "step", runId: "r1", stepId: "s1" }))._unsafeUnwrap();

        const notes = (await queryFileNotes(pool, "a1", [TABLE, PLOT], reads()))._unsafeUnwrap();

        expect(notes.size).toBe(2);
        expect(notes.get(TABLE)).toStrictEqual(warned);
        expect(notes.get(PLOT)).toStrictEqual({ description: "the volcano plot", kind: "result-table" });
    });

    it("gives the title of a note that has one, with no control or bidi format character and no space around it", async () => {
        await stepItems([TABLE, PLOT]);
        const plot = (title: string): NoteWrite => ({
            note: { target: "item", path: PLOT, note: { title, description: "the volcano plot", kind: "figure" } },
            embedding: null,
            textDigest: null,
        });
        (
            await upsertNotes(pool, ANALYSIS, [itemNote(TABLE, "from before the titles"), plot("\u0007 Volcano,\n basaloid\u202e vs SCC\u0007 ")])
        )._unsafeUnwrap();

        const notes = (await queryFileNotes(pool, "a1", [TABLE, PLOT], reads()))._unsafeUnwrap();

        expect(notes.get(PLOT)).toStrictEqual({ title: "Volcano, basaloid vs SCC", description: "the volcano plot", kind: "figure" });
        expect(notes.get(TABLE)).toStrictEqual({ description: "from before the titles", kind: "result-table" });
    });

    it.each([
        ["no title", undefined],
        ["a title of control characters and spaces only", " \u0007 \u202e"],
    ])("gives no title after a new note with %s", async (_what, title) => {
        await stepItems([PLOT]);
        const plot = (note: FileNote): NoteWrite => ({ note: { target: "item", path: PLOT, note }, embedding: null, textDigest: null });
        const words = { description: "the volcano plot", kind: "figure" } as const;
        (await upsertNotes(pool, ANALYSIS, [plot({ ...words, title: "Volcano" })]))._unsafeUnwrap();

        (await upsertNotes(pool, ANALYSIS, [plot(title === undefined ? words : { ...words, title })]))._unsafeUnwrap();

        expect((await queryFileNotes(pool, "a1", [PLOT], reads()))._unsafeUnwrap().get(PLOT)).toStrictEqual(words);
    });

    it("gives no entry for a path with no note of its own", async () => {
        const summary = "runs/r1/s1/output/summary.md";
        const elsewhere = "runs/r1/s1/output/other.csv";
        const other: AnalysisOwner = { kind: "analysis", analysisId: "a2", projectId: "p1" };
        await stepItems([PLOT, summary, elsewhere]);
        await listedItems(other, [elsewhere]);
        (
            await upsertNotes(pool, ANALYSIS, [
                { ...groupNote("g1"), step: STEP },
                { note: { target: "text", path: summary, words: "what the step did" }, embedding: null, textDigest: null },
            ])
        )._unsafeUnwrap();
        (await setItemGroups(pool, ANALYSIS, [{ path: PLOT, key: "g1" }], { kind: "step", runId: "r1", stepId: "s1" }))._unsafeUnwrap();
        expect((await upsertNotes(pool, other, [itemNote(elsewhere)]))._unsafeUnwrap()).toEqual({ written: 1, refused: 0 });

        const notes = (await queryFileNotes(pool, "a1", [PLOT, summary, "runs/r1/s1/output/gone.csv", elsewhere], reads()))._unsafeUnwrap();

        expect([...notes]).toEqual([]);
    });

    it("gives no note for a path whose stored copy is in no open index root", async () => {
        const local = "runs/r1/s1/output/local.csv";
        await stepItems([TABLE, PLOT, local]);
        (await upsertNotes(pool, ANALYSIS, [itemNote(TABLE), itemNote(PLOT), itemNote(local)]))._unsafeUnwrap();
        const stored = async (indexRootId: string, path: string): Promise<void> => {
            (
                await recordStoredFiles(pool, { analysisId: "a1", indexRootId, folder: "out" }, [{ path, sizeBytes: 1, version: "v1", fileKey: null }])
            )._unsafeUnwrap();
        };
        await stored("src1", TABLE);
        await stored("src2", PLOT);
        const paths = [TABLE, PLOT, local];

        expect([...(await queryFileNotes(pool, "a1", paths, reads("src1")))._unsafeUnwrap().keys()].sort()).toEqual([TABLE, local]);
        expect([...(await queryFileNotes(pool, "a1", paths, reads()))._unsafeUnwrap().keys()]).toEqual([local]);
    });

    const shielded = (indexRootId: string) => ({ indexRootId, protected: true });

    it.each([
        ["the stored index root, open first", [open("src1"), open("src2"), shielded("src2")]],
        ["the stored index root, protected first", [shielded("src2"), open("src2"), open("src1")]],
        ["the index root of the output place, open first", [open("src2"), open("src1"), shielded("src1")]],
        ["the index root of the output place, protected first", [shielded("src1"), open("src1"), open("src2")]],
    ])("gives no note when the view names as protected and as open %s", async (_what, indexRoots) => {
        await stepItems([TABLE]);
        (await upsertNotes(pool, ANALYSIS, [itemNote(TABLE)]))._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { analysisId: "a1", indexRootId: "src2", folder: "out" }, [
                { path: TABLE, sizeBytes: 1, version: "v1", fileKey: null },
            ])
        )._unsafeUnwrap();
        const access: FileNotesAccess = { indexRoots, output: { indexRootId: "src1", folder: "out" }, outputsProtected: false };

        const notes = (await queryFileNotes(pool, "a1", [TABLE], access))._unsafeUnwrap();

        expect([...notes.keys()]).toEqual([]);
    });

    it("sends one statement for each 1000 paths, and none for an empty list", async () => {
        const paths = Array.from({ length: 1001 }, (_, i) => `f${i}.csv`);
        await listedItems(ANALYSIS, paths);
        (
            await upsertNotes(
                pool,
                ANALYSIS,
                paths.map((path) => itemNote(path)),
            )
        )._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        expect((await queryFileNotes(querier, "a1", paths.slice(0, 200), reads()))._unsafeUnwrap().size).toBe(200);
        expect(calls()).toBe(1);
        expect((await queryFileNotes(querier, "a1", [], reads()))._unsafeUnwrap().size).toBe(0);
        expect(calls()).toBe(1);
        expect((await queryFileNotes(querier, "a1", paths, reads()))._unsafeUnwrap().size).toBe(1001);
        expect(calls()).toBe(3);
    });

    it("reads the items of a page one time directly after a mass write, before the statistics know the analysis", async () => {
        for (const table of ["cortex_items", "cortex_file_notes"]) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        const outputs = Array.from({ length: 400 }, (_, i) => `runs/r1/s1/output/f${i}.csv`);
        await stepItems(outputs);
        (
            await upsertNotes(
                pool,
                ANALYSIS,
                outputs.map((path) => itemNote(path)),
            )
        )._unsafeUnwrap();
        const stored = outputs.map((path) => ({ path, sizeBytes: 1, version: "v1", fileKey: null }));
        (await recordStoredFiles(pool, { analysisId: "a1", indexRootId: "gone", folder: "out" }, stored))._unsafeUnwrap();
        await listedItems(
            ROOT,
            outputs.map((path) => `out/${path}`),
        );
        const page = outputs.slice(-100);
        const statements: { text: string; values: unknown[] | undefined }[] = [];
        const querier: Querier = {
            query: (queryTextOrConfig, values) => {
                statements.push(
                    typeof queryTextOrConfig === "string"
                        ? { text: queryTextOrConfig, values }
                        : { text: queryTextOrConfig.text, values: queryTextOrConfig.values },
                );
                return pool.query(queryTextOrConfig, values);
            },
        };
        const access: FileNotesAccess = { indexRoots: [open("src1")], output: { indexRootId: "src1", folder: "out" }, outputsProtected: false };

        const notes = (await queryFileNotes(querier, "a1", page, access))._unsafeUnwrap();

        expect([...notes.keys()].sort()).toEqual([...page].sort());
        expect(statements.length).toBe(1);
        type PlanNode = {
            Alias?: string;
            "Rows Removed by Filter"?: number;
            "Rows Removed by Join Filter"?: number;
            "Actual Loops": number;
            Plans?: PlanNode[];
        };
        const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];
        const explained = await Promise.all(
            statements.map(({ text, values }) => pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values)),
        );
        const nodes = explained.flatMap(({ rows }) => rows.flatMap((row) => nodesOf(row["QUERY PLAN"][0].Plan)));
        const thrownAway = nodes.reduce((sum, node) => sum + (node["Rows Removed by Join Filter"] ?? 0) * node["Actual Loops"], 0);
        const probes = nodes.filter((node) => node.Alias === "f").reduce((sum, node) => sum + node["Actual Loops"], 0);
        const itemScans = nodes.filter((node) => node.Alias === "i");
        expect(thrownAway).toBe(0);
        expect(itemScans.map((node) => node["Actual Loops"])).toEqual([1]);
        expect(itemScans[0]?.["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(outputs.length);
        expect(probes).toBeGreaterThan(0);
        expect(probes).toBeLessThanOrEqual(page.length);
    });

    describe("an output whose stored copy names an index root that is gone", () => {
        const COPY = `out/${TABLE}`;
        const place = { indexRootId: "src1", folder: "out" };
        const access: FileNotesAccess = { indexRoots: [open("src1"), open("src2")], output: place, outputsProtected: false };

        beforeEach(async () => {
            await stepItems([TABLE]);
            (await upsertNotes(pool, ANALYSIS, [itemNote(TABLE)]))._unsafeUnwrap();
            (
                await recordStoredFiles(pool, { analysisId: "a1", indexRootId: "gone", folder: "out" }, [
                    { path: TABLE, sizeBytes: 1, version: "v1", fileKey: null },
                ])
            )._unsafeUnwrap();
        });

        async function listedAt(
            indexRootId: string,
            path: string,
            over: { version?: string; sizeBytes?: number } | Extract<ItemShape, { kind: "dataset" }> = {},
        ): Promise<void> {
            const item = {
                path,
                sizeBytes: 1,
                format: "csv",
                columns: null,
                version: "v1",
                modifiedAt: "2026-12-01T00:00:00.000Z",
                kind: "file" as const,
                fileKey: null,
            };
            (await upsertListedItems(pool, { kind: "index_root", indexRootId }, [{ ...item, ...over }]))._unsafeUnwrap();
        }

        const noted = async (given: FileNotesAccess): Promise<string[]> => [...(await queryFileNotes(pool, "a1", [TABLE], given))._unsafeUnwrap().keys()];

        it("gives its note when its open output place lists it again, also at the top of the index root", async () => {
            await listedAt("src1", COPY);
            await listedAt("src2", TABLE);

            expect(await noted(access)).toEqual([TABLE]);
            expect(await noted({ ...access, output: { indexRootId: "src2", folder: "" } })).toEqual([TABLE]);
        });

        it.each([
            ["another version", "src1", COPY, { version: "v2" }],
            ["another size", "src1", COPY, { sizeBytes: 2 }],
            ["another shape", "src1", COPY, { kind: "dataset", dataset: "zarr", members: 1 } as const],
            ["another folder", "src1", `else/${TABLE}`, {}],
            ["an open index root that is not the output place", "src2", COPY, {}],
        ])("gives no note when the file is listed with %s", async (_what, indexRootId, path, over) => {
            await listedAt(indexRootId, path, over);

            expect(await noted(access)).toEqual([]);
        });

        it("gives no note when the view still names its stored index root as protected", async () => {
            await listedAt("src1", COPY);

            expect(await noted({ ...access, indexRoots: [...access.indexRoots, { indexRootId: "gone", protected: true }] })).toEqual([]);
        });

        it("gives no note with no output place", async () => {
            await listedAt("src1", COPY);

            expect(await noted({ ...access, output: null })).toEqual([]);
        });
    });

    it.each<[string, Partial<FileNotesAccess>]>([
        ["the outputs are protected", { outputsProtected: true }],
        ["the output place is no open index root", { output: { indexRootId: "src2", folder: "out" } }],
    ])("gives no note, with no statement, when %s", async (_what, over) => {
        await stepItems([TABLE]);
        (await upsertNotes(pool, ANALYSIS, [itemNote(TABLE)]))._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        const notes = (await queryFileNotes(querier, "a1", [TABLE], { ...reads("src1"), ...over }))._unsafeUnwrap();

        expect([[...notes], calls()]).toEqual([[], 0]);
    });
});

describe("setItemGroups of a profile", () => {
    const owners: [string, WriteOwner, string][] = [
        ["an index root", ROOT, "src1"],
        ["an analysis", ANALYSIS, "a1"],
    ];

    /** Two profiles of one owner, the newer one with its groups set. Gives the generation of the older one. */
    async function overtaken(owner: WriteOwner): Promise<string> {
        await listedItems(owner, ["a.csv", "b.csv"]);
        const older = (await replaceProfileNotes(pool, owner, []))._unsafeUnwrap();
        const newer = (await replaceProfileNotes(pool, owner, []))._unsafeUnwrap();
        (await setItemGroups(pool, owner, [{ path: "a.csv", key: "newer" }], { kind: "listed", generation: newer.generation }))._unsafeUnwrap();
        return older.generation;
    }

    async function groupsOf(ownerId: string): Promise<(string | null)[]> {
        const { rows } = await pool.query<{ group_key: string | null }>("SELECT group_key FROM cortex_items WHERE owner_id = $1 ORDER BY path", [ownerId]);
        return rows.map((row) => row.group_key);
    }

    it.each(owners)("of %s: an older profile does not clear the groups of a newer one", async (_name, owner, ownerId) => {
        const generation = await overtaken(owner);

        const written = await setItemGroups(pool, owner, [], { kind: "listed", generation });

        expect(await groupsOf(ownerId)).toEqual(["newer", null]);
        expect(written._unsafeUnwrap()).toBe(0);
    });

    it.each(owners)("of %s: an older profile does not set its groups over those of a newer one", async (_name, owner, ownerId) => {
        const generation = await overtaken(owner);
        const groups = ["a.csv", "b.csv"].map((path) => ({ path, key: "older" }));

        const written = await setItemGroups(pool, owner, groups, { kind: "listed", generation });

        expect(await groupsOf(ownerId)).toEqual(["newer", null]);
        expect(written._unsafeUnwrap()).toBe(0);
    });
});
