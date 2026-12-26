/**
 * The search over the items and the notes: one test for each scenario of the search in `project-file-index`, at the
 * level of the statement.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import { setItemGroups, upsertNotes, type NoteWrite, type StoredNote } from "../file-notes.js";
import {
    fileSearchStatement,
    queryProjectAnalysisIds,
    searchFiles,
    splitSql,
    type FileHit,
    type FileSearchPosition,
    type FileSearchQuery,
    type FileSearchReach,
} from "../file-search.js";
import {
    copyOutputColumns,
    recordStoredFiles,
    setAnalysisProject,
    upsertListedItems,
    upsertSessionItem,
    upsertStepItems,
    type AnalysisOwner,
    type ListedItem,
    type WriteOwner,
    type ItemShape,
} from "../items.js";
import { REASON_TEXT_CHARS, splitText } from "../search-words.js";

let pool: Pool;
let drop: () => Promise<void>;

const A: AnalysisOwner = { kind: "analysis", analysisId: "A", projectId: "P" };
const B: AnalysisOwner = { kind: "analysis", analysisId: "B", projectId: "P" };
const D: AnalysisOwner = { kind: "analysis", analysisId: "D", projectId: "Q" };
const DRIVE = { kind: "index_root", indexRootId: "d1" } as const;
const STEP = { runId: "r1", stepId: "de", stepTitle: "Differential expression" };
const DE = "runs/r1/de/output/de.csv";

const NEAR: number[] = [1, 0, 0];
const FAR: number[] = [0, 1, 0];
/** No cosine similarity is below it, thus each note is a hit by meaning. */
const EVERY_NOTE = -1;
const ALL_OPEN: FileSearchReach["namesOnly"] = { analysisIds: [], indexRootIds: [] };

beforeEach(async () => {
    ({ pool, drop } = await withSchema("file_search"));
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d1', 'pending'), ('other', 'pending')");
});

afterEach(async () => {
    await drop();
});

async function output(owner: AnalysisOwner, path: string, columns: string[] | null = null): Promise<void> {
    (
        await upsertStepItems(pool, owner, [
            {
                path,
                sizeBytes: 10,
                format: "csv",
                columns,
                kind: "file",
                origin: { by: "step", ...STEP, role: "output", hash: "h", artifactType: "output", template: null, linkTarget: null },
            },
        ])
    )._unsafeUnwrap();
}

async function listed(owner: WriteOwner, paths: readonly string[], columns: string[] | null = null): Promise<void> {
    const items: ListedItem[] = paths.map((path) => ({
        path,
        sizeBytes: 10,
        format: "csv",
        columns,
        version: "v1",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey: null,
        kind: "file",
    }));
    (await upsertListedItems(pool, owner, items))._unsafeUnwrap();
}

async function notes(owner: WriteOwner, writes: readonly NoteWrite[]): Promise<void> {
    (await upsertNotes(pool, owner, writes))._unsafeUnwrap();
}

function itemNote(path: string, description: string, embedding: number[] | null = NEAR): NoteWrite {
    return { note: { target: "item", path, note: { description, kind: "result-table" } }, embedding, textDigest: null };
}

function groupNote(key: string, over: Partial<Extract<StoredNote, { target: "group" }>> = {}, embedding: number[] | null = NEAR): NoteWrite {
    return {
        note: {
            target: "group",
            key,
            name: "plots",
            pattern: "figures/{gene}.png",
            files: 40,
            note: { description: "volcano plots", kind: "figure" },
            header: null,
            ...over,
        },
        embedding,
        textDigest: null,
    };
}

function reachOfA(outputs: FileSearchReach["outputs"] = []): FileSearchReach {
    return { ownAnalysisId: null, analysisIds: ["A", "B"], indexRootIds: ["d1"], outputs, namesOnly: ALL_OPEN };
}

type Query = Partial<Pick<FileSearchQuery, "reach" | "vector" | "limit" | "types">> & { readonly text?: string; readonly minSimilarity?: number | null };

async function search({ text = "", vector = NEAR, minSimilarity = EVERY_NOTE, ...query }: Query = {}): Promise<Awaited<ReturnType<typeof searchFiles>>> {
    const base = { reach: reachOfA(), limit: 10, ...searchedText(text), ...query };
    return searchFiles(pool, vector === null ? { ...base, vector } : { ...base, vector, minSimilarity });
}

/** The places of the words of a hit, or `meaning` for a hit with no word. */
function placesOf(hit: FileHit): string {
    return hit.why.length === 0 ? "meaning" : hit.why.map((match) => match.place).join("+");
}

/** The entries of the hits by words of a text, in their order. */
async function entries(text: string, query: Query = {}): Promise<string[]> {
    return (await search({ vector: null, text, ...query }))._unsafeUnwrap().hits.map((hit) => hit.entry);
}

async function hits(query: Parameters<typeof search>[0] = {}): Promise<[string, string, string, string][]> {
    return (await search(query))
        ._unsafeUnwrap()
        .hits.map((hit) => [hit.owner.kind === "analysis" ? hit.owner.analysisId : hit.owner.indexRootId, hit.type, hit.entry, placesOf(hit)]);
}

describe("searchFiles", () => {
    it("gives the group of equal outputs one time, and no plot, for a search by meaning", async () => {
        const plots = Array.from({ length: 40 }, (_, i) => `runs/r1/de/figures/GENE${i}.png`);
        for (const path of plots) await output(A, path);
        await notes(A, [{ ...groupNote("runs/r1/de/figures"), step: STEP }]);
        (
            await setItemGroups(
                pool,
                A,
                plots.map((path) => ({ path, key: "runs/r1/de/figures" })),
                { kind: "step", ...STEP },
            )
        )._unsafeUnwrap();

        const found = (await search({ text: "the plots of the genes" }))._unsafeUnwrap();

        expect(found.items).toBe(40);
        expect(found.hits).toEqual([
            {
                owner: { kind: "analysis", analysisId: "A" },
                type: "output-group",
                entry: "runs/r1/de/figures",
                title: null,
                why: [],
                fileTime: null,
                score: 1,
                origin: { runId: "r1", stepId: "de", stepTitle: "Differential expression", threadId: null },
                words: "volcano plots",
                descriptionOf: "group",
                kind: "figure",
                version: null,
                format: null,
                sizeBytes: null,
                shape: null,
                facts: { kind: "group", name: "plots", pattern: "figures/{gene}.png", files: 40 },
                headerPath: null,
            },
        ]);
    });

    it("gives one plot of a described group by its name, with the words of the group", async () => {
        await output(A, "runs/r1/de/figures/TP53.png");
        await notes(A, [{ ...groupNote("runs/r1/de/figures"), step: STEP }]);
        (await setItemGroups(pool, A, [{ path: "runs/r1/de/figures/TP53.png", key: "runs/r1/de/figures" }], { kind: "step", ...STEP }))._unsafeUnwrap();

        const [first, group] = (await search({ text: "tp53" }))._unsafeUnwrap().hits;

        expect(first).toMatchObject({
            entry: "runs/r1/de/figures/TP53.png",
            type: "output",
            why: [{ word: "tp53", place: "name", text: "TP53.png", start: 0, length: 4 }],
            score: null,
            words: "volcano plots",
            descriptionOf: "group",
            kind: "figure",
            shape: { kind: "file" },
            facts: null,
            sizeBytes: 10,
            format: "csv",
        });
        expect(group).toMatchObject({ entry: "runs/r1/de/figures", why: [] });
    });

    it("gives the title of the own note of a file, and none for another file or a group", async () => {
        const key = "runs/r1/de/figures";
        const [titled, older, grouped] = [`${key}/titled.png`, `${key}/older.png`, `${key}/grouped.png`];
        for (const path of [titled, older, grouped]) await output(A, path);
        await notes(A, [
            {
                note: { target: "item", path: titled, note: { title: "Volcano of TP53", description: "a plot", kind: "figure" } },
                embedding: NEAR,
                textDigest: null,
            },
            itemNote(older, "a plot"),
            { ...groupNote(key), step: STEP },
        ]);
        (
            await setItemGroups(
                pool,
                A,
                [titled, older, grouped].map((path) => ({ path, key })),
                { kind: "step", ...STEP },
            )
        )._unsafeUnwrap();

        const found = (await search({ vector: null, text: "png" }))._unsafeUnwrap().hits;

        expect(Object.fromEntries(found.map((hit) => [hit.entry, [hit.title, hit.descriptionOf]]))).toEqual({
            [titled]: ["Volcano of TP53", "item"],
            [older]: [null, "item"],
            [grouped]: [null, "group"],
            [key]: [null, "group"],
        });
        expect((await search({ vector: null, text: "TP53" }))._unsafeUnwrap().hits).toEqual([]);
    });

    it("gives column matches beside the group and keeps same-key groups of different analyses", async () => {
        const key = "runs/r1/de/figures";
        const path = `${key}/TP53.png`;
        await output(A, path, ["padj"]);
        await notes(A, [{ ...groupNote(key), step: STEP }]);
        await notes(B, [{ ...groupNote(key), step: STEP }]);
        (await setItemGroups(pool, A, [{ path, key }], { kind: "step", ...STEP }))._unsafeUnwrap();

        const found = await hits({ text: "padj", limit: 3 });

        expect(found[0]).toEqual(["A", "output", path, "column"]);
        expect(found.slice(1).sort()).toEqual([
            ["A", "output-group", key, "meaning"],
            ["B", "output-group", key, "meaning"],
        ]);
    });

    it("gives no hit by meaning for a file with no note, and gives it for the words of its name", async () => {
        await output(A, "runs/r1/de/logs/run.log");

        expect(await hits({ text: "errors of the alignment" })).toEqual([]);
        expect(await hits({ text: "RUN.log" })).toEqual([["A", "output", "runs/r1/de/logs/run.log", "name+name"]]);
        expect((await search({ text: "run.log" }))._unsafeUnwrap().hits[0]).toMatchObject({ words: "", descriptionOf: "none", score: null });
    });

    it("gives the matches by words first, then the hits by meaning, and no hit twice", async () => {
        await output(A, "runs/r1/de/output/padj_notes.txt");
        await output(A, DE, ["gene", "padj"]);
        await output(A, "runs/r1/de/output/other.csv", ["x"]);
        await notes(A, [itemNote(DE, "differential expression"), itemNote("runs/r1/de/output/other.csv", "other", FAR)]);

        const found = (await search({ text: "PADJ" }))._unsafeUnwrap().hits;

        expect(found.map((hit) => [hit.entry, placesOf(hit), hit.score])).toEqual([
            ["runs/r1/de/output/padj_notes.txt", "name", null],
            [DE, "column", 1],
            ["runs/r1/de/output/other.csv", "meaning", 0],
        ]);
        const limited = (await search({ text: "padj", limit: 1 }))._unsafeUnwrap();
        expect(limited.items).toBe(3);
        expect(limited.hits.map((hit) => hit.entry)).toEqual(["runs/r1/de/output/padj_notes.txt"]);
    });

    it("finds a group by the columns of its header, one time, and names the file of the header", async () => {
        const tables = ["raw/s1.csv", "raw/s2.csv", "raw/s3.csv"];
        await listed(DRIVE, tables);
        await notes(DRIVE, [groupNote("raw-tables", { files: 3, pattern: "raw/{sample}.csv", header: { path: "raw/s1.csv", columns: ["padj"] } })]);
        (
            await setItemGroups(
                pool,
                DRIVE,
                tables.map((path) => ({ path, key: "raw-tables" })),
                { kind: "listed", generation: "0" },
            )
        )._unsafeUnwrap();

        const found = (await search({ text: "padj" }))._unsafeUnwrap().hits;

        expect(found.map((hit) => [hit.type, hit.entry, placesOf(hit), hit.headerPath])).toEqual([
            ["project-file-group", "raw-tables", "column", "raw/s1.csv"],
        ]);
        expect(found[0]?.facts).toEqual({ kind: "group", name: "plots", pattern: "raw/{sample}.csv", files: 3 });
    });

    it("gives only the matches by words with no vector, and ranks no note of another width", async () => {
        await output(A, DE, ["padj"]);
        await output(A, "runs/r1/de/output/wide.csv");
        await notes(A, [itemNote(DE, "de", NEAR), itemNote("runs/r1/de/output/wide.csv", "wide", [1, 0, 0, 0])]);

        expect(await hits({ vector: null, text: "padj" })).toEqual([["A", "output", DE, "column"]]);
        expect((await search({ vector: null, text: "padj" }))._unsafeUnwrap().hits[0]).toMatchObject({ score: null, words: "de" });
        expect(await hits({ vector: null, text: "expression" })).toEqual([]);
        expect(await hits({ text: "" })).toEqual([["A", "output", DE, "meaning"]]);
        expect(await hits({ vector: [1, 0, 0, 0] })).toEqual([["A", "output", "runs/r1/de/output/wide.csv", "meaning"]]);
    });

    it("reads the items and the notes of the analyses and the roots of the reach, and of no other owner", async () => {
        await output(A, "a.csv");
        await output(B, DE);
        await output(D, "d.csv");
        await listed(DRIVE, ["drive.csv"]);
        await listed({ kind: "index_root", indexRootId: "other" }, ["other.csv"]);
        await notes(B, [itemNote(DE, "differential expression")]);
        await notes(D, [itemNote("d.csv", "of an analysis outside the reach")]);

        const found = (await search({ text: ".csv" }))._unsafeUnwrap();

        expect(found.items).toBe(3);
        expect(found.hits.map((hit) => hit.entry)).toEqual([DE, "a.csv", "drive.csv"]);
        expect(await hits({ reach: { ownAnalysisId: null, analysisIds: [], indexRootIds: ["d1"], outputs: [], namesOnly: ALL_OPEN }, text: ".csv" })).toEqual([
            ["d1", "project-file", "drive.csv", "name"],
        ]);
    });

    it("reads only the index roots for a reach with no analysis", async () => {
        await output(A, "a.csv");
        await notes(A, [itemNote("a.csv", "a")]);
        await listed(DRIVE, ["drive.csv"]);
        const reach: FileSearchReach = { ownAnalysisId: null, analysisIds: [], indexRootIds: ["d1"], outputs: [], namesOnly: ALL_OPEN };

        const found = (await search({ reach, text: ".csv" }))._unsafeUnwrap();

        expect([found.items, found.hits.map((hit) => hit.entry)]).toEqual([1, ["drive.csv"]]);
    });

    it("gives an analysis outside the reach no place before the limit", async () => {
        await output(A, "a.csv");
        await output(B, "b.csv");
        await notes(A, [itemNote("a.csv", "a", FAR)]);
        await notes(B, [itemNote("b.csv", "b", NEAR)]);
        const reach: FileSearchReach = { ownAnalysisId: null, analysisIds: ["A"], indexRootIds: ["d1"], outputs: [], namesOnly: ALL_OPEN };

        const found = (await search({ reach, limit: 1 }))._unsafeUnwrap();

        expect(found.items).toBe(1);
        expect(found.hits.map((hit) => hit.entry)).toEqual(["a.csv"]);
    });

    it("gives no hit for an item below the hidden directory of the harness, and no place to it", async () => {
        const hidden = [".sandbox/decision-records/padj.csv", ".SandBox/padj.csv"];
        for (const path of hidden) await output(A, path, ["padj"]);
        await listed(DRIVE, [".sandbox/padj.csv"], ["padj"]);
        await notes(
            A,
            hidden.map((path) => itemNote(path, "a record", NEAR)),
        );
        await notes(DRIVE, [itemNote(".sandbox/padj.csv", "a record", NEAR)]);
        // Only the first segment of a path is the rule.
        await output(A, ".sandboxed/padj.csv");
        await output(A, "runs/.sandbox/x.csv");
        await notes(A, [itemNote("runs/.sandbox/x.csv", "x", FAR)]);

        const exact = (await search({ vector: null, text: "padj", limit: 1 }))._unsafeUnwrap();

        expect([exact.hits.map((hit) => hit.entry), exact.last]).toEqual([[".sandboxed/padj.csv"], null]);
        expect(await hits({ text: "", limit: 1 })).toEqual([["A", "output", "runs/.sandbox/x.csv", "meaning"]]);
    });

    it("selects by the computed type", async () => {
        await output(A, "out.csv");
        (
            await upsertSessionItem(pool, A, {
                path: "notes/s.csv",
                sizeBytes: 1,
                format: "csv",
                columns: null,
                origin: { by: "thread", threadId: "t1", hash: "h" },
            })
        )._unsafeUnwrap();
        await listed(A, ["data/inputs/in.csv"]);
        await listed(DRIVE, ["drive.csv"]);
        await notes(A, [itemNote("out.csv", "o"), { ...groupNote("step-g"), step: STEP }, groupNote("profile-g")]);
        await notes(DRIVE, [{ note: { target: "dimension", key: "dimension/visit", name: "visit", seenIn: [] }, embedding: NEAR, textDigest: null }]);

        const types = async (selected: FileSearchQuery["types"]): Promise<string[]> =>
            (await hits({ types: selected, text: ".csv" })).map(([, , entry]) => entry).sort();

        expect(await types(["output"])).toEqual(["notes/s.csv", "out.csv"]);
        expect(await types(["project-file"])).toEqual(["data/inputs/in.csv", "drive.csv"]);
        const projectFiles = (await search({ types: ["project-file"], text: ".csv" }))._unsafeUnwrap().hits;
        expect(projectFiles.map((hit) => hit.version)).toEqual(["v1", "v1"]);
        expect(await types(["output-group"])).toEqual(["step-g"]);
        expect(await types(["project-file-group", "dimension"])).toEqual(["dimension/visit", "profile-g"]);
        const [dimension] = (await search({ types: ["dimension"] }))._unsafeUnwrap().hits;
        expect(dimension).toMatchObject({ version: null, descriptionOf: "none", words: "", facts: { kind: "dimension", name: "visit", seenIn: [] } });
        const [thread] = (await search({ types: ["output"], text: "s.csv" }))._unsafeUnwrap().hits;
        expect(thread?.origin).toEqual({ runId: null, stepId: null, stepTitle: null, threadId: "t1" });
        expect(thread?.version).toBeNull();
    });

    it("cuts the words to 400 characters with the warning, and gives the shape of a dataset", async () => {
        (
            await upsertListedItems(pool, DRIVE, [
                {
                    path: "cells",
                    sizeBytes: 100,
                    format: null,
                    columns: null,
                    version: "d1",
                    modifiedAt: "2026-12-01T00:00:00.000Z",
                    fileKey: null,
                    kind: "dataset",
                    dataset: "zarr",
                    members: 501,
                },
            ])
        )._unsafeUnwrap();
        await notes(DRIVE, [
            {
                note: { target: "item", path: "cells", note: { description: "x".repeat(395), kind: "single-cell", watchOut: "batch" } },
                embedding: NEAR,
                textDigest: null,
            },
        ]);

        const [hit] = (await search())._unsafeUnwrap().hits;

        expect(hit?.words).toBe(`${"x".repeat(395)} Watc`);
        expect(hit?.shape).toEqual({ kind: "dataset", dataset: "zarr", members: 501 });
    });

    it("sends one statement, and none for a limit of 0", async () => {
        const { querier, calls } = countingQuerier(pool);

        const none = await searchFiles(querier, { reach: reachOfA(), vector: NEAR, minSimilarity: null, ...searchedText("x"), limit: 0 });
        const empty = await searchFiles(querier, { reach: reachOfA(), vector: NEAR, minSimilarity: null, ...searchedText("x"), limit: 5 });

        expect(none._unsafeUnwrap()).toEqual({ hits: [], items: 0, last: null });
        expect(empty._unsafeUnwrap()).toEqual({ hits: [], items: 0, last: null });
        expect(calls()).toBe(1);
    });
});

describe("a search by meaning keeps places for the hits by meaning", () => {
    const found = async (text: string, limit: number): Promise<[string, string][]> =>
        (await hits({ text, limit })).map(([, , entry, places]) => [entry, places]);

    it("keeps the last place for the meaning when many hits by words are weak", async () => {
        await listed(
            DRIVE,
            Array.from({ length: 30 }, (_, i) => `cell_type/s${i}.csv`),
        );
        await output(A, "clusters.csv");
        await notes(A, [itemNote("clusters.csv", "annotation of each cluster")]);

        const page = await found("cell type", 8);

        expect(page.map(([, places]) => places)).toEqual([...Array<string>(7).fill("path+path"), "meaning"]);
        expect(page.at(-1)).toEqual(["clusters.csv", "meaning"]);
    });

    it.each([
        [8, 4, 4],
        [5, 3, 2],
        [1, 1, 0],
    ])("splits a limit of %d into %d hits by words and then %d by meaning", async (limit, byWords, byMeaning) => {
        const ten = Array.from({ length: 10 }, (_, i) => i);
        for (const i of ten) {
            await output(A, `words/padj_${i}.csv`);
            await output(A, `meaning/m${i}.csv`);
        }
        await notes(
            A,
            ten.flatMap((i) => [itemNote(`words/padj_${i}.csv`, "a table", NEAR), itemNote(`meaning/m${i}.csv`, "a table", [1, (i + 1) / 10, 0])]),
        );

        expect(await found("padj", limit)).toEqual([
            ...ten.slice(0, byWords).map((i): [string, string] => [`words/padj_${i}.csv`, "name"]),
            ...ten.slice(0, byMeaning).map((i): [string, string] => [`meaning/m${i}.csv`, "meaning"]),
        ]);
    });

    it("gives no hit by meaning that holds each word, also past the limit of the hits by words", async () => {
        await output(A, "padj_a.csv");
        await output(A, "padj_b.csv");
        // The last match by words, and the nearest note.
        await output(A, "de.csv", ["padj"]);
        await notes(A, [itemNote("de.csv", "differential expression", NEAR)]);

        // No other hit by meaning exists, thus the hits by words take each place.
        expect(await found("padj", 2)).toEqual([
            ["padj_a.csv", "name"],
            ["padj_b.csv", "name"],
        ]);

        await output(A, "other.csv");
        await notes(A, [itemNote("other.csv", "a different table", FAR)]);

        expect(await found("padj", 2)).toEqual([
            ["padj_a.csv", "name"],
            ["other.csv", "meaning"],
        ]);
    });
});

describe("a weak note is no hit by meaning", () => {
    const ten = Array.from({ length: 10 }, (_, i) => i);

    /** A file of the analysis `A` with no word of a text of these tests, and a note at about `similarity` to `NEAR`. */
    async function noted(path: string, embedding: number[]): Promise<void> {
        await output(A, path);
        await notes(A, [itemNote(path, "a table", embedding)]);
    }

    const at = (similarity: number): number[] => [similarity, Math.sqrt(1 - similarity ** 2), 0];

    it("gives no hit for a text that fits no note", async () => {
        await noted("a.csv", at(0.5));
        await noted("b.csv", FAR);

        expect(await hits({ text: "liver", minSimilarity: 0.6 })).toEqual([]);
    });

    it("gives only the near notes, and keeps a note exactly at the value", async () => {
        await noted("high.csv", at(0.9));
        // The cosine of 3, 4 and `NEAR` is 3/5, which is the double of 0.6 with no rounding.
        await noted("edge.csv", [3, 4, 0]);
        await noted("low.csv", at(0.5));

        const found = (await search({ minSimilarity: 0.6 }))._unsafeUnwrap().hits;

        expect(found.map((hit) => hit.entry)).toEqual(["high.csv", "edge.csv"]);
        expect(found[1]?.score).toBe(0.6);
    });

    it("keeps a note exactly at a value that `1 - (1 - value)` does not give back", async () => {
        // The cosine of 1, 3, 3, 9 and the first axis is 1/10, and `1 - (1 - 0.1)` is below 0.1.
        await noted("edge.csv", [1, 3, 3, 9]);

        expect(await hits({ vector: [1, 0, 0, 0], minSimilarity: 0.1 })).toEqual([["A", "output", "edge.csv", "meaning"]]);
    });

    it("gives the places of the weak notes to the hits by words", async () => {
        for (const i of ten) {
            await output(A, `padj_${i}.csv`);
            await noted(`m${i}.csv`, at(0.5));
        }

        const found = await hits({ text: "padj", limit: 8, minSimilarity: 0.6 });

        expect(found.map(([, , entry, places]) => [entry, places])).toEqual(ten.slice(0, 8).map((i) => [`padj_${i}.csv`, "name"]));
    });

    it("keeps a weak hit by words, with its score", async () => {
        await output(A, "padj.csv");
        await notes(A, [itemNote("padj.csv", "a table", FAR)]);

        const found = (await search({ text: "padj", minSimilarity: 0.6 }))._unsafeUnwrap().hits;

        expect(found.map((hit) => [hit.entry, placesOf(hit), hit.score])).toEqual([["padj.csv", "name", 0]]);
    });

    it.each([
        [50, 5],
        [3, 3],
    ])("gives with no value and a limit of %d the %d nearest notes, in their order", async (limit, count) => {
        // The nearest note has the last path, thus only the distance gives this order.
        for (const i of ten) await noted(`m${i}.csv`, [1, (10 - i) / 10, 0]);

        const found = (await search({ limit, minSimilarity: null }))._unsafeUnwrap().hits;

        expect(found.map((hit) => hit.entry)).toEqual([9, 8, 7, 6, 5].slice(0, count).map((i) => `m${i}.csv`));
    });

    it("gives with no value the other places to the hits by words", async () => {
        for (const i of ten) {
            await output(A, `padj_${i}.csv`);
            await noted(`m${i}.csv`, NEAR);
        }

        const found = await hits({ text: "padj", limit: 14, minSimilarity: null });

        expect(found.map(([, , , places]) => places)).toEqual([...Array<string>(9).fill("name"), ...Array<string>(5).fill("meaning")]);
    });
});

describe("the pages of a search with no vector", () => {
    type Found = [string, string, string, string];

    /** Reads each page with the position of the page before. */
    async function pages(limit: number, reach = tied): Promise<Found[]> {
        const found: Found[] = [];
        let after: FileSearchPosition | undefined;
        do {
            const page = (await searchFiles(pool, { reach, vector: null, ...searchedText("padj"), limit, after }))._unsafeUnwrap();
            found.push(...page.hits.map((hit): Found => [ownerOf(hit.owner), hit.type, hit.entry, placesOf(hit)]));
            after = page.last ?? undefined;
        } while (after !== undefined);
        return found;
    }

    function ownerOf(owner: WriteOwner | { kind: "analysis"; analysisId: string }): string {
        return owner.kind === "analysis" ? `analysis ${owner.analysisId}` : `index root ${owner.indexRootId}`;
    }

    // The index root `A` has the id of the analysis `A`, thus only the kind of the owner orders their files.
    const tied: FileSearchReach = { ownAnalysisId: null, analysisIds: ["A", "B"], indexRootIds: ["A"], outputs: [], namesOnly: ALL_OPEN };
    const rootA = { kind: "index_root", indexRootId: "A" } as const;
    const header = { header: { path: "runs/r1/de/t.csv", columns: ["padj"] } };

    beforeEach(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('A', 'pending')");
        await output(A, "runs/r1/de/t.csv", ["padj"]);
        await output(B, "runs/r1/de/t.csv", ["padj"]);
        await listed(rootA, ["runs/r1/de/t.csv"], ["padj"]);
        await notes(A, [{ ...groupNote("runs/r1/de/t.csv", header), step: STEP }]);
        // The collation "C" of a path puts `Z` before `a`, and the collation of the database does not.
        await output(A, "Z_padj.txt");
        await output(A, "a_padj.txt");
        await output(B, "a_padj.txt");
    });

    it("give the list of one search with a large limit, with a tie on each column of the order", async () => {
        const whole = await pages(100);

        expect(whole).toEqual([
            ["analysis A", "output", "Z_padj.txt", "name"],
            ["analysis A", "output", "a_padj.txt", "name"],
            ["analysis B", "output", "a_padj.txt", "name"],
            ["analysis A", "output-group", "runs/r1/de/t.csv", "column"],
            ["analysis A", "output", "runs/r1/de/t.csv", "column"],
            ["index root A", "project-file", "runs/r1/de/t.csv", "column"],
            ["analysis B", "output", "runs/r1/de/t.csv", "column"],
        ]);
        for (const limit of [1, 2, 3, 7]) expect(await pages(limit)).toEqual(whole);
    });

    it("give the list of one search with an own analysis, with a tie on each column of the order", async () => {
        const reach: FileSearchReach = { ...tied, ownAnalysisId: "B" };

        const whole = await pages(100, reach);

        expect(whole).toEqual([
            ["analysis B", "output", "a_padj.txt", "name"],
            ["analysis A", "output", "Z_padj.txt", "name"],
            ["analysis A", "output", "a_padj.txt", "name"],
            ["index root A", "project-file", "runs/r1/de/t.csv", "column"],
            ["analysis B", "output", "runs/r1/de/t.csv", "column"],
            ["analysis A", "output-group", "runs/r1/de/t.csv", "column"],
            ["analysis A", "output", "runs/r1/de/t.csv", "column"],
        ]);
        for (const limit of [1, 2, 3, 7]) expect(await pages(limit, reach)).toEqual(whole);
    });

    it("give the position of the last hit only when a match follows it, with no vector", async () => {
        const page = (await searchFiles(pool, { reach: tied, vector: null, ...searchedText("padj"), limit: 2 }))._unsafeUnwrap();
        const short = (await searchFiles(pool, { reach: tied, vector: null, ...searchedText("padj"), limit: 8 }))._unsafeUnwrap();
        const ranked = (await searchFiles(pool, { reach: tied, vector: NEAR, minSimilarity: EVERY_NOTE, ...searchedText("padj"), limit: 2 }))._unsafeUnwrap();

        expect(page.hits).toHaveLength(2);
        expect(page.last).toEqual({ rank: 0, key: "a_padj.txt", ownerId: "A", ownerKind: "analysis", scope: "item" });
        expect(short.last).toBeNull();
        expect(ranked.hits).toHaveLength(2);
        expect(ranked.last).toBeNull();
    });

    it.each([1, 2, 3, 7])("give no position with a last page that is exactly full, with a limit of %d", async (limit) => {
        const read = async (size: number, after?: FileSearchPosition) =>
            (await searchFiles(pool, { reach: tied, vector: null, ...searchedText("padj"), limit: size, after }))._unsafeUnwrap();
        // The page before ends where exactly `limit` of the seven matches stay.
        const after = limit === 7 ? undefined : ((await read(7 - limit)).last ?? undefined);

        const last = await read(limit, after);

        expect(last.hits).toHaveLength(limit);
        expect(last.last).toBeNull();
    });
});

describe("queryProjectAnalysisIds", () => {
    it("gives at most the limit of the analyses whose record names the project, in the order of the id", async () => {
        await output(B, "b.csv");
        await output(D, "d.csv");
        await output(A, "a.csv");
        const ofProject = async (projectId: string, limit = 10): Promise<string[]> => (await queryProjectAnalysisIds(pool, projectId, limit))._unsafeUnwrap();

        expect(await ofProject("P")).toEqual(["A", "B"]);
        expect(await ofProject("P", 1)).toEqual(["A"]);
        expect(await ofProject("unknown")).toEqual([]);

        (await setAnalysisProject(pool, "B", "Q"))._unsafeUnwrap();
        // A writer whose scope started before the move does not move the analysis back.
        await output(B, "late.csv");

        expect(await ofProject("P")).toEqual(["A"]);
        expect(await ofProject("Q")).toEqual(["B", "D"]);
    });
});

describe("one file gives one hit", () => {
    const COPY = `out/A/${DE}`;
    const place = { analysisId: "A", indexRootId: "d1", folder: "out/A" };

    beforeEach(async () => {
        await output(A, DE, ["gene", "padj"]);
        await notes(A, [itemNote(DE, "the note of the step")]);
        (await recordStoredFiles(pool, place, [{ path: DE, sizeBytes: 10, version: "v1", fileKey: null }]))._unsafeUnwrap();
        await listed(DRIVE, [COPY]);
        (await copyOutputColumns(pool, place.indexRootId, [place]))._unsafeUnwrap();
    });

    it("gives the item of the analysis, and not its copy, to a reach that reads the analysis", async () => {
        const found = (await search({ reach: reachOfA([place]), text: "padj", limit: 1 }))._unsafeUnwrap();

        expect(found.hits.map((hit) => [hit.entry, hit.words])).toEqual([[DE, "the note of the step"]]);
        expect(found.last).toBeNull();
    });

    it("gives the drive file with its columns and no word of the note to a reach without the analysis", async () => {
        const reach: FileSearchReach = { ownAnalysisId: null, analysisIds: ["D"], indexRootIds: ["d1"], outputs: [], namesOnly: ALL_OPEN };

        const found = (await search({ reach, text: "padj", limit: 1 }))._unsafeUnwrap().hits;

        expect(found.map((hit) => [hit.entry, placesOf(hit), hit.words])).toEqual([[COPY, "column", ""]]);
    });

    it("drops the drive file also when only its note matched", async () => {
        await listed(DRIVE, ["other.csv"]);
        await notes(DRIVE, [itemNote("other.csv", "a different file", FAR)]);
        await notes(DRIVE, [itemNote(COPY, "a note of the drive profile", [0.9, 0.1, 0])]);

        expect(await hits({ reach: reachOfA([place]), text: "out/A/", limit: 2 })).toEqual([
            ["A", "output", DE, "meaning"],
            ["d1", "project-file", "other.csv", "meaning"],
        ]);
    });

    it("gives a drive Zarr dataset beside the files that the step wrote inside the store", async () => {
        const store = "runs/r1/de/output/cells.zarr";
        const metadata = `${store}/zarr.json`;
        const chunk = `${store}/c/0`;
        await output(A, metadata);
        await output(A, chunk);
        (
            await upsertListedItems(pool, DRIVE, [
                {
                    path: `out/A/${store}`,
                    kind: "dataset",
                    dataset: "zarr",
                    members: 2,
                    sizeBytes: 20,
                    format: "zarr",
                    columns: null,
                    version: "v1",
                    modifiedAt: "2026-12-01T00:00:00Z",
                    fileKey: null,
                },
            ])
        )._unsafeUnwrap();

        expect((await hits({ reach: reachOfA([place]), text: "cells.zarr", vector: null })).sort()).toEqual([
            ["A", "output", chunk, "path+path"],
            ["A", "output", metadata, "path+name"],
            ["d1", "project-file", `out/A/${store}`, "name+name"],
        ]);
    });

    it("keeps the drive file when the reach names the place of an analysis that it does not read", async () => {
        const reach: FileSearchReach = { ownAnalysisId: null, analysisIds: ["B"], indexRootIds: ["d1"], outputs: [place], namesOnly: ALL_OPEN };

        expect(await hits({ reach, text: "padj" })).toEqual([["d1", "project-file", COPY, "column"]]);
    });

    it("changes no hit for a place in an index root outside the reach", async () => {
        const outside = { analysisId: "A", indexRootId: "other", folder: "out/A" };
        const query = { vector: NEAR, minSimilarity: EVERY_NOTE, ...searchedText("padj"), limit: 10 };

        expect(await hits({ reach: reachOfA([outside]), text: "padj" })).toEqual([
            ["A", "output", DE, "column"],
            ["d1", "project-file", COPY, "column"],
        ]);
        expect(await hits({ reach: reachOfA([outside, place]), text: "padj" })).toEqual([["A", "output", DE, "column"]]);
        expect(fileSearchStatement({ ...query, reach: reachOfA([outside]) })).toEqual(fileSearchStatement({ ...query, reach: reachOfA() }));
    });

    it("compares no set of rows with each file directly after a mass write, before the statistics know the project", async () => {
        const count = 400;
        for (const table of ["cortex_items", "cortex_file_notes"]) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        await pool.query(
            // A third of the outputs has its copy in the protected index root `d2`, and a third in a gone one, which the output
            // place lists again.
            `INSERT INTO cortex_items (owner_id, owner_kind, path, origin, shape, size_bytes, format, hash, run_id, step_id, step_title, role, artifact_type, group_key,
                 stored_version, stored_index_root_id)
             SELECT 'A', 'analysis', 'bulk/' || g || '.csv', 'step', 'file', 1, 'csv', 'h', 'r1', 's1', 'S', 'output', 'output', 'g' || g,
                 CASE WHEN g % 3 < 2 THEN 'v1' END, CASE g % 3 WHEN 0 THEN 'd2' WHEN 1 THEN 'gone' END
             FROM generate_series(1, $1::int) g`,
            [count],
        );
        await pool.query(
            `INSERT INTO cortex_items (owner_id, owner_kind, path, origin, shape, size_bytes, format, version, modified_at)
             SELECT 'd1', 'index_root', 'out/A/bulk/' || g || '.csv', 'listed', 'file', 1, 'csv', 'v1', now() FROM generate_series(1, $1::int) g`,
            [count],
        );
        await pool.query(
            `INSERT INTO cortex_file_notes (owner_id, owner_kind, target, key, words, kind, embedding)
             SELECT owner_id, owner_kind, 'item', path, 'a table', 'result-table', '[1,0,0]' FROM cortex_items WHERE path LIKE '%bulk/%'`,
        );
        await pool.query(
            `INSERT INTO cortex_file_notes (owner_id, owner_kind, target, key, name, pattern, files, words, kind, embedding)
             SELECT 'A', 'analysis', 'group', 'g' || g, 'tables', 'bulk/{n}.csv', 1, 'a group', 'result-table', '[1,0,0]' FROM generate_series(1, $1::int) g`,
            [count],
        );
        await pool.query(
            `INSERT INTO cortex_file_notes (owner_id, owner_kind, target, key, name, seen_in, embedding)
             VALUES ('A', 'analysis', 'dimension', 'dimension/csv', 'csv', '[]', '[1,0,0]')`,
        );
        const reach: FileSearchReach = { ...reachOfA([place]), indexRootIds: ["d1", "d2"], namesOnly: { analysisIds: [], indexRootIds: ["d2"] } };
        type PlanNode = {
            "Subplan Name"?: string;
            "Rows Removed by Filter"?: number;
            "Rows Removed by Join Filter"?: number;
            "Actual Loops": number;
            Plans?: PlanNode[];
        };
        const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

        for (const meaning of [{ vector: null }, { vector: NEAR, minSimilarity: 0.6 }]) {
            const statement = fileSearchStatement({ reach, ...meaning, ...searchedText("csv"), limit: 10 });
            const { rows } = await pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.values);
            const nodes = rows.flatMap((row) => nodesOf(row["QUERY PLAN"][0].Plan));
            const thrownAway = nodes.reduce(
                (sum, node) => sum + ((node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Join Filter"] ?? 0)) * node["Actual Loops"],
                0,
            );
            const loopsOf = (part: string): number | undefined => nodes.find((node) => node["Subplan Name"] === `CTE ${part}`)?.["Actual Loops"];

            expect(loopsOf("reopened")).toBeGreaterThan(0);
            expect(loopsOf("shielded")).toBeGreaterThan(0);
            expect(thrownAway).toBeLessThan(10 * count);
        }
    });

    it("takes a folder at the root of a drive", async () => {
        await listed(DRIVE, [DE]);
        const rootPlace = { analysisId: "A", indexRootId: "d1", folder: "" };

        expect(await hits({ reach: reachOfA([rootPlace]), text: "de.csv" })).toEqual([
            ["A", "output", DE, "name+name"],
            ["d1", "project-file", COPY, "name+name"],
        ]);
    });
});

describe("the folders of the output places", () => {
    const FILE = "x.csv";
    const at = (analysisId: string, folder: string) => ({ analysisId, indexRootId: "d1", folder });

    /** The files of the drive that stay hits: each one that no output place covers. */
    async function driveFiles(outputs: FileSearchReach["outputs"], paths: readonly string[]): Promise<{ words: string[]; meaning: string[] }> {
        await listed(DRIVE, paths);
        await notes(
            DRIVE,
            paths.map((path) => itemNote(path, "a copy on the drive")),
        );
        const reach = reachOfA(outputs);
        const onDrive = async (query: Query): Promise<string[]> =>
            (await search({ reach, limit: 50, ...query }))
                ._unsafeUnwrap()
                .hits.filter((hit) => hit.owner.kind === "index_root")
                .map((hit) => hit.entry)
                .sort();
        return { words: await onDrive({ vector: null, text: "csv" }), meaning: await onDrive({}) };
    }

    const both = (entries: string[]) => ({ words: entries, meaning: entries });

    it("gives a note of a group and of a dimension whose key is the path of a covered file", async () => {
        await output(A, "cohort.csv");
        await output(B, "visit");
        await listed(DRIVE, ["group/cohort.csv", "dimension/visit"]);
        await notes(DRIVE, [
            groupNote("group/cohort.csv", { name: "cohort" }),
            { note: { target: "dimension", key: "dimension/visit", name: "visit", seenIn: [] }, embedding: NEAR, textDigest: null },
        ]);
        const reach = reachOfA([at("A", "group"), at("B", "dimension")]);

        expect(await hits({ reach, vector: null, text: "cohort" })).toEqual([
            ["A", "output", "cohort.csv", "name"],
            ["d1", "project-file-group", "group/cohort.csv", "name"],
        ]);
        expect(await hits({ reach, vector: null, text: "visit" })).toEqual([
            ["d1", "dimension", "dimension/visit", "name"],
            ["B", "output", "visit", "name"],
        ]);
        expect(await hits({ reach })).toEqual([
            ["d1", "dimension", "dimension/visit", "meaning"],
            ["d1", "project-file-group", "group/cohort.csv", "meaning"],
        ]);
    });

    it("reads no output of an analysis outside the reach for the covered files", async () => {
        await output(A, FILE);
        // With one output place, the planner reads the outputs by the key from `p` alone, also with no list on `a`.
        await output(B, "y.csv");
        // Only a file of an index root asks for the covered set.
        await listed(DRIVE, ["out/x.csv"]);
        await pool.query(
            `INSERT INTO cortex_items (owner_id, owner_kind, path, origin, shape, size_bytes, format, hash, run_id, step_id, step_title, role, artifact_type)
             SELECT 'D', 'analysis', 'bulk/' || g || '.csv', 'step', 'file', 1, 'csv', 'h', 'r1', 's1', 'S', 'output', 'output' FROM generate_series(1, 2000) g`,
        );
        await pool.query("ANALYZE cortex_items, cortex_file_notes");
        type PlanNode = { Alias?: string; "Actual Rows": number; "Rows Removed by Filter"?: number; "Actual Loops": number; Plans?: PlanNode[] };
        const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];
        const statement = fileSearchStatement({ reach: reachOfA([at("A", "out"), at("B", "out-b")]), vector: null, ...searchedText("csv"), limit: 10 });

        const { rows } = await pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.values);
        const scans = rows.flatMap((row) => nodesOf(row["QUERY PLAN"][0].Plan)).filter((node) => node.Alias === "a");
        const read = scans.reduce((sum, node) => sum + (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"], 0);

        expect(read).toBeGreaterThan(0);
        expect(read).toBeLessThan(100);
    });

    it("covers the outputs of each of two analyses that name one folder", async () => {
        await output(A, FILE);
        await output(B, "y.csv");

        expect(await driveFiles([at("A", "out"), at("B", "out")], ["out/x.csv", "out/y.csv", "out/z.csv"])).toEqual(both(["out/z.csv"]));
    });

    it("covers no file of a folder that only starts with the name of an output place", async () => {
        await output(A, FILE);

        expect(await driveFiles([at("A", "out")], ["out/x.csv", "out2/x.csv"])).toEqual(both(["out2/x.csv"]));
    });

    it("looks for the outputs of each of two nested folders below its own folder", async () => {
        await output(A, FILE);
        await output(B, "y.csv");
        const paths = ["out/x.csv", "out/y.csv", "out/a/x.csv", "out/a/y.csv"];

        expect(await driveFiles([at("A", "out"), at("B", "out/a")], paths)).toEqual(both(["out/a/x.csv", "out/y.csv"]));
    });

    it("covers only the files at the top for the folder of the root", async () => {
        await output(A, FILE);

        expect(await driveFiles([at("A", "")], ["x.csv", "out/x.csv"])).toEqual(both(["out/x.csv"]));
    });
});

describe("the split of a text", () => {
    // A path column has the collation "C".
    it.each(["default", "C"])("is the same in SQL as in splitText, for a name with the collation %s", async (collation) => {
        const texts = [
            "raw_counts.csv",
            "rawCounts.csv",
            "RAWCounts",
            "aBcDe",
            "TP53_vs_WT-2.tsv",
            "  --leading and trailing__ ",
            "a..b//c\\d",
            "S01,S02;(liver)[x]{y}<z>",
            "say \"hello\" and 'bye'",
            "!#$%&*+=?@^`|~:",
            "tab\there\nline",
            "Überzählige_Straße.csv",
            "δΔ-données naïveCafé",
            "日本語_data",
            "no\u00a0break",
            "",
        ];

        const { rows } = await pool.query<{ split: string }>(
            `SELECT btrim(${splitSql("t.name")}, ' ') AS split
             FROM (SELECT u.name COLLATE "${collation}" AS name, u.at FROM unnest($1::text[]) WITH ORDINALITY AS u(name, at)) AS t
             ORDER BY t.at`,
            [texts],
        );

        expect(rows.map((row) => row.split)).toEqual(texts.map(splitText));
    });
});

describe("the words of a search", () => {
    it("matches a name whatever its separators are", async () => {
        for (const path of ["raw_counts.csv", "rawCounts.csv", "counts/raw.tsv", "other.csv"]) await output(A, path);

        expect((await entries("raw counts")).sort()).toEqual(["counts/raw.tsv", "rawCounts.csv", "raw_counts.csv"]);
    });

    it("finds words in different places, and no file that misses a word", async () => {
        await output(A, "de.csv", ["padj"]);
        await output(A, "other.csv", ["padj"]);
        await notes(A, [itemNote("de.csv", "Genes of the liver")]);

        expect(await entries("liver padj")).toEqual(["de.csv"]);
        expect(await entries("liver kidney")).toEqual([]);
    });

    it("matches a word from the start of a word, and a word of one letter as a whole word", async () => {
        for (const path of ["counts.csv", "discount.csv", "vitamin_c.csv", "cells.csv"]) await output(A, path);

        expect(await entries("count")).toEqual(["counts.csv"]);
        expect(await entries("c")).toEqual(["vitamin_c.csv"]);
    });

    it("keeps a quoted text whole, and takes a quote with no partner as a separator", async () => {
        await output(A, "raw_counts.csv");
        await output(A, "counts_raw.csv");

        expect(await entries('"raw_counts"')).toEqual(["raw_counts.csv"]);
        expect(await entries('"raw counts')).toEqual(["raw_counts.csv", "counts_raw.csv"]);
    });

    it("matches the words of a quoted text in their order with nothing between them", async () => {
        await output(A, "xraw_counts raw_x counts.csv");
        await output(A, "rawCounts.csv");

        expect(await entries('"raw_counts"')).toEqual(["rawCounts.csv"]);
        // A NUL is a separator, and no value of the statement holds it.
        expect(await entries('"raw\u0000counts"')).toEqual(["rawCounts.csv"]);
    });

    it("takes a quoted text of one character and a separator as a whole word", async () => {
        await output(A, "cc_.csv");
        await output(A, "vitamin_c.csv");

        expect(await entries('"c_"')).toEqual(["vitamin_c.csv"]);
    });

    it("takes a last word of one character in a quoted text as a whole word", async () => {
        await output(A, "raw_c.csv");
        await output(A, "raw_counts.csv");

        expect(await entries('"raw c"')).toEqual(["raw_c.csv"]);
    });

    it("gives no rank of the whole text in the name to a name where the last character only starts a word", async () => {
        await output(A, "raw_counts_c.csv");
        // Its key sorts last, thus only its rank puts it first.
        await output(A, "z/raw_c.csv");

        const found = (await search({ vector: null, text: "raw c" }))._unsafeUnwrap().hits;

        expect(found.map((hit) => [hit.entry, placesOf(hit)])).toEqual([
            ["z/raw_c.csv", "name+name"],
            ["raw_counts_c.csv", "name+name"],
        ]);
    });

    it("sends no statement for a text of separators with no vector", async () => {
        const { querier, calls } = countingQuerier(pool);

        const page = await searchFiles(querier, { reach: reachOfA(), vector: null, ...searchedText("---"), limit: 5 });

        expect(page._unsafeUnwrap()).toEqual({ hits: [], items: 0, last: null });
        expect(calls()).toBe(0);
    });

    it("gives the group of a note as the one hit, and no file of the group", async () => {
        const paths = ["raw/a.cel", "raw/b.cel"];
        await listed(DRIVE, paths);
        await notes(DRIVE, [groupNote("arrays", { note: { description: "microarray intensities", kind: "measurements" } })]);
        (
            await setItemGroups(
                pool,
                DRIVE,
                paths.map((path) => ({ path, key: "arrays" })),
                { kind: "listed", generation: "0" },
            )
        )._unsafeUnwrap();

        expect(await entries("microarray")).toEqual(["arrays"]);
    });

    it("orders the hits by the whole text in the name, then by the weakest place of the words", async () => {
        await listed(DRIVE, ["raw_counts.csv", "counts_raw.csv", "raw/counts.csv", "noted.csv"]);
        await listed(DRIVE, ["table.csv"], ["raw_counts"]);
        await notes(DRIVE, [itemNote("noted.csv", "raw counts")]);

        expect(await entries("raw_counts")).toEqual(["raw_counts.csv", "counts_raw.csv", "raw/counts.csv", "table.csv", "noted.csv"]);
    });

    it("gives a hit the group of its weakest word", async () => {
        await listed(DRIVE, ["liver.csv"]);
        await listed(DRIVE, ["x.csv"], ["liver", "counts"]);
        await notes(DRIVE, [itemNote("liver.csv", "counts")]);

        expect(await entries("liver counts")).toEqual(["x.csv", "liver.csv"]);
    });
});

describe("the reason of a hit", () => {
    const whyOf = async (text: string) => (await search({ vector: null, text }))._unsafeUnwrap().hits[0]?.why;

    it("marks the part that the word matched, in the name and in the real name of a column", async () => {
        await output(A, "rawCounts.csv", ["gene", "TP53"]);

        expect(await whyOf("count tp53")).toEqual([
            { word: "count", place: "name", text: "rawCounts.csv", start: 3, length: 5 },
            { word: "tp53", place: "column", text: "TP53", start: 0, length: 4 },
        ]);
    });

    it("gives the path of a file, and the sentence of a note with its warning apart", async () => {
        await output(A, "liver/de.csv");
        await notes(A, [
            {
                note: { target: "item", path: "liver/de.csv", note: { description: "Genes. Fold changes", kind: "result-table", watchOut: "Batch of two" } },
                embedding: NEAR,
                textDigest: null,
            },
        ]);

        expect(await whyOf("liver fold batch")).toEqual([
            { word: "liver", place: "path", text: "liver/de.csv", start: 0, length: 5 },
            { word: "fold", place: "note", text: "Fold changes", start: 0, length: 4 },
            { word: "batch", place: "note", text: "Batch of two", start: 0, length: 5 },
        ]);
        // The words that a hit puts before a warning are no text of the note.
        expect(await entries("watch")).toEqual([]);
    });

    it("gives the name and the pattern of a group, and a column of a dimension", async () => {
        await notes(DRIVE, [
            groupNote("plots", { name: "volcano", pattern: "figures/{gene}.png", note: null }),
            {
                note: {
                    target: "dimension",
                    key: "dimension/visit",
                    name: "visit",
                    seenIn: [{ kind: "column", path: "samples.csv", column: "Timepoint", values: null }],
                },
                embedding: NEAR,
                textDigest: null,
            },
        ]);

        expect(await whyOf("volcano figures")).toEqual([
            { word: "volcano", place: "name", text: "volcano", start: 0, length: 7 },
            { word: "figures", place: "path", text: "figures/{gene}.png", start: 0, length: 7 },
        ]);
        expect(await whyOf("visit timepoint")).toEqual([
            { word: "visit", place: "name", text: "visit", start: 0, length: 5 },
            { word: "timepoint", place: "column", text: "Timepoint", start: 0, length: 9 },
        ]);
    });

    it("cuts a long sentence of a note around the word", async () => {
        await output(A, "de.csv");
        await notes(A, [itemNote("de.csv", `${"filler ".repeat(280)}hepatocyte at the end`)]);

        const [match] = (await whyOf("hepatocyte")) ?? [];

        expect(match?.text.length).toBeLessThanOrEqual(REASON_TEXT_CHARS);
        expect(match?.text.slice(match.start, match.start + match.length)).toBe("hepatocyte");
    });
});

describe("the time of a file", () => {
    it("gives the last change of a listed file, the first write of an output, and null for a group and a dimension", async () => {
        await listed(DRIVE, ["drive.csv"]);
        await output(A, "out.csv");
        await pool.query("UPDATE cortex_items SET created_at = '2026-11-01T00:00:00Z' WHERE path = 'out.csv'");
        await notes(DRIVE, [
            groupNote("g"),
            { note: { target: "dimension", key: "dimension/visit", name: "visit", seenIn: [] }, embedding: NEAR, textDigest: null },
        ]);

        const found = (await search({ text: "csv" }))._unsafeUnwrap().hits;

        expect(Object.fromEntries(found.map((hit) => [hit.entry, hit.fileTime]))).toEqual({
            "drive.csv": "2026-12-01T00:00:00.000Z",
            "out.csv": "2026-11-01T00:00:00.000Z",
            g: null,
            "dimension/visit": null,
        });
    });
});

describe("an output that its open output place lists again is open", () => {
    const OTHER = "runs/r1/de/output/other.csv";
    const place = { analysisId: "A", indexRootId: "d1", folder: "out" };
    /** The index roots `d1` and `d2` are open. The stored copies are in `gone`. */
    const reach: FileSearchReach = { ownAnalysisId: null, analysisIds: ["A"], indexRootIds: ["d1", "d2"], outputs: [place], namesOnly: ALL_OPEN };

    beforeEach(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d2', 'pending')");
        await output(A, DE);
        await notes(A, [
            itemNote(DE, "treated cells"),
            { ...groupNote("g", { note: { description: "treated plots", kind: "figure" } }), step: STEP },
            { note: { target: "dimension", key: "dimension/treated", name: "treated", seenIn: [] }, embedding: NEAR, textDigest: null },
        ]);
        (await setItemGroups(pool, A, [{ path: DE, key: "g" }], { kind: "step", ...STEP }))._unsafeUnwrap();
        await storedGone(DE);
    });

    async function storedGone(path: string): Promise<void> {
        const files = [{ path, sizeBytes: 10, version: "v1", fileKey: null }];
        (await recordStoredFiles(pool, { analysisId: "A", indexRootId: "gone", folder: "out" }, files))._unsafeUnwrap();
    }

    type Other = { version?: string; sizeBytes?: number } | Extract<ItemShape, { kind: "dataset" }>;

    async function listedAt(indexRootId: string, path: string, over: Other = {}): Promise<void> {
        const item = {
            path,
            sizeBytes: 10,
            format: "csv",
            columns: null,
            version: "v1",
            modifiedAt: "2026-12-01T00:00:00.000Z",
            kind: "file" as const,
            fileKey: null,
        };
        (await upsertListedItems(pool, { kind: "index_root", indexRootId }, [{ ...item, ...over }]))._unsafeUnwrap();
    }

    const treated = async (over: Partial<FileSearchReach> = {}): Promise<string[]> => (await entries("treated", { reach: { ...reach, ...over } })).sort();

    it("gives its note, its group, and its dimension again, by words and by meaning", async () => {
        await listedAt("d1", `out/${DE}`);

        expect(await treated()).toEqual(["dimension/treated", "g", DE]);
        const meant = (await search({ reach }))._unsafeUnwrap().hits;
        expect(meant.map((hit) => hit.entry).sort()).toEqual(["dimension/treated", "g", DE]);
    });

    it("takes a folder at the top of the index root", async () => {
        await listedAt("d1", DE);

        expect(await treated({ outputs: [{ ...place, folder: "" }] })).toContain(DE);
    });

    it("looks for each output in the folder of its own analysis", async () => {
        await output(B, DE);
        await notes(B, [itemNote(DE, "treated controls")]);
        const files = [{ path: DE, sizeBytes: 10, version: "v1", fileKey: null }];
        (await recordStoredFiles(pool, { analysisId: "B", indexRootId: "gone", folder: "out" }, files))._unsafeUnwrap();
        const both = { ...reach, analysisIds: ["A", "B"], outputs: [place, { analysisId: "B", indexRootId: "d1", folder: "b-out" }] };
        await listedAt("d1", `b-out/${DE}`);

        const hits = (await search({ reach: both, vector: null, text: "treated" }))._unsafeUnwrap().hits;

        expect(hits.map((hit) => [hit.owner, hit.entry])).toEqual([[{ kind: "analysis", analysisId: "B" }, DE]]);
    });

    it("opens nothing for a stored copy in a protected index root, also when another analysis has the same copy at the same place", async () => {
        await output(B, DE);
        await notes(B, [itemNote(DE, "treated controls")]);
        const files = [{ path: DE, sizeBytes: 10, version: "v1", fileKey: null }];
        (await recordStoredFiles(pool, { analysisId: "B", indexRootId: "shut", folder: "out" }, files))._unsafeUnwrap();
        await listedAt("d1", `out/${DE}`);
        const both: FileSearchReach = {
            ownAnalysisId: null,
            analysisIds: ["A", "B"],
            indexRootIds: ["d1", "d2", "shut"],
            outputs: [place, { ...place, analysisId: "B" }],
            namesOnly: { analysisIds: [], indexRootIds: ["shut"] },
        };

        const hits = (await search({ reach: both, vector: null, text: "treated", types: ["output"] }))._unsafeUnwrap().hits;

        expect(hits.map((hit) => [hit.owner, hit.entry])).toEqual([[{ kind: "analysis", analysisId: "A" }, DE]]);
    });

    it("keeps the group and the dimension protected while one of their files is", async () => {
        await listedAt("d1", `out/${DE}`);
        await output(A, OTHER);
        (
            await setItemGroups(
                pool,
                A,
                [DE, OTHER].map((path) => ({ path, key: "g" })),
                { kind: "step", ...STEP },
            )
        )._unsafeUnwrap();
        await storedGone(OTHER);

        expect(await treated()).toEqual([DE]);
    });

    it.each([
        ["another version", "d1", `out/${DE}`, { version: "v2" }],
        ["another size", "d1", `out/${DE}`, { sizeBytes: 11 }],
        ["another shape", "d1", `out/${DE}`, { kind: "dataset", dataset: "zarr", members: 1 } as const],
        ["another folder", "d1", `else/${DE}`, {}],
        ["an open index root that is not the output place", "d2", `out/${DE}`, {}],
    ])("stays protected when the file is listed with %s", async (_what, indexRootId, path, over) => {
        await listedAt(indexRootId, path, over);

        expect(await treated()).toEqual([]);
        expect((await search({ reach }))._unsafeUnwrap().hits.map((hit) => hit.entry)).not.toContain(DE);
    });

    it.each<[string, Partial<FileSearchReach>]>([
        ["the output place is a protected index root", { namesOnly: { analysisIds: [], indexRootIds: ["d1"] } }],
        ["the view has no output place", { outputs: [] }],
        [
            "the reach still names its stored index root as protected",
            { indexRootIds: ["d1", "d2", "gone"], namesOnly: { analysisIds: [], indexRootIds: ["gone"] } },
        ],
        ["the outputs of the analysis are protected", { namesOnly: { analysisIds: ["A"], indexRootIds: [] } }],
    ])("stays protected when %s", async (_what, over) => {
        await listedAt("d1", `out/${DE}`);

        expect(await treated(over)).toEqual([]);
    });
});

describe("a protected file matches by its name and its path only", () => {
    const CLINIC = { kind: "index_root", indexRootId: "d2" } as const;
    const open: FileSearchReach = { ownAnalysisId: null, analysisIds: ["A", "B"], indexRootIds: ["d1", "d2"], outputs: [], namesOnly: ALL_OPEN };
    /** The index root `d2` is protected. */
    const clinic: FileSearchReach = { ...open, namesOnly: { analysisIds: [], indexRootIds: ["d2"] } };
    /** The analysis `A` writes on a protected index root. */
    const hiddenA: FileSearchReach = { ...open, namesOnly: { analysisIds: ["A"], indexRootIds: [] } };

    beforeEach(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d2', 'pending')");
    });

    async function stored(analysisId: string, indexRootId: string, paths: readonly string[]): Promise<void> {
        const files = paths.map((path) => ({ path, sizeBytes: 10, version: "v1", fileKey: null }));
        (await recordStoredFiles(pool, { analysisId, indexRootId, folder: "out" }, files))._unsafeUnwrap();
    }

    async function grouped(owner: AnalysisOwner, paths: readonly string[], key: string): Promise<void> {
        const groups = paths.map((path) => ({ path, key }));
        (await setItemGroups(pool, owner, groups, { kind: "step", ...STEP }))._unsafeUnwrap();
    }

    function titled(path: string, title: string, description: string, embedding: number[] = NEAR): NoteWrite {
        return { note: { target: "item", path, note: { title, description, kind: "result-table" } }, embedding, textDigest: null };
    }

    function dimension(key: string, name: string): NoteWrite {
        return { note: { target: "dimension", key, name, seenIn: [] }, embedding: NEAR, textDigest: null };
    }

    const found = async (reach: FileSearchReach, text: string): Promise<[string, string][]> =>
        (await search({ reach, vector: null, text }))._unsafeUnwrap().hits.map((hit) => [hit.entry, placesOf(hit)]);

    const shown = (hit: FileHit): unknown[] => [hit.entry, hit.title, hit.words, hit.descriptionOf, hit.kind];
    const bare = (entry: string): unknown[] => [entry, null, "", "none", null];

    it("gives no hit for a word of its title, its note, or its columns, and gives its path with no word of a note", async () => {
        await listed(CLINIC, ["raw/a.csv"], ["padj"]);
        await notes(CLINIC, [titled("raw/a.csv", "Volcano", "treated cells")]);

        for (const word of ["volcano", "treated", "padj"]) expect(await found(clinic, word)).toEqual([]);
        const [hit, ...more] = (await search({ reach: clinic, text: "raw" }))._unsafeUnwrap().hits;

        expect(more).toEqual([]);
        expect(hit).toMatchObject({ title: null, words: "", descriptionOf: "none", kind: null, score: null });
        expect(hit?.why).toEqual([{ word: "raw", place: "path", text: "raw/a.csv", start: 0, length: 3 }]);
        expect(await found(open, "treated")).toEqual([["raw/a.csv", "note"]]);
    });

    it("gives a near note of a protected index root no place of an open note", async () => {
        await listed(CLINIC, ["secret.csv"]);
        await listed(DRIVE, ["shared.csv"]);
        await notes(CLINIC, [itemNote("secret.csv", "a table", NEAR)]);
        await notes(DRIVE, [itemNote("shared.csv", "a table", [1, 1, 0])]);

        expect((await search({ reach: clinic, limit: 1 }))._unsafeUnwrap().hits.map((hit) => hit.entry)).toEqual(["shared.csv"]);
        expect((await search({ reach: open, limit: 1 }))._unsafeUnwrap().hits.map((hit) => hit.entry)).toEqual(["secret.csv"]);
    });

    it("gives no group and no dimension of a protected index root", async () => {
        await notes(CLINIC, [groupNote("raw-tables", { name: "cohort" }), dimension("dimension/cohort", "cohort")]);

        expect(await found(clinic, "cohort")).toEqual([]);
        expect((await search({ reach: clinic }))._unsafeUnwrap().hits).toEqual([]);
        expect((await found(open, "cohort")).map(([entry]) => entry).sort()).toEqual(["dimension/cohort", "raw-tables"]);
    });

    it("reads no note of an analysis of `namesOnly`: of an output, of a group, of a summary, and of a dimension", async () => {
        const summary = "runs/r1/de/output/summary.md";
        await output(A, DE, ["padj"]);
        (
            await upsertStepItems(pool, A, [
                {
                    path: summary,
                    sizeBytes: 10,
                    format: "md",
                    columns: null,
                    kind: "file",
                    origin: { by: "step", ...STEP, role: "summary", hash: "h", artifactType: "output", template: null, linkTarget: null },
                },
            ])
        )._unsafeUnwrap();
        await notes(A, [
            itemNote(DE, "hepatocyte table"),
            { note: { target: "text", path: summary, words: "hepatocyte summary" }, embedding: NEAR, textDigest: null },
            { ...groupNote("g", { note: { description: "hepatocyte plots", kind: "figure" } }), step: STEP },
            dimension("dimension/hepatocyte", "hepatocyte"),
        ]);
        await grouped(A, [DE], "g");

        expect(await found(hiddenA, "hepatocyte")).toEqual([]);
        expect(await found(hiddenA, "padj")).toEqual([]);
        expect((await search({ reach: hiddenA }))._unsafeUnwrap().hits).toEqual([]);
        expect((await search({ reach: hiddenA, text: "de" }))._unsafeUnwrap().hits.map(shown)).toEqual([bare(DE), bare(summary)]);
        expect((await found(open, "hepatocyte")).map(([entry]) => entry).sort()).toEqual(["dimension/hepatocyte", "g", DE, summary]);
    });

    it.each([
        ["a protected index root", "d2"],
        ["an index root that the reach does not have", "gone"],
    ])("protects an output whose stored copy is in %s", async (_what, indexRootId) => {
        await output(A, DE, ["padj"]);
        await notes(A, [titled(DE, "Volcano", "treated cells")]);
        await stored("A", indexRootId, [DE]);

        for (const word of ["volcano", "treated", "padj"]) expect(await found(clinic, word)).toEqual([]);
        expect((await search({ reach: clinic }))._unsafeUnwrap().hits).toEqual([]);
        expect((await search({ reach: clinic, text: "de.csv" }))._unsafeUnwrap().hits.map(shown)).toEqual([bare(DE)]);
    });

    it("keeps the note of an output whose stored copy is in an open index root, and of one with no stored copy", async () => {
        const [copied, local] = ["runs/r1/de/output/copied.csv", "runs/r1/de/output/local.csv"];
        const old = "runs/r1/de/output/old.csv";
        for (const path of [copied, local, old]) await output(A, path);
        await notes(
            A,
            [copied, local, old].map((path) => itemNote(path, "treated cells")),
        );
        await stored("A", "d1", [copied]);
        await stored("A", "d2", [old]);

        const hits = (await search({ reach: clinic, vector: null, text: "treated" }))._unsafeUnwrap().hits;

        expect(hits.map((hit) => [hit.entry, hit.words])).toEqual([
            [copied, "treated cells"],
            [local, "treated cells"],
        ]);
    });

    it("protects a group and a dimension of an analysis with one protected file", async () => {
        const plots = ["1", "2", "3"].map((n) => `runs/r1/de/figures/p${n}.png`);
        for (const path of plots) await output(A, path);
        await output(B, "b.csv");
        await notes(A, [{ ...groupNote("g"), step: STEP }, dimension("dimension/a", "volcano batch")]);
        await notes(B, [dimension("dimension/b", "volcano site")]);
        await grouped(A, plots, "g");

        expect((await found(clinic, "volcano")).map(([entry]) => entry).sort()).toEqual(["dimension/a", "dimension/b", "g"]);
        await stored("A", "d2", plots.slice(0, 1));

        expect(await found(clinic, "volcano")).toEqual([["dimension/b", "name"]]);
        expect((await search({ reach: clinic }))._unsafeUnwrap().hits.map((hit) => hit.entry)).toEqual(["dimension/b"]);
        // An open file of the group gets no words of the group, which speak for the protected file too.
        expect((await search({ reach: clinic, vector: null, text: "png" }))._unsafeUnwrap().hits.map(shown)).toEqual(plots.map(bare));
    });

    it("gives the pages and the order that the names and the paths give alone", async () => {
        await listed(CLINIC, ["b_liver.csv", "d/x.csv"], ["liver"]);
        await listed(DRIVE, ["c_liver.csv", "e/y.csv"]);
        await output(A, "a/z.csv", ["liver"]);
        await output(A, "liver/w.csv");
        await notes(CLINIC, [itemNote("d/x.csv", "liver"), groupNote("g", { name: "liver" })]);
        await notes(DRIVE, [itemNote("e/y.csv", "liver")]);
        await notes(A, [itemNote("a/z.csv", "liver"), dimension("dimension/liver", "liver")]);
        await stored("A", "d2", ["a/z.csv"]);

        for (const limit of [1, 2, 3, 10]) {
            const entries: string[] = [];
            let after: FileSearchPosition | undefined;
            do {
                const page = (await searchFiles(pool, { reach: clinic, vector: null, ...searchedText("liver"), limit, after }))._unsafeUnwrap();
                expect(page.items).toBe(6);
                entries.push(...page.hits.map((hit) => hit.entry));
                after = page.last ?? undefined;
            } while (after !== undefined);

            expect(entries).toEqual(["b_liver.csv", "c_liver.csv", "liver/w.csv", "e/y.csv"]);
        }
    });

    it("puts the own analysis first by the names alone, on each page, and gives no protected note by meaning", async () => {
        await listed(CLINIC, ["m_liver.csv", "n.csv"], ["liver"]);
        await output(A, "a_liver.csv", ["liver"]);
        await output(A, "x.csv", ["liver"]);
        await output(B, "o_liver.csv");
        await output(B, "z_liver.csv");
        await notes(CLINIC, [titled("m_liver.csv", "Liver", "liver"), titled("n.csv", "Liver", "liver")]);
        await notes(A, [titled("a_liver.csv", "Liver", "liver"), titled("x.csv", "Liver", "liver")]);
        await notes(B, [itemNote("o_liver.csv", "an open note", [1, 1, 0])]);
        await stored("A", "d2", ["a_liver.csv", "x.csv"]);
        const reach: FileSearchReach = { ...clinic, ownAnalysisId: "B" };
        const isBare = ["m_liver.csv", "a_liver.csv"].map(bare);
        const protectedOnes = (found: readonly FileHit[]): FileHit[] => found.filter((hit) => ["m_liver.csv", "a_liver.csv"].includes(hit.entry));

        for (const limit of [1, 2, 10]) {
            const seen: FileHit[] = [];
            let after: FileSearchPosition | undefined;
            do {
                const page = (await searchFiles(pool, { reach, vector: null, ...searchedText("liver"), limit, after }))._unsafeUnwrap();
                expect(page.items).toBe(6);
                seen.push(...page.hits);
                after = page.last ?? undefined;
            } while (after !== undefined);

            expect(seen.map((hit) => [hit.entry, placesOf(hit)])).toEqual(
                ["m_liver.csv", "o_liver.csv", "z_liver.csv", "a_liver.csv"].map((entry) => [entry, "name"]),
            );
            expect(protectedOnes(seen).map(shown)).toEqual(isBare);
        }

        // Only `o_liver.csv` has a distance, thus it is first. The near distance of a protected note would put `m_liver.csv` first.
        const found = (await search({ reach, text: "liver" }))._unsafeUnwrap();
        expect(found.items).toBe(6);
        expect(found.hits.map((hit) => [hit.entry, placesOf(hit), hit.score === null])).toEqual([
            ["o_liver.csv", "name", false],
            ["m_liver.csv", "name", true],
            ["z_liver.csv", "name", true],
            ["a_liver.csv", "name", true],
        ]);
        expect(protectedOnes(found.hits).map(shown)).toEqual(isBare);
    });

    it("gives no title, no note, and no column of a protected file in a row of the statement", async () => {
        await listed(CLINIC, ["raw/a.csv"], ["secretcolumn"]);
        await output(A, DE, ["secretcolumn"]);
        await output(A, "runs/r1/de/output/open.csv");
        await notes(CLINIC, [titled("raw/a.csv", "secrettitle", "secretwords"), groupNote("g", { note: { description: "secretgroup", kind: "figure" } })]);
        await notes(A, [titled(DE, "secrettitle", "secretwords"), { ...groupNote("g", { note: { description: "secretgroup", kind: "figure" } }), step: STEP }]);
        await grouped(A, [DE, "runs/r1/de/output/open.csv"], "g");
        await stored("A", "d2", [DE]);
        const statement = fileSearchStatement({ reach: clinic, vector: NEAR, minSimilarity: EVERY_NOTE, ...searchedText("csv"), limit: 10 });

        const { rows } = await pool.query<{ key: string }>(statement.text, statement.values);

        expect(rows.map((row) => row.key).sort()).toEqual(["raw/a.csv", DE, "runs/r1/de/output/open.csv"].sort());
        expect(JSON.stringify(rows)).not.toContain("secret");
    });
});
