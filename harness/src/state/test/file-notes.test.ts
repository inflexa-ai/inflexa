/**
 * The notes of agents (`cortex_file_notes`): the checks of the table, the upsert of the notes of a step, and the
 * replace of the notes of a profile with its generation.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { replaceProfileNotes, setItemGroups, upsertNotes, type NoteWrite, type StoredNote } from "../file-notes.js";
import { completeEmpty } from "../__fixtures__/index-root-profiles.js";
import { deleteIndexRootProfiles } from "../index-root-profiles.js";
import { deleteListedItems, upsertListedItems, upsertStepItems, upsertSynthesisItem, type AnalysisOwner, type WriteOwner } from "../items.js";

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
        },
    }));
    (await upsertStepItems(pool, ANALYSIS, items))._unsafeUnwrap();
}

function itemNote(path: string, description = `the file ${path}`, embedding: number[] | null = [1, 0, 0]): NoteWrite {
    return { note: { target: "item", path, note: { description, kind: "result-table" } }, embedding };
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
            { note: { target: "text", path: "runs/r1/synthesis.json", words: "what the run found\u0000" }, embedding: null },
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
                { note: { target: "text", path: "runs/r1/s1/output/a.csv", words: "w" }, embedding: null },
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
