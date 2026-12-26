/**
 * The look that follows the keys of the files (`followFileKeys`). Each test of a scenario names its scenario of the
 * `file-key` or the `workbench-state` capability.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { writeDownloads } from "../downloads.js";
import { followFileKeys, type FileMoves } from "../file-moves.js";
import { upsertNotes } from "../file-notes.js";
import { listFileRegions, makeFileRegion, type NewRegionWrite } from "../file-regions.js";
import { deleteIndexRootProfiles } from "../index-root-profiles.js";
import { recordStoredFiles, upsertListedItems, upsertStepItems, type AnalysisOwner, type ListedItem, type WriteOwner } from "../items.js";
import { MAX_WORKBENCH_STATE_BYTES, readWorkbenchState, writeWorkbenchState } from "../workbench-states.js";

let pool: Pool;
let drop: () => Promise<void>;

const SRC1 = { kind: "index_root", indexRootId: "src1" } as const;
const SRC2 = { kind: "index_root", indexRootId: "src2" } as const;
const A: AnalysisOwner = { kind: "analysis", analysisId: "A", projectId: "p1" };
/** The folder of the analysis `A` in the index root `src1`. */
const PLACE = { analysisId: "A", folder: "out/A" };
const OUTPUT = "runs/r1/s1/output/a.csv";

beforeEach(async () => {
    ({ pool, drop } = await withSchema("file-moves"));
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('src1', 'pending'), ('src2', 'pending')");
});

afterEach(async () => {
    await drop();
});

function listed(path: string, fileKey: string | null, version = "v1"): ListedItem {
    return { path, sizeBytes: 1, format: "csv", columns: null, version, modifiedAt: "2026-12-01T00:00:00.000Z", kind: "file", fileKey };
}

async function list(owner: WriteOwner, files: Record<string, string | null>): Promise<void> {
    (
        await upsertListedItems(
            pool,
            owner,
            Object.entries(files).map(([path, key]) => listed(path, key)),
        )
    )._unsafeUnwrap();
}

async function note(owner: WriteOwner, path: string, words: string): Promise<void> {
    (
        await upsertNotes(pool, owner, [
            { note: { target: "item", path, note: { description: words, kind: "result-table" } }, embedding: [1, 2, 3], textDigest: `d-${words}` },
        ])
    )._unsafeUnwrap();
}

/** A stored output of an analysis, with the key of its stored copy. */
async function output(owner: AnalysisOwner, path: string, fileKey: string): Promise<void> {
    (
        await upsertStepItems(pool, owner, [
            {
                path,
                sizeBytes: 1,
                format: null,
                columns: null,
                kind: "file",
                origin: {
                    by: "step",
                    runId: "r1",
                    stepId: "s1",
                    stepTitle: "DE",
                    role: "output",
                    hash: "h",
                    artifactType: "output",
                    template: null,
                    linkTarget: null,
                },
            },
        ])
    )._unsafeUnwrap();
    (
        await recordStoredFiles(pool, { analysisId: owner.analysisId, indexRootId: "src1", folder: "out/A" }, [{ path, version: "s1", sizeBytes: 1, fileKey }])
    )._unsafeUnwrap();
}

/** A finding of an analysis that names files. */
async function finding(analysisId: string, entryId: string, targets: readonly string[]): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_memory_entries (id, analysis_id, type, text, confidence, origin, author_kind, author_id)
               VALUES ($1, $2, 'finding', 'f', 'high', 'synthesis', 'agent', 'x')`,
        values: [entryId, analysisId],
    });
    await pool.query({
        text: `INSERT INTO cortex_memory_links (analysis_id, source_id, relation, target)
               SELECT $1, $2, 'file', t.target FROM unnest($3::text[]) WITH ORDINALITY AS t(target, n) ORDER BY t.n`,
        values: [analysisId, entryId, targets],
    });
}

async function targetsOf(entryId: string): Promise<string[]> {
    const { rows } = await pool.query<{ target: string }>({
        text: "SELECT target FROM cortex_memory_links WHERE source_id = $1 ORDER BY id",
        values: [entryId],
    });
    return rows.map((row) => row.target);
}

async function state(analysisId: string, userId: string, value: Record<string, unknown>): Promise<void> {
    (await writeWorkbenchState(pool, { analysisId, userId, revision: 0, format: 1, state: value }))._unsafeUnwrap();
}

async function stateOf(analysisId: string, userId = "u1"): Promise<{ revision: number; state: Record<string, unknown> } | null> {
    const found = (await readWorkbenchState(pool, analysisId, userId))._unsafeUnwrap();
    return found === null ? null : { revision: found.revision, state: found.state };
}

/** The key of each item of an owner, by path. */
async function itemsOf(ownerId: string): Promise<Record<string, string | null>> {
    const { rows } = await pool.query<{ path: string; file_id: string | null }>({
        text: "SELECT path, file_id FROM cortex_items WHERE owner_id = $1",
        values: [ownerId],
    });
    return Object.fromEntries(rows.map((row) => [row.path, row.file_id]));
}

/** The words of each note of an owner, by path. */
async function notesOf(ownerId: string): Promise<Record<string, string>> {
    const { rows } = await pool.query<{ key: string; words: string }>({
        text: "SELECT key, words FROM cortex_file_notes WHERE owner_id = $1",
        values: [ownerId],
    });
    return Object.fromEntries(rows.map((row) => [row.key, row.words]));
}

/** Each row of an owner, without the path and the key of the row. */
async function contentOf(table: "cortex_items" | "cortex_file_notes", ownerId: string): Promise<unknown[]> {
    const { rows } = await pool.query<{ row: unknown }>({
        text: `SELECT to_jsonb(t) - 'path' - 'key' - 'item_path' AS row FROM ${table} t WHERE owner_id = $1`,
        values: [ownerId],
    });
    return rows.map((row) => row.row);
}

async function follow(over: Partial<FileMoves> = {}): Promise<void> {
    (await followFileKeys(pool, { indexRootId: "src1", moved: [], rekeyed: [], places: [], ...over }))._unsafeUnwrap();
}

const moved = (fileKey: string, from: string, to: string) => ({ fileKey, from, to });

describe("a look follows a known key to its new path", () => {
    it("scenario: a folder that moves", async () => {
        await list(SRC1, { "raw/a.csv": "ka", "raw/b.csv": "kb", "other/c.csv": "kc" });
        await note(SRC1, "raw/a.csv", "A");
        await note(SRC1, "raw/b.csv", "B");

        await follow({ moved: [moved("ka", "raw/a.csv", "2026/a.csv"), moved("kb", "raw/b.csv", "2026/b.csv")] });

        expect(await itemsOf("src1")).toEqual({ "2026/a.csv": "ka", "2026/b.csv": "kb", "other/c.csv": "kc" });
        expect(await notesOf("src1")).toEqual({ "2026/a.csv": "A", "2026/b.csv": "B" });
    });

    it("keeps each fact of the item and of its note, also the group and the embedding", async () => {
        await list(SRC1, { "a.csv": "ka" });
        await note(SRC1, "a.csv", "A");
        await pool.query("UPDATE cortex_items SET group_key = '*.csv', columns = '{gene}'");
        const items = await contentOf("cortex_items", "src1");
        const notes = await contentOf("cortex_file_notes", "src1");

        await follow({ moved: [moved("ka", "a.csv", "b.csv")] });

        expect(await contentOf("cortex_items", "src1")).toEqual(items);
        expect(await contentOf("cortex_file_notes", "src1")).toEqual(notes);
    });

    it("scenario: two files that change places", async () => {
        await list(SRC1, { "a.csv": "ka", "b.csv": "kb" });
        await note(SRC1, "a.csv", "A");
        await note(SRC1, "b.csv", "B");
        await finding("A", "e1", ["/project/src1/a.csv", "/project/src1/b.csv"]);
        await finding("A", "e2", ["/project/src1/a.csv"]);
        await state("A", "u1", { open: ["/project/src1/a.csv", "/project/src1/b.csv"] });
        const swap = { moved: [moved("ka", "a.csv", "b.csv"), moved("kb", "b.csv", "a.csv")] };

        await follow(swap);

        expect(await itemsOf("src1")).toEqual({ "a.csv": "kb", "b.csv": "ka" });
        expect(await notesOf("src1")).toEqual({ "a.csv": "B", "b.csv": "A" });
        expect(await targetsOf("e1")).toEqual(["/project/src1/b.csv", "/project/src1/a.csv"]);
        expect(await targetsOf("e2")).toEqual(["/project/src1/b.csv"]);
        expect(await stateOf("A")).toEqual({ revision: 2, state: { open: ["/project/src1/b.csv", "/project/src1/a.csv"] } });

        // A second look that found the same moves changes nothing.
        await follow(swap);
        expect(await notesOf("src1")).toEqual({ "a.csv": "B", "b.csv": "A" });
        expect(await targetsOf("e2")).toEqual(["/project/src1/b.csv"]);
        expect((await stateOf("A"))?.revision).toBe(2);
    });

    it("changes a path with characters of JSON and of a pattern in a state", async () => {
        const from = 'raw/a "b" (1).csv';
        await list(SRC1, { [from]: "ka" });
        await state("A", "u1", { open: [`/project/src1/${from}`], other: "/project/src1/kept.csv" });
        await state("B", "u1", { open: ["/project/src1/kept.csv"] });

        await follow({ moved: [moved("ka", from, "b.csv")] });

        expect((await stateOf("A"))?.state).toEqual({ open: ["/project/src1/b.csv"], other: "/project/src1/kept.csv" });
        expect((await stateOf("B"))?.revision).toBe(1);
    });

    it("moves a chain of files, where a new path is the old path of another file", async () => {
        await list(SRC1, { a: "ka", b: "kb", c: "kc" });
        for (const path of ["a", "b", "c"]) await note(SRC1, path, path.toUpperCase());

        await follow({ moved: [moved("ka", "a", "b"), moved("kb", "b", "c"), moved("kc", "c", "d")] });

        expect(await itemsOf("src1")).toEqual({ b: "ka", c: "kb", d: "kc" });
        expect(await notesOf("src1")).toEqual({ b: "A", c: "B", d: "C" });
    });

    it("scenario: a new file at an old path", async () => {
        await list(SRC1, { "a.csv": "ka" });
        await note(SRC1, "a.csv", "A");

        await follow({ moved: [moved("ka", "a.csv", "b.csv")] });
        await list(SRC1, { "a.csv": "new", "b.csv": "ka" });

        expect(await itemsOf("src1")).toEqual({ "a.csv": "new", "b.csv": "ka" });
        expect(await notesOf("src1")).toEqual({ "b.csv": "A" });
    });

    it("removes what an old item at the new path knew", async () => {
        await list(SRC1, { "a.csv": "ka", "b.csv": "gone" });
        await note(SRC1, "a.csv", "A");
        await note(SRC1, "b.csv", "of a file that is gone");

        await follow({ moved: [moved("ka", "a.csv", "b.csv")] });

        expect(await itemsOf("src1")).toEqual({ "b.csv": "ka" });
        expect(await notesOf("src1")).toEqual({ "b.csv": "A" });
    });

    it("keeps the note when the listing wrote the new path before the look", async () => {
        await list(SRC1, { "a.csv": "ka" });
        await note(SRC1, "a.csv", "A");
        await list(SRC1, { "b.csv": "ka" });

        await follow({ moved: [moved("ka", "a.csv", "b.csv")] });

        expect(await itemsOf("src1")).toEqual({ "b.csv": "ka" });
        expect(await notesOf("src1")).toEqual({ "b.csv": "A" });
    });

    it("scenario: a listing that stops at its ceiling", async () => {
        await list(SRC1, { "a.csv": "ka", "unlisted.csv": "ku" });

        await follow({ moved: [moved("ka", "a.csv", "b.csv")] });

        expect(await itemsOf("src1")).toEqual({ "b.csv": "ka", "unlisted.csv": "ku" });
    });

    it("moves the download row of a file", async () => {
        const row = {
            indexRootId: "src1",
            path: "a.csv",
            version: "v1",
            sizeBytes: 1,
            requestKey: "k",
            requestPath: "a.csv",
            requestFiles: 2,
            source: { kind: "url", url: "https://example.org/a.csv" } as const,
            analysisId: "A",
            reason: "why",
        };
        (await writeDownloads(pool, [row, { ...row, path: "b.csv" }]))._unsafeUnwrap();
        await list(SRC1, { "a.csv": "ka", "b.csv": "kb" });

        await follow({ moved: [moved("ka", "a.csv", "b.csv"), moved("kb", "b.csv", "c.csv")] });

        const { rows } = await pool.query("SELECT path FROM cortex_downloads ORDER BY path");
        expect(rows).toEqual([{ path: "b.csv" }, { path: "c.csv" }]);
    });

    it("drops the row of a file that moves to a path that no item can hold", async () => {
        await list(SRC1, { "a.csv": "ka" });
        await note(SRC1, "a.csv", "A");
        await finding("A", "e1", ["/project/src1/a.csv"]);

        await follow({ moved: [moved("ka", "a.csv", "bad\\name\u0000.csv")] });

        expect(await itemsOf("src1")).toEqual({});
        expect(await notesOf("src1")).toEqual({});
        expect(await targetsOf("e1")).toEqual(["/project/src1/a.csv"]);
    });

    it("changes nothing for a move whose key is not at the old path", async () => {
        await list(SRC1, { "a.csv": "other", "b.csv": "kb" });
        await finding("A", "e1", ["/project/src1/a.csv"]);

        await follow({ moved: [moved("ka", "a.csv", "b.csv")] });

        expect(await itemsOf("src1")).toEqual({ "a.csv": "other", "b.csv": "kb" });
        expect(await targetsOf("e1")).toEqual(["/project/src1/a.csv"]);
    });
});

describe("the findings and the outputs follow a key", () => {
    it("scenario: a finding whose output got another name", async () => {
        const next = "runs/r1/s1/output/b.csv";
        await output(A, OUTPUT, "ka");
        await note(A, OUTPUT, "A");
        await list(SRC1, { [`out/A/${OUTPUT}`]: "ka" });
        await finding("A", "own", [OUTPUT]);
        await finding("B", "sibling", [`/A/${OUTPUT}`, OUTPUT]);
        await finding("A", "drive", [`/project/src1/out/A/${OUTPUT}`]);

        await follow({ moved: [moved("ka", `out/A/${OUTPUT}`, `out/A/${next}`)], places: [PLACE] });

        expect(await itemsOf("A")).toEqual({ [next]: "ka" });
        expect(await notesOf("A")).toEqual({ [next]: "A" });
        expect(await itemsOf("src1")).toEqual({ [`out/A/${next}`]: "ka" });
        expect(await targetsOf("own")).toEqual([next]);
        // The bare path of another analysis names a file of that analysis.
        expect(await targetsOf("sibling")).toEqual([`/A/${next}`, OUTPUT]);
        expect(await targetsOf("drive")).toEqual([`/project/src1/out/A/${next}`]);
    });

    it("scenario: an output that leaves its analysis", async () => {
        await output(A, OUTPUT, "ka");
        await note(A, OUTPUT, "A");
        await list(SRC1, { [`out/A/${OUTPUT}`]: "ka" });
        await finding("A", "own", [OUTPUT, `/A/${OUTPUT}`]);

        await follow({ moved: [moved("ka", `out/A/${OUTPUT}`, "shared/a.csv")], places: [PLACE] });

        expect(await targetsOf("own")).toEqual(["/project/src1/shared/a.csv"]);
        expect(await itemsOf("A")).toEqual({ [OUTPUT]: "ka" });
        expect(await notesOf("A")).toEqual({ [OUTPUT]: "A" });
        expect(await itemsOf("src1")).toEqual({ "shared/a.csv": "ka" });
    });

    it("follows an output that no listing of the index root holds", async () => {
        await output(A, OUTPUT, "ka");

        await follow({ moved: [moved("ka", `out/A/${OUTPUT}`, "out/A/a.csv")], places: [PLACE] });

        expect(await itemsOf("A")).toEqual({ "a.csv": "ka" });
    });

    it("moves two outputs that change places, with their notes and their findings", async () => {
        const other = "runs/r1/s1/output/b.csv";
        await output(A, OUTPUT, "ka");
        await output(A, other, "kb");
        await note(A, OUTPUT, "A");
        await note(A, other, "B");
        await finding("A", "e1", [OUTPUT]);
        await finding("A", "e2", [other]);
        await state("A", "u1", { file: OUTPUT });
        await state("B", "u1", { file: OUTPUT });

        await follow({
            moved: [moved("ka", `out/A/${OUTPUT}`, `out/A/${other}`), moved("kb", `out/A/${other}`, `out/A/${OUTPUT}`)],
            places: [PLACE],
        });

        expect(await itemsOf("A")).toEqual({ [OUTPUT]: "kb", [other]: "ka" });
        expect(await notesOf("A")).toEqual({ [OUTPUT]: "B", [other]: "A" });
        expect(await targetsOf("e1")).toEqual([other]);
        expect(await targetsOf("e2")).toEqual([OUTPUT]);
        expect(await stateOf("A")).toEqual({ revision: 2, state: { file: other } });
        expect(await stateOf("B")).toEqual({ revision: 1, state: { file: OUTPUT } });
    });

    it("keeps a target past 512 bytes, and removes a link whose new target exists", async () => {
        const long = `${"d/".repeat(260)}a.csv`;
        await list(SRC1, { "a.csv": "ka", "b.csv": "kb" });
        await finding("A", "long", ["/project/src1/a.csv"]);
        await finding("A", "both", ["/project/src1/b.csv", "/project/src1/c.csv"]);

        await follow({ moved: [moved("ka", "a.csv", long), moved("kb", "b.csv", "c.csv")] });

        expect(await targetsOf("long")).toEqual(["/project/src1/a.csv"]);
        expect(await targetsOf("both")).toEqual(["/project/src1/c.csv"]);
    });
});

describe("a previous key joins two keys of one file", () => {
    const region: NewRegionWrite = {
        author: "u1",
        byAgent: false,
        region: {
            name: "Tumor",
            versionTag: null,
            place: {
                kind: "cells",
                map: "umap",
                corners: [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                ],
            },
        },
    };
    const move = { indexRootId: "src2", rekeyed: [{ previousKeys: ["old"], fileKey: "new", to: "in/a.csv" }] };

    async function setUp(): Promise<void> {
        await list(SRC1, { "a.csv": "old" });
        await note(SRC1, "a.csv", "A");
        for (const projectId of ["p1", "p2"]) (await makeFileRegion(pool, { projectId, fileKey: "old", previousKeys: [] }, region))._unsafeUnwrap();
        await finding("A", "e1", ["/project/src1/a.csv"]);
        await state("A", "u1", { open: "/project/src1/a.csv" });
    }

    async function expectMoved(): Promise<void> {
        expect(await itemsOf("src1")).toEqual({});
        expect(await itemsOf("src2")).toEqual({ "in/a.csv": "new" });
        expect(await notesOf("src2")).toEqual({ "in/a.csv": "A" });
        for (const projectId of ["p1", "p2"]) {
            expect((await listFileRegions(pool, { projectId, fileKey: "new", previousKeys: [] }))._unsafeUnwrap()).toHaveLength(1);
        }
        expect(await targetsOf("e1")).toEqual(["/project/src2/in/a.csv"]);
        expect(await stateOf("A")).toEqual({ revision: 2, state: { open: "/project/src2/in/a.csv" } });
    }

    it("scenario: a move to another drive, before the listing wrote the new item", async () => {
        await setUp();
        await follow(move);
        await list(SRC2, { "in/a.csv": "new" });
        await expectMoved();
    });

    it("scenario: a move to another drive, after the listing wrote the new item", async () => {
        await setUp();
        await list(SRC2, { "in/a.csv": "new" });
        await follow(move);
        await expectMoved();
    });

    it("keeps the note of the new item when it has one", async () => {
        await list(SRC1, { "a.csv": "old" });
        await note(SRC1, "a.csv", "old words");
        await list(SRC2, { "in/a.csv": "new" });
        await note(SRC2, "in/a.csv", "new words");

        await follow(move);

        expect(await itemsOf("src1")).toEqual({});
        expect(await notesOf("src2")).toEqual({ "in/a.csv": "new words" });
    });

    const samePath = { rekeyed: [{ previousKeys: ["k1"], fileKey: "k2", to: "a.csv" }] };

    it("keeps the item at its path and its note when only the key changes", async () => {
        await list(SRC1, { "a.csv": "k1" });
        await note(SRC1, "a.csv", "A");

        await follow(samePath);

        expect(await itemsOf("src1")).toEqual({ "a.csv": "k2" });
        expect(await notesOf("src1")).toEqual({ "a.csv": "A" });
    });

    it("keeps the note at the path over the note of a mount of the previous key in another index root", async () => {
        await list(SRC1, { "a.csv": "k1" });
        await note(SRC1, "a.csv", "at the path");
        await list(SRC2, { "in/a.csv": "k1" });
        await note(SRC2, "in/a.csv", "of the mount");

        await follow(samePath);

        expect(await itemsOf("src1")).toEqual({ "a.csv": "k2" });
        expect(await notesOf("src1")).toEqual({ "a.csv": "at the path" });
        expect(await itemsOf("src2")).toEqual({});
        expect(await notesOf("src2")).toEqual({});
    });

    it("takes one note of two mounts of the previous key, and removes each old item", async () => {
        await list(SRC1, { "a.csv": "old", "mirror/a.csv": "old" });
        await note(SRC1, "mirror/a.csv", "A");

        await follow(move);

        expect(await itemsOf("src1")).toEqual({});
        expect(await notesOf("src2")).toEqual({ "in/a.csv": "A" });
    });

    it("gives the output the new key, and the finding its new path", async () => {
        await output(A, OUTPUT, "old");
        await finding("A", "own", [OUTPUT]);

        await follow(move);

        expect(await itemsOf("A")).toEqual({ [OUTPUT]: "new" });
        expect(await targetsOf("own")).toEqual(["/project/src2/in/a.csv"]);
    });
});

describe("each previous key of a file goes to the file", () => {
    const region = (name: string): NewRegionWrite => ({
        author: "u1",
        byAgent: false,
        region: {
            name,
            versionTag: null,
            place: {
                kind: "cells",
                map: "umap",
                corners: [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                ],
            },
        },
    });

    async function draw(fileKey: string, name: string): Promise<void> {
        (await makeFileRegion(pool, { projectId: "p1", fileKey, previousKeys: [] }, region(name)))._unsafeUnwrap();
    }

    /** The names of the regions of one key alone. */
    async function regionsOn(fileKey: string): Promise<string[]> {
        return (await listFileRegions(pool, { projectId: "p1", fileKey, previousKeys: [] }))._unsafeUnwrap().map((found) => found.name);
    }

    /** The count of the items of all index roots. */
    async function indexRootItems(): Promise<number> {
        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_items WHERE owner_kind = 'index_root'");
        return rows[0]?.n ?? 0;
    }

    /** The file with the key `k1` in `src1`, before it goes to `src2` and back with the key `k3`. */
    async function setUp(): Promise<void> {
        await list(SRC1, { "a.csv": "k1" });
        await note(SRC1, "a.csv", "A");
        await draw("k1", "r");
        await finding("A", "e1", ["/project/src1/a.csv"]);
    }

    const back = { rekeyed: [{ previousKeys: ["k2", "k1"], fileKey: "k3", to: "a.csv" }] };

    async function expectBack(): Promise<void> {
        expect(await indexRootItems()).toBe(1);
        expect(await itemsOf("src1")).toEqual({ "a.csv": "k3" });
        expect(await notesOf("src1")).toEqual({ "a.csv": "A" });
        expect(await regionsOn("k3")).toEqual(["r"]);
        expect(await targetsOf("e1")).toEqual(["/project/src1/a.csv"]);
    }

    it("scenario: there and back with no look between", async () => {
        await setUp();

        await follow(back);

        await expectBack();
        await follow(back);
        await expectBack();
    });

    for (const listedFirst of [false, true]) {
        it(`scenario: there and back with a look between, the listing ${listedFirst ? "before" : "after"} the last look`, async () => {
            await setUp();
            await list(SRC2, { "a.csv": "k2" });
            await follow({ indexRootId: "src2", rekeyed: [{ previousKeys: ["k1"], fileKey: "k2", to: "a.csv" }] });
            expect(await notesOf("src2")).toEqual({ "a.csv": "A" });
            if (listedFirst) await list(SRC1, { "a.csv": "k3" });

            await follow(back);

            await expectBack();
        });
    }

    it.each([
        ["the newest previous key over an older one at the new path", "k1", "of k2"],
        ["the item at the new path for the same key", "k2", "at the path"],
        ["the item at the new path with the new key", "k3", "at the path"],
        ["the item at the new path with no key", null, "at the path"],
    ])("takes the note of %s", async (_, key, words) => {
        await list(SRC1, { "a.csv": key });
        await note(SRC1, "a.csv", "at the path");
        await list(SRC2, { "in/a.csv": "k2" });
        await note(SRC2, "in/a.csv", "of k2");

        await follow(back);

        expect(await indexRootItems()).toBe(1);
        expect(await itemsOf("src1")).toEqual({ "a.csv": "k3" });
        expect(await notesOf("src1")).toEqual({ "a.csv": words });
    });

    it("takes the note of the newest previous key when the item at the new path has none", async () => {
        await list(SRC1, { "a.csv": "k3" });
        await list(SRC2, { "old/a.csv": "k1", "new/a.csv": "k2" });
        await note(SRC2, "old/a.csv", "of k1");
        await note(SRC2, "new/a.csv", "of k2");

        await follow(back);

        expect(await itemsOf("src2")).toEqual({});
        expect(await notesOf("src1")).toEqual({ "a.csv": "of k2" });
    });

    it("leaves one item of a file with 8 previous keys in 8 index roots, with each record of each key", async () => {
        const keys = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `p${n}`);
        const targets: string[] = [];
        for (const [at, key] of keys.entries()) {
            const indexRootId = `old${at}`;
            await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending')", [indexRootId]);
            await list({ kind: "index_root", indexRootId }, { [`${key}.csv`]: key });
            await draw(key, key);
            targets.push(`/project/${indexRootId}/${key}.csv`);
        }
        // The newest previous key with a note is `p3`.
        await note({ kind: "index_root", indexRootId: "old6" }, "p7.csv", "of p7");
        await note({ kind: "index_root", indexRootId: "old2" }, "p3.csv", "of p3");
        for (const [at, target] of targets.entries()) await finding("A", `e${at}`, [target]);
        await state("A", "u1", { open: targets });

        await follow({ rekeyed: [{ previousKeys: keys, fileKey: "now", to: "a.csv" }] });

        expect(await indexRootItems()).toBe(1);
        expect(await itemsOf("src1")).toEqual({ "a.csv": "now" });
        expect(await notesOf("src1")).toEqual({ "a.csv": "of p3" });
        expect(await regionsOn("now")).toEqual(keys);
        for (const at of keys.keys()) expect(await targetsOf(`e${at}`)).toEqual(["/project/src1/a.csv"]);
        expect((await stateOf("A"))?.state).toEqual({ open: keys.map(() => "/project/src1/a.csv") });
    });

    it("gives the outputs of each previous key the new key, and the output at the new path stays there", async () => {
        const other = "runs/r1/s1/output/b.csv";
        await output(A, OUTPUT, "k1");
        await output(A, other, "k2");
        await note(A, OUTPUT, "at the path");
        await finding("A", "own", [other]);

        await follow({ rekeyed: [{ previousKeys: ["k2", "k1"], fileKey: "k3", to: `out/A/${OUTPUT}` }], places: [PLACE] });

        expect(await itemsOf("A")).toEqual({ [OUTPUT]: "k3", [other]: "k3" });
        expect(await notesOf("A")).toEqual({ [OUTPUT]: "at the path" });
        expect(await targetsOf("own")).toEqual([OUTPUT]);
    });

    const sibling = "runs/r1/s1/output/b.csv";
    const onto = { rekeyed: [{ previousKeys: ["k2"], fileKey: "k3", to: `out/A/${OUTPUT}` }], places: [PLACE] };

    /** `OUTPUT` with `key`, and `sibling` with the previous key, both with a note. */
    async function outputAtNewPath(key: string | null): Promise<void> {
        await output(A, OUTPUT, "set-below");
        await pool.query("UPDATE cortex_items SET file_id = $1 WHERE owner_id = 'A'", [key]);
        await output(A, sibling, "k2");
        await note(A, OUTPUT, "at the path");
        await note(A, sibling, "of k2");
        await finding("A", "own", [sibling, `/A/${sibling}`]);
        await state("A", "u1", { file: sibling });
    }

    it.each([
        ["the new key", "k3"],
        ["no key", null],
    ])("keeps the output at the new path that has %s, with its note", async (_, key) => {
        await outputAtNewPath(key);

        await follow(onto);

        expect(await itemsOf("A")).toEqual({ [OUTPUT]: key === null ? null : "k3", [sibling]: "k3" });
        expect(await notesOf("A")).toEqual({ [OUTPUT]: "at the path", [sibling]: "of k2" });
        expect(await targetsOf("own")).toEqual([OUTPUT, `/A/${OUTPUT}`]);
        expect((await stateOf("A"))?.state).toEqual({ file: OUTPUT });
    });

    it("leaves an output dataset at the new path with no key", async () => {
        const dataset = "runs/r1/s1/output/a.zarr";
        const origin = { by: "step", runId: "r1", stepId: "s1", stepTitle: "DE", role: "output", hash: "h", artifactType: "output" } as const;
        (
            await upsertStepItems(pool, A, [
                {
                    path: dataset,
                    sizeBytes: 1,
                    format: null,
                    columns: null,
                    kind: "dataset",
                    dataset: "zarr",
                    members: 2,
                    origin: { ...origin, template: null, linkTarget: null },
                },
            ])
        )._unsafeUnwrap();

        await follow({ rekeyed: [{ previousKeys: ["k1"], fileKey: "k2", to: `out/A/${dataset}` }], places: [PLACE] });

        expect(await itemsOf("A")).toEqual({ [dataset]: null });
    });

    it("removes the output at the new path that has the key of a different file", async () => {
        await outputAtNewPath("different");

        await follow(onto);

        expect(await itemsOf("A")).toEqual({ [OUTPUT]: "k3" });
        expect(await notesOf("A")).toEqual({ [OUTPUT]: "of k2" });
        expect(await targetsOf("own")).toEqual([OUTPUT, `/A/${OUTPUT}`]);
    });
});

describe("a look keeps its bounds", () => {
    it("fails for two files at one path, and changes nothing", async () => {
        await list(SRC1, { "a.csv": "k1" });
        await note(SRC1, "a.csv", "A");
        await finding("A", "e1", ["/project/src1/a.csv"]);

        const failed = await followFileKeys(pool, {
            indexRootId: "src1",
            moved: [],
            rekeyed: [
                { previousKeys: ["k1"], fileKey: "k2", to: "in/c.csv" },
                { previousKeys: ["j1"], fileKey: "j2", to: "in/c.csv" },
            ],
            places: [],
        });

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "look_keys_to_path_idx" });
        expect(await itemsOf("src1")).toEqual({ "a.csv": "k1" });
        expect(await notesOf("src1")).toEqual({ "a.csv": "A" });
        expect(await targetsOf("e1")).toEqual(["/project/src1/a.csv"]);
    });

    it("follows each file of a look with more keys than one page", async () => {
        const count = 10_001;
        await pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, format, version, modified_at, file_id)
             SELECT 'index_root', 'src1', 'raw/f' || n, 'listed', 'file', 1, 'csv', 'v1', now(), 'k' || n FROM generate_series(1, $1) AS n`,
            [count],
        );

        await follow({ moved: Array.from({ length: count }, (_, i) => moved(`k${i + 1}`, `raw/f${i + 1}`, `new/f${i + 1}`)) });

        const { rows } = await pool.query("SELECT count(*)::int AS n FROM cortex_items WHERE path = 'new/f' || substr(file_id, 2)");
        expect(rows).toEqual([{ n: count }]);
    });
});

describe("the paths of a state move with their files", () => {
    it("scenario: an open tab of a moved file", async () => {
        await list(SRC1, { "raw/a.tif": "ka" });
        await writeThreeTimes({ tabs: [{ path: "/project/src1/raw/a.tif" }], note: "/project/src1/raw/a.tif is open", "/project/src1/raw/a.tif": { zoom: 2 } });
        await state("A", "u2", { tabs: ["/project/src1/raw/b.tif"] });

        await follow({ moved: [moved("ka", "raw/a.tif", "2026/a.tif")] });

        expect(await stateOf("A")).toEqual({
            revision: 4,
            state: { tabs: [{ path: "/project/src1/2026/a.tif" }], note: "/project/src1/raw/a.tif is open", "/project/src1/2026/a.tif": { zoom: 2 } },
        });
        expect((await stateOf("A", "u2"))?.revision).toBe(1);
    });

    it("scenario: a window with the old state", async () => {
        await list(SRC1, { "raw/a.tif": "ka" });
        await writeThreeTimes({ file: "/project/src1/raw/a.tif" });
        await follow({ moved: [moved("ka", "raw/a.tif", "2026/a.tif")] });

        const write = await writeWorkbenchState(pool, { analysisId: "A", userId: "u1", revision: 3, format: 1, state: {} });

        expect(write._unsafeUnwrapErr()).toEqual({ type: "stale_revision", revision: 4 });
    });

    it("leaves a state whose new text is past the limit of a write", async () => {
        const padded = (bytes: number) => {
            const value = { file: "/project/src1/a.csv", pad: "" };
            return { ...value, pad: "x".repeat(bytes - Buffer.byteLength(JSON.stringify(value))) };
        };
        await list(SRC1, { "a.csv": "ka" });
        await state("A", "u1", padded(MAX_WORKBENCH_STATE_BYTES));
        // The new path is one byte longer, thus this state is at the limit after the look.
        await state("A", "u2", padded(MAX_WORKBENCH_STATE_BYTES - 1));

        await follow({ moved: [moved("ka", "a.csv", "ab.csv")] });

        expect(await stateOf("A")).toEqual({ revision: 1, state: padded(MAX_WORKBENCH_STATE_BYTES) });
        const atLimit = await stateOf("A", "u2");
        expect(atLimit?.revision).toBe(2);
        expect(atLimit?.state.file).toBe("/project/src1/ab.csv");
    });

    it("changes the states of each page", async () => {
        await list(SRC1, { "a.csv": "ka" });
        await pool.query(`INSERT INTO cortex_workbench_states (analysis_id, user_id, revision, format, state)
                          SELECT 'A' || (n % 7), 'u' || n, 1, 1, '{"file":"/project/src1/a.csv"}' FROM generate_series(1, 250) AS n`);

        await follow({ moved: [moved("ka", "a.csv", "b.csv")] });

        const { rows } = await pool.query(
            `SELECT count(*)::int AS n FROM cortex_workbench_states WHERE revision = 2 AND state::text = '{"file":"/project/src1/b.csv"}'`,
        );
        expect(rows).toEqual([{ n: 250 }]);
    });

    async function writeThreeTimes(value: Record<string, unknown>): Promise<void> {
        await state("A", "u1", value);
        for (const revision of [1, 2]) (await writeWorkbenchState(pool, { analysisId: "A", userId: "u1", revision, format: 1, state: value }))._unsafeUnwrap();
    }
});

describe("a look and the removal of its index root", () => {
    it("lets a removal that holds the profile row end, then changes nothing", async () => {
        await list(SRC1, { "a.csv": "ka", "b.csv": "kb" });
        const removal = await pool.connect();
        try {
            await removal.query("BEGIN");
            await removal.query("SELECT FROM cortex_index_root_profiles WHERE index_root_id = 'src1' FOR UPDATE");
            const { rows } = await removal.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            // Two files change places, thus the look writes each row two times.
            const look = followFileKeys(pool, {
                indexRootId: "src1",
                moved: [moved("ka", "a.csv", "b.csv"), moved("kb", "b.csv", "a.csv")],
                rekeyed: [],
                places: [],
            }).match(
                () => "ok",
                (error) => error,
            );
            const waits = () => pool.query("SELECT FROM pg_stat_activity WHERE pg_blocking_pids(pid) @> ARRAY[$1]::int[]", [rows[0]?.pid]);
            for (let tries = 0; tries < 500 && (await waits()).rowCount === 0; tries++) await sleep(10);

            expect((await deleteIndexRootProfiles(removal, ["src1"]))._unsafeUnwrap()).toBe(1);
            await removal.query("COMMIT");

            expect(await look).toBe("ok");
        } finally {
            await removal.query("ROLLBACK");
            removal.release();
        }
    });

    it("keeps the note of the item that stays when a delete takes the note of the donor", async () => {
        await list(SRC1, { "a.csv": "k1" });
        await note(SRC1, "a.csv", "at the path");
        await list(SRC2, { "in/a.csv": "k2" });
        await note(SRC2, "in/a.csv", "of k2");
        const other = await pool.connect();
        try {
            await other.query("BEGIN");
            await other.query("DELETE FROM cortex_file_notes WHERE owner_id = 'src2'");
            const { rows } = await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            const look = followFileKeys(pool, {
                indexRootId: "src1",
                moved: [],
                rekeyed: [{ previousKeys: ["k2", "k1"], fileKey: "k3", to: "a.csv" }],
                places: [],
            }).match(
                () => "ok",
                (error) => error,
            );
            const waits = () => pool.query("SELECT FROM pg_stat_activity WHERE pg_blocking_pids(pid) @> ARRAY[$1]::int[]", [rows[0]?.pid]);
            for (let tries = 0; tries < 500 && (await waits()).rowCount === 0; tries++) await sleep(10);
            await other.query("COMMIT");

            expect(await look).toBe("ok");
            expect(await notesOf("src1")).toEqual({ "a.csv": "at the path" });
        } finally {
            await other.query("ROLLBACK");
            other.release();
        }
    });

    it("changes nothing for an index root with no profile row", async () => {
        await list(SRC2, { "in/a.csv": "k1" });
        await note(SRC2, "in/a.csv", "A");
        (await deleteIndexRootProfiles(pool, ["src1"]))._unsafeUnwrap();

        await follow({ rekeyed: [{ previousKeys: ["k1"], fileKey: "k2", to: "a.csv" }] });

        expect(await itemsOf("src2")).toEqual({ "in/a.csv": "k1" });
        expect(await notesOf("src2")).toEqual({ "in/a.csv": "A" });
    });
});

describe("the links that name a file", () => {
    it("have an index on their target", async () => {
        const { rows } = await pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_memory_links_file_target'",
        );
        expect(rows[0]?.indexdef).toContain("(target) WHERE (relation = ANY (ARRAY['file'::text, 'deliverable'::text]))");
    });
});

describe("a look that stops in the middle", () => {
    it("scenario: a look that stops in the middle", async () => {
        await output(A, OUTPUT, "ka");
        await note(A, OUTPUT, "A");
        await list(SRC1, { [`out/A/${OUTPUT}`]: "ka", "b.csv": "kb", "c.csv": "old" });
        await note(SRC1, "b.csv", "B");
        await finding("A", "e1", [OUTPUT, "/project/src1/b.csv"]);
        await state("A", "u1", { open: "/project/src1/b.csv" });
        (
            await makeFileRegion(
                pool,
                { projectId: "p1", fileKey: "old", previousKeys: [] },
                {
                    author: null,
                    byAgent: false,
                    region: {
                        name: "r",
                        versionTag: null,
                        place: {
                            kind: "cells",
                            map: "m",
                            corners: [
                                [0, 0],
                                [1, 0],
                                [1, 1],
                            ],
                        },
                    },
                },
            )
        )._unsafeUnwrap();
        (
            await writeDownloads(pool, [
                {
                    indexRootId: "src1",
                    path: "b.csv",
                    version: "v1",
                    sizeBytes: 1,
                    requestKey: "k",
                    requestPath: "b.csv",
                    requestFiles: 1,
                    source: { kind: "url", url: "https://example.org/b.csv" },
                    analysisId: "A",
                    reason: "why",
                },
            ])
        )._unsafeUnwrap();
        const tables = ["cortex_items", "cortex_file_notes", "cortex_downloads", "cortex_memory_links", "cortex_workbench_states", "cortex_file_regions"];
        const snapshot = async (): Promise<unknown[][]> =>
            Promise.all(tables.map(async (table) => (await pool.query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY 1`)).rows));
        const before = await snapshot();
        // The states are the last writes of a look.
        await pool.query(`CREATE FUNCTION stop_here() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stopped'; END $$`);
        await pool.query("CREATE TRIGGER stop_here BEFORE UPDATE ON cortex_workbench_states FOR EACH ROW EXECUTE FUNCTION stop_here()");
        const look: FileMoves = {
            indexRootId: "src1",
            moved: [moved("ka", `out/A/${OUTPUT}`, "out/A/a.csv"), moved("kb", "b.csv", "d.csv")],
            rekeyed: [{ previousKeys: ["old"], fileKey: "new", to: "e.csv" }],
            places: [PLACE],
        };

        const failed = await followFileKeys(pool, look);

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", cause: { message: "stopped" } });
        expect(await snapshot()).toEqual(before);

        await pool.query("DROP TRIGGER stop_here ON cortex_workbench_states");
        (await followFileKeys(pool, look))._unsafeUnwrap();
        expect(await notesOf("A")).toEqual({ "a.csv": "A" });
        expect(await notesOf("src1")).toEqual({ "d.csv": "B" });
        expect(await itemsOf("src1")).toEqual({ "out/A/a.csv": "ka", "d.csv": "kb", "e.csv": "new" });
        expect(await targetsOf("e1")).toEqual(["a.csv", "/project/src1/d.csv"]);
        expect((await pool.query("SELECT path FROM cortex_downloads")).rows).toEqual([{ path: "d.csv" }]);
    });

    it("sends no statement for a look with no move", async () => {
        const none = { connect: () => Promise.reject(new Error("no connection")) };
        (await followFileKeys(none, { indexRootId: "src1", moved: [], rekeyed: [], places: [PLACE] }))._unsafeUnwrap();
    });
});
