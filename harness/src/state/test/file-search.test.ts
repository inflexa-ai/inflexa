/**
 * The search over the items and the notes: one test for each scenario of the search in `project-file-index`, at the
 * level of the statement.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import type { WorkflowPurger } from "../../execution/workflow-purger.js";
import { replaceProfileNotes, setListedGroups, setOutputGroups, upsertStepNotes, type NoteWrite, type ProfileNote, type StepNote } from "../file-notes.js";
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
import type { AnalysisOwner } from "../file-rows.js";
import { upsertListedFiles, type ListedFile } from "../listed-files.js";
import { recordStoredFiles, setAnalysisProject, upsertSessionOutput, upsertStepOutputs } from "../outputs.js";
import { createAnalysisPurge } from "../purge-analysis.js";
import { REASON_TEXT_CHARS, splitText } from "../search-words.js";

let pool: Pool;
let drop: () => Promise<void>;

const A: AnalysisOwner = { kind: "analysis", analysisId: "A", projectId: "P" };
const B: AnalysisOwner = { kind: "analysis", analysisId: "B", projectId: "P" };
const D: AnalysisOwner = { kind: "analysis", analysisId: "D", projectId: "Q" };
const DRIVE = "d1";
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

async function output(owner: AnalysisOwner, path: string, columns: string[] | null = null, role: "output" | "summary" = "output"): Promise<void> {
    const origin = { by: "step", ...STEP, role, hash: "h", artifactType: "output", template: null, linkTarget: null } as const;
    (await upsertStepOutputs(pool, owner, [{ path, sizeBytes: 10, format: "csv", columns, kind: "file", origin }]))._unsafeUnwrap();
}

/** The key that a look gives a file which no test moves. */
const keyIn = (indexRootId: string, path: string): string => `${indexRootId}:${path}`;

type ListedOver = { readonly columns?: string[] | null; readonly fileKey?: string | null };

/** A look at an index root that gave these files. */
async function listed(indexRootId: string, paths: readonly string[], { columns = null, fileKey }: ListedOver = {}): Promise<void> {
    const files: ListedFile[] = paths.map((path) => ({
        path,
        sizeBytes: 10,
        format: "csv",
        columns,
        version: "v1",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey: fileKey === undefined ? keyIn(indexRootId, path) : fileKey,
        kind: "file",
    }));
    (await upsertListedFiles(pool, indexRootId, files))._unsafeUnwrap();
}

/** The next look at an index root no longer gives the file. */
async function gone(indexRootId: string, path: string): Promise<void> {
    await pool.query("DELETE FROM cortex_listed_files WHERE index_root_id = $1 AND path = $2", [indexRootId, path]);
}

async function notes(owner: AnalysisOwner, writes: readonly NoteWrite<StepNote>[]): Promise<void> {
    (await upsertStepNotes(pool, owner, writes))._unsafeUnwrap();
}

/** The words of the profile of a drive, and the generation of the write. */
async function driveNotes(indexRootId: string, writes: readonly NoteWrite<ProfileNote>[]): Promise<string> {
    return (await replaceProfileNotes(pool, indexRootId, [writes], { keepsOlder: true }))._unsafeUnwrap().generation;
}

function itemNote(path: string, description: string, embedding: number[] | null = NEAR): NoteWrite<StepNote> {
    return { note: { target: "item", path, note: { description, kind: "result-table" } }, embedding, textDigest: null };
}

function fileNote(fileKey: string, description: string, embedding: number[] | null = NEAR, title?: string): NoteWrite<ProfileNote> {
    return { note: { target: "item", fileKey, note: { title, description, kind: "result-table" } }, embedding, textDigest: null };
}

type Group = Extract<ProfileNote, { target: "group" }>;

function groupNote(key: string, over: Partial<Group> = {}, embedding: number[] | null = NEAR): NoteWrite<Group> {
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

function stepGroup(key: string, over: Partial<Group> = {}): NoteWrite<StepNote> {
    const { note, ...write } = groupNote(key, over);
    return { ...write, note: { ...note, step: STEP } };
}

function dimensionNote(key: string, name: string): NoteWrite<ProfileNote> {
    return { note: { target: "dimension", key, name, seenIn: [] }, embedding: NEAR, textDigest: null };
}

/** No accessor writes a dimension of an analysis: a row of an earlier release holds one. */
async function analysisDimension(analysisId: string, key: string, name: string): Promise<void> {
    await pool.query(
        "INSERT INTO cortex_group_notes (owner_id, owner_kind, target, key, name, seen_in, embedding) VALUES ($1, 'analysis', 'dimension', $2, $3, '[]', '[1,0,0]')",
        [analysisId, key, name],
    );
}

async function grouped(analysisId: string, paths: readonly string[], key: string): Promise<void> {
    const groups = paths.map((path) => ({ path, key }));
    (await setOutputGroups(pool, analysisId, STEP, groups))._unsafeUnwrap();
}

/** The key of the stored copy of an output. */
const outputKey = (analysisId: string, path: string): string => `${analysisId}/${path}`;

/** The host stored the outputs below `folder` of an index root. An index root with no profile row lists nothing. */
async function stored(analysisId: string, indexRootId: string, paths: readonly string[], folder = "out"): Promise<void> {
    const files = paths.map((path) => ({ path, sizeBytes: 10, version: "v1", fileKey: outputKey(analysisId, path) }));
    (await recordStoredFiles(pool, { analysisId, indexRootId, folder }, files))._unsafeUnwrap();
}

const placeOf = (analysisId: string, indexRootId: string, folder = "out") => ({ analysisId, indexRootId, folder });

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
        await notes(A, [stepGroup("runs/r1/de/figures")]);
        await grouped("A", plots, "runs/r1/de/figures");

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
        await notes(A, [stepGroup("runs/r1/de/figures")]);
        await grouped("A", ["runs/r1/de/figures/TP53.png"], "runs/r1/de/figures");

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
        const [titled, older, ofGroup] = [`${key}/titled.png`, `${key}/older.png`, `${key}/grouped.png`];
        for (const path of [titled, older, ofGroup]) await output(A, path);
        await notes(A, [
            {
                note: { target: "item", path: titled, note: { title: "Volcano of TP53", description: "a plot", kind: "figure" } },
                embedding: NEAR,
                textDigest: null,
            },
            itemNote(older, "a plot"),
            stepGroup(key),
        ]);
        await grouped("A", [titled, older, ofGroup], key);

        const found = (await search({ vector: null, text: "png" }))._unsafeUnwrap().hits;

        expect(Object.fromEntries(found.map((hit) => [hit.entry, [hit.title, hit.descriptionOf]]))).toEqual({
            [titled]: ["Volcano of TP53", "item"],
            [older]: [null, "item"],
            [ofGroup]: [null, "group"],
            [key]: [null, "group"],
        });
        expect((await search({ vector: null, text: "TP53" }))._unsafeUnwrap().hits).toEqual([]);
    });

    it("gives column matches beside the group and keeps same-key groups of different analyses", async () => {
        const key = "runs/r1/de/figures";
        const path = `${key}/TP53.png`;
        await output(A, path, ["padj"]);
        await notes(A, [stepGroup(key)]);
        await notes(B, [stepGroup(key)]);
        await grouped("A", [path], key);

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
        const generation = await driveNotes(DRIVE, [
            groupNote("raw-tables", { files: 3, pattern: "raw/{sample}.csv", header: { path: "raw/s1.csv", columns: ["padj"] } }),
        ]);
        (
            await setListedGroups(
                pool,
                DRIVE,
                tables.map((path) => ({ path, key: "raw-tables" })),
                generation,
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
        await listed("other", ["other.csv"]);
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
        await listed(DRIVE, [".sandbox/padj.csv"], { columns: ["padj"] });
        await notes(
            A,
            hidden.map((path) => itemNote(path, "a record", NEAR)),
        );
        await driveNotes(DRIVE, [fileNote(keyIn(DRIVE, ".sandbox/padj.csv"), "a record")]);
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
            await upsertSessionOutput(pool, A, {
                path: "notes/s.csv",
                sizeBytes: 1,
                format: "csv",
                columns: null,
                origin: { by: "thread", threadId: "t1", hash: "h" },
            })
        )._unsafeUnwrap();
        await listed(DRIVE, ["data/inputs/in.csv", "drive.csv"]);
        await notes(A, [itemNote("out.csv", "o"), stepGroup("step-g")]);
        await driveNotes(DRIVE, [groupNote("profile-g"), dimensionNote("dimension/visit", "visit")]);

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
        const cells = { path: "cells", sizeBytes: 100, format: null, columns: null, version: "d1", modifiedAt: "2026-12-01T00:00:00.000Z", fileKey: "k-cells" };
        (await upsertListedFiles(pool, DRIVE, [{ ...cells, kind: "dataset", dataset: "zarr", members: 501 }]))._unsafeUnwrap();
        await driveNotes(DRIVE, [
            {
                note: { target: "item", fileKey: "k-cells", note: { description: "x".repeat(395), kind: "single-cell", watchOut: "batch" } },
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

    function ownerOf(owner: FileHit["owner"]): string {
        return owner.kind === "analysis" ? `analysis ${owner.analysisId}` : `index root ${owner.indexRootId}`;
    }

    // The index root `A` has the id of the analysis `A`, thus only the kind of the owner orders their files.
    const tied: FileSearchReach = { ownAnalysisId: null, analysisIds: ["A", "B"], indexRootIds: ["A"], outputs: [], namesOnly: ALL_OPEN };
    const rootA = "A";
    const header = { header: { path: "runs/r1/de/t.csv", columns: ["padj"] } };

    beforeEach(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('A', 'pending')");
        await output(A, "runs/r1/de/t.csv", ["padj"]);
        await output(B, "runs/r1/de/t.csv", ["padj"]);
        await listed(rootA, ["runs/r1/de/t.csv"], { columns: ["padj"] });
        await notes(A, [stepGroup("runs/r1/de/t.csv", header)]);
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

describe("one file gives one hit, at its place now", () => {
    const COPY = `out/A/${DE}`;
    const KEY = outputKey("A", DE);
    const place = placeOf("A", "d1", "out/A");
    const NOTE = "the note of the step";
    /** A view of the project `Q`, which mounts the drive and does not hold `A`. */
    const ofQ: FileSearchReach = { ownAnalysisId: null, analysisIds: ["D"], indexRootIds: ["d1", "d2"], outputs: [], namesOnly: ALL_OPEN };
    const ofP: FileSearchReach = { ...reachOfA([place]), indexRootIds: ["d1", "d2"] };

    beforeEach(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d2', 'pending')");
        await output(A, DE, ["gene", "padj"]);
        await notes(A, [itemNote(DE, NOTE)]);
        await stored("A", "d1", [DE], "out/A");
    });

    const found = async (reach: FileSearchReach, text = "padj", limit = 10): Promise<unknown[][]> =>
        (await search({ reach, vector: null, text, limit }))._unsafeUnwrap().hits.map((hit) => [hit.entry, hit.words, hit.origin.runId, hit.origin.stepId]);

    it.each([null, "A", "B"])("gives one drive, two projects, one output, with the own analysis %s", async (ownAnalysisId) => {
        expect(await found({ ...ofP, ownAnalysisId }, "padj", 1)).toEqual([[DE, NOTE, "r1", "de"]]);
        expect((await search({ reach: ofP, vector: null, text: "padj", limit: 1 }))._unsafeUnwrap().last).toBeNull();
        expect(await found(ofQ, "padj", 1)).toEqual([[COPY, "", null, null]]);
    });

    it("gives an output that moved at its new place, with the words, the run, and the step", async () => {
        await listed("d2", ["shared/de.csv"], { fileKey: KEY });
        await gone("d1", COPY);

        expect(await found(ofP)).toEqual([["shared/de.csv", NOTE, "r1", "de"]]);
        expect(await found(ofQ)).toEqual([["shared/de.csv", "", null, null]]);
        const [hit] = (await search({ reach: ofP }))._unsafeUnwrap().hits;
        expect(hit).toMatchObject({ owner: { kind: "index_root", indexRootId: "d2" }, type: "project-file", score: 1, version: "v1" });
    });

    it("gives an output whose key no index root of the view lists by its name and its path only", async () => {
        await gone("d1", COPY);

        expect(await found(ofP)).toEqual([]);
        expect(await found(ofP, "step")).toEqual([]);
        expect(await found(ofP, "de.csv")).toEqual([[DE, "", null, null]]);
    });

    it("takes another file at the own place as another hit", async () => {
        await listed("d1", [COPY], { fileKey: "another", columns: ["padj"] });

        expect(await found(ofP)).toEqual([[COPY, "", null, null]]);
        expect((await found(ofP, "de.csv")).map(([entry]) => entry)).toEqual([COPY, DE]);
    });

    it("drops the listed row at the place of an output with no key, also when only its note matched", async () => {
        await output(A, "runs/r1/de/output/local.csv");
        await listed("d1", ["out/A/runs/r1/de/output/local.csv", "other.csv"]);
        await driveNotes("d1", [
            fileNote(keyIn("d1", "other.csv"), "a different file", FAR),
            fileNote(keyIn("d1", "out/A/runs/r1/de/output/local.csv"), "a note of the drive profile", [0.9, 0.1, 0]),
        ]);

        expect(await hits({ reach: reachOfA([place]), text: "local.csv", limit: 3 })).toEqual([
            ["A", "output", "runs/r1/de/output/local.csv", "name+name"],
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
        const dataset = { path: `out/A/${store}`, sizeBytes: 20, format: "zarr", columns: null, version: "v1", modifiedAt: "2026-12-01T00:00:00Z" };
        (await upsertListedFiles(pool, "d1", [{ ...dataset, fileKey: null, kind: "dataset", dataset: "zarr", members: 2 }]))._unsafeUnwrap();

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

    it("changes nothing for a place in an index root outside the reach", async () => {
        const outside = placeOf("A", "other", "out/A");
        const query = { vector: NEAR, minSimilarity: EVERY_NOTE, ...searchedText("padj"), limit: 10 };

        expect(await hits({ reach: reachOfA([outside]), text: "padj" })).toEqual([["d1", "project-file", COPY, "column"]]);
        expect(fileSearchStatement({ ...query, reach: reachOfA([outside]) })).toEqual(fileSearchStatement({ ...query, reach: reachOfA() }));
    });

    it("takes an output place at the root of a drive", async () => {
        await output(A, "runs/r2/x.csv");
        await stored("A", "d1", ["runs/r2/x.csv"], "");

        expect(await hits({ reach: reachOfA([placeOf("A", "d1", "")]), text: "x.csv", vector: null })).toEqual([["A", "output", "runs/r2/x.csv", "name+name"]]);
    });

    it("compares no set of rows with each file directly after a mass write, before the statistics know the project", async () => {
        const count = 400;
        for (const table of ["cortex_outputs", "cortex_listed_files", "cortex_file_notes", "cortex_group_notes"]) {
            await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        }
        await pool.query(
            `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, format, hash, run_id, step_id, step_title, role, artifact_type, group_key, file_key)
             SELECT 'A', 'bulk/' || g || '.csv', 'step', 'file', 1, 'csv', 'h', 'r1', 's1', 'S', 'output', 'output', 'g' || g, 'k' || g
             FROM generate_series(1, $1::int) g`,
            [count],
        );
        // A third of the outputs is at its own place, a third moved in the open drive, and a third is in the protected drive.
        await pool.query(
            `INSERT INTO cortex_listed_files (index_root_id, path, file_key, version, size_bytes, shape, modified_at)
             SELECT CASE g % 3 WHEN 0 THEN 'd2' ELSE 'd1' END, CASE g % 3 WHEN 1 THEN 'out/A/bulk/' ELSE 'moved/' END || g || '.csv', 'k' || g, 'v1', 1, 'file', now()
             FROM generate_series(1, $1::int) g`,
            [count],
        );
        await pool.query(
            `INSERT INTO cortex_file_notes (file_key, analysis_id, target, words, kind, embedding)
             SELECT 'k' || g, 'A', 'item', 'a table', 'result-table', '[1,0,0]' FROM generate_series(1, $1::int) g`,
            [count],
        );
        await pool.query(
            `INSERT INTO cortex_group_notes (owner_id, owner_kind, target, key, name, pattern, files, words, kind, embedding)
             SELECT 'A', 'analysis', 'group', 'g' || g, 'tables', 'bulk/{n}.csv', 1, 'a group', 'result-table', '[1,0,0]' FROM generate_series(1, $1::int) g`,
            [count],
        );
        await analysisDimension("A", "dimension/csv", "csv");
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

            for (const part of ["shut", "unlisted", "shielded"]) expect(loopsOf(part)).toBeGreaterThan(0);
            expect(thrownAway).toBeLessThan(10 * count);
        }
    });
});

describe("the folders of the output places", () => {
    const FILE = "x.csv";
    const at = (analysisId: string, folder: string) => ({ analysisId, indexRootId: "d1", folder });

    /** The files of the drive that stay hits: each one that no output place covers. */
    async function driveFiles(outputs: FileSearchReach["outputs"], paths: readonly string[]): Promise<{ words: string[]; meaning: string[] }> {
        await listed(DRIVE, paths);
        await driveNotes(
            DRIVE,
            paths.map((path) => fileNote(keyIn(DRIVE, path), "a copy on the drive")),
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
        await driveNotes(DRIVE, [groupNote("group/cohort.csv", { name: "cohort" }), dimensionNote("dimension/visit", "visit")]);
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
            `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, format, hash, run_id, step_id, step_title, role, artifact_type)
             SELECT 'D', 'bulk/' || g || '.csv', 'step', 'file', 1, 'csv', 'h', 'r1', 's1', 'S', 'output', 'output' FROM generate_series(1, 2000) g`,
        );
        await pool.query("ANALYZE cortex_outputs, cortex_listed_files, cortex_file_notes");
        type PlanNode = { Alias?: string; "Actual Rows": number; "Rows Removed by Filter"?: number; "Actual Loops": number; Plans?: PlanNode[] };
        const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];
        const statement = fileSearchStatement({ reach: reachOfA([at("A", "out"), at("B", "out-b")]), vector: null, ...searchedText("csv"), limit: 10 });

        const { rows } = await pool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.values);
        const scans = rows.flatMap((row) => nodesOf(row["QUERY PLAN"][0].Plan)).filter((node) => node.Alias === "o");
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
        const generation = await driveNotes(DRIVE, [groupNote("arrays", { note: { description: "microarray intensities", kind: "measurements" } })]);
        (
            await setListedGroups(
                pool,
                DRIVE,
                paths.map((path) => ({ path, key: "arrays" })),
                generation,
            )
        )._unsafeUnwrap();

        expect(await entries("microarray")).toEqual(["arrays"]);
    });

    it("orders the hits by the whole text in the name, then by the weakest place of the words", async () => {
        await listed(DRIVE, ["raw_counts.csv", "counts_raw.csv", "raw/counts.csv", "noted.csv"]);
        await listed(DRIVE, ["table.csv"], { columns: ["raw_counts"] });
        await driveNotes(DRIVE, [fileNote(keyIn(DRIVE, "noted.csv"), "raw counts")]);

        expect(await entries("raw_counts")).toEqual(["raw_counts.csv", "counts_raw.csv", "raw/counts.csv", "table.csv", "noted.csv"]);
    });

    it("gives a hit the group of its weakest word", async () => {
        await listed(DRIVE, ["liver.csv"]);
        await listed(DRIVE, ["x.csv"], { columns: ["liver", "counts"] });
        await driveNotes(DRIVE, [fileNote(keyIn(DRIVE, "liver.csv"), "counts")]);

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
        await driveNotes(DRIVE, [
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
        await pool.query("UPDATE cortex_outputs SET created_at = '2026-11-01T00:00:00Z' WHERE path = 'out.csv'");
        await driveNotes(DRIVE, [groupNote("g"), dimensionNote("dimension/visit", "visit")]);

        const found = (await search({ text: "csv" }))._unsafeUnwrap().hits;

        expect(Object.fromEntries(found.map((hit) => [hit.entry, hit.fileTime]))).toEqual({
            "drive.csv": "2026-12-01T00:00:00.000Z",
            "out.csv": "2026-11-01T00:00:00.000Z",
            g: null,
            "dimension/visit": null,
        });
    });
});

describe("the rights on the words of a file come from the drives that list it now", () => {
    const OTHER = "runs/r1/de/output/other.csv";
    const KEY = "k-treated";
    /** The index root `d1` is open, and `d2` is protected. */
    const reach: FileSearchReach = {
        ownAnalysisId: null,
        analysisIds: ["A"],
        indexRootIds: ["d1", "d2"],
        outputs: [],
        namesOnly: { analysisIds: [], indexRootIds: ["d2"] },
    };
    const atD1: FileSearchReach = { ...reach, outputs: [placeOf("A", "d1")] };
    const atD2: FileSearchReach = { ...reach, outputs: [placeOf("A", "d2")] };

    beforeEach(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d2', 'pending')");
    });

    const found = async (view: FileSearchReach, text: string): Promise<unknown[][]> =>
        (await search({ reach: view, vector: null, text }))._unsafeUnwrap().hits.map((hit) => [hit.owner, hit.entry, hit.title, hit.words]);
    const root = (indexRootId: string) => ({ kind: "index_root", indexRootId });
    const analysis = (analysisId: string) => ({ kind: "analysis", analysisId });

    async function treatedFile(indexRootId: string): Promise<void> {
        await listed(indexRootId, ["a.csv"], { fileKey: KEY, columns: ["padj"] });
        await driveNotes(indexRootId, [fileNote(KEY, "treated", NEAR, "Dose")]);
    }

    it("gives no words of a file that moved from an open drive to a protected drive", async () => {
        await treatedFile("d1");
        await listed("d2", ["b.csv"], { fileKey: KEY });
        await gone("d1", "a.csv");

        for (const word of ["treated", "dose", "padj"]) expect(await found(reach, word)).toEqual([]);
        expect(await found(reach, "b.csv")).toEqual([[root("d2"), "b.csv", null, ""]]);
        expect((await search({ reach }))._unsafeUnwrap().hits).toEqual([]);
    });

    it("gives the words of a file that moved from a protected drive to an open drive", async () => {
        await treatedFile("d2");
        await listed("d1", ["b.csv"], { fileKey: KEY });
        await gone("d2", "a.csv");

        expect(await found(reach, "treated")).toEqual([[root("d1"), "b.csv", "Dose", "treated"]]);
    });

    it("lets the protected drive win over the open drive", async () => {
        await treatedFile("d1");
        await listed("d2", ["b.csv"], { fileKey: KEY });

        expect(await found(reach, "treated")).toEqual([]);
        expect(await found(reach, "csv")).toEqual([
            [root("d1"), "a.csv", null, ""],
            [root("d2"), "b.csv", null, ""],
        ]);
    });

    it("gives only the words of the profile to another project with the same drive", async () => {
        await output(A, DE);
        await notes(A, [itemNote(DE, "treated cells")]);
        await stored("A", "d1", [DE]);
        await listed("d1", ["meta.csv"]);
        await driveNotes("d1", [fileNote(keyIn("d1", "meta.csv"), "treated samples")]);

        expect(await found({ ...reach, analysisIds: ["D"] }, "treated")).toEqual([[root("d1"), "meta.csv", null, "treated samples"]]);
    });

    it("gives no words of a deleted analysis, and keeps the file of the drive", async () => {
        const purged: AnalysisOwner = { kind: "analysis", analysisId: "purged", projectId: "P" };
        await output(purged, DE);
        await notes(purged, [itemNote(DE, "treated cells")]);
        await stored("purged", "d1", [DE]);

        const workflows: WorkflowPurger = {
            findByIdPrefix: () => okAsync([]),
            cancel: () => okAsync(undefined),
            deleteWorkflows: () => okAsync(0),
        };
        (await createAnalysisPurge({ pool, workflows }).purgeAnalysis("purged"))._unsafeUnwrap();

        const view = { ...reach, analysisIds: ["purged"] };
        expect(await found(view, "treated")).toEqual([]);
        expect(await found(view, "de.csv")).toEqual([[root("d1"), `out/${DE}`, null, ""]]);
    });

    it.each<[string, FileSearchReach, string]>([
        ["in no drive of the view", reach, "gone"],
        ["in a protected drive", atD2, "d2"],
    ])("gives a stored output %s by its path only", async (_where, view, indexRootId) => {
        await output(A, DE, ["padj"]);
        await notes(A, [itemNote(DE, "treated cells")]);
        await stored("A", indexRootId, [DE]);

        for (const word of ["treated", "padj"]) expect(await found(view, word)).toEqual([]);
        expect(await found(view, "de.csv")).toEqual([[analysis("A"), DE, null, ""]]);
    });

    it("gives an output with no key by its analysis", async () => {
        await output(A, DE);
        await notes(A, [itemNote(DE, "treated cells")]);

        expect(await found(reach, "treated")).toEqual([[analysis("A"), DE, null, "treated cells"]]);
        const shut = { ...reach, namesOnly: { analysisIds: ["A"], indexRootIds: ["d2"] } };
        expect(await found(shut, "treated")).toEqual([]);
        expect(await found(shut, "de.csv")).toEqual([[analysis("A"), DE, null, ""]]);
    });

    it("gives only the new output after the output place moved to an open drive", async () => {
        await output(A, DE);
        await output(A, OTHER);
        await notes(A, [itemNote(DE, "treated cells"), itemNote(OTHER, "treated controls")]);
        await stored("A", "d2", [DE]);
        await stored("A", "d1", [OTHER]);

        expect(await found(atD1, "treated")).toEqual([[analysis("A"), OTHER, null, "treated controls"]]);
    });

    it("gives the words again after a new mount of an open drive", async () => {
        await output(A, DE);
        await notes(A, [itemNote(DE, "treated cells")]);
        await stored("A", "gone", [DE]);

        expect(await found(atD1, "treated")).toEqual([]);
        await listed("d1", [`out/${DE}`], { fileKey: outputKey("A", DE) });

        expect(await found(atD1, "treated")).toEqual([[analysis("A"), DE, null, "treated cells"]]);
    });

    it("gives no group and no dimension with one file in a protected drive", async () => {
        await output(A, DE);
        await output(A, OTHER);
        await notes(A, [stepGroup("g", { note: { description: "treated plots", kind: "figure" } })]);
        await analysisDimension("A", "dimension/treated", "treated");
        await grouped("A", [DE, OTHER], "g");
        await stored("A", "d1", [DE, OTHER]);
        const entries = async () => (await found(atD1, "treated")).map(([, entry]) => entry).sort();

        expect(await entries()).toEqual(["dimension/treated", "g"]);
        await listed("d2", ["moved.csv"], { fileKey: outputKey("A", OTHER) });
        await gone("d1", `out/${OTHER}`);

        expect(await entries()).toEqual([]);
        expect((await search({ reach: atD1 }))._unsafeUnwrap().hits).toEqual([]);
        // An open file of the group gets no words of the group, which speak for the protected file too.
        expect(await found(atD1, "de.csv")).toEqual([[analysis("A"), DE, null, ""]]);
    });

    const entriesOf = async (view: FileSearchReach, text: string): Promise<string[]> => (await entries(text, { reach: view })).sort();

    it("gives no group and no dimension of an open drive with a file that a protected drive lists too", async () => {
        const open: FileSearchReach = { ...reach, namesOnly: ALL_OPEN };
        await listed("d1", ["g/a.csv", "g/b.csv", "other.csv"]);
        const generation = await driveNotes("d1", [
            groupNote("g", { note: { description: "treated plots", kind: "figure" } }),
            dimensionNote("dimension/treated", "treated"),
            fileNote(keyIn("d1", "other.csv"), "a table"),
        ]);
        const groups = ["g/a.csv", "g/b.csv"].map((path) => ({ path, key: "g" }));
        (await setListedGroups(pool, "d1", groups, generation))._unsafeUnwrap();

        // A protected file outside the group speaks against the dimension only.
        await listed("d2", ["other-copy.csv"], { fileKey: keyIn("d1", "other.csv") });
        expect(await entriesOf(reach, "treated")).toEqual(["g"]);
        expect((await search({ reach }))._unsafeUnwrap().hits.map((hit) => hit.entry)).toEqual(["g"]);
        expect(await found(reach, "b.csv")).toEqual([[root("d1"), "g/b.csv", null, "treated plots"]]);

        await listed("d2", ["copy.csv"], { fileKey: keyIn("d1", "g/a.csv") });

        expect(await entriesOf(reach, "treated")).toEqual([]);
        expect((await search({ reach }))._unsafeUnwrap().hits).toEqual([]);
        expect(await found(reach, "b.csv")).toEqual([[root("d1"), "g/b.csv", null, ""]]);
        expect(await entriesOf(open, "treated")).toEqual(["dimension/treated", "g"]);
    });

    /** The index root `d1` with the groups `g` and `h` of its profile. */
    async function twoGroups(): Promise<void> {
        await listed("d1", ["g/a.csv", "g/b.csv", "h/c.csv"]);
        const generation = await driveNotes("d1", [
            groupNote("g", { note: { description: "treated plots", kind: "figure" } }),
            groupNote("h", { note: { description: "treated maps", kind: "figure" } }),
        ]);
        const groups = [
            { path: "g/a.csv", key: "g" },
            { path: "g/b.csv", key: "g" },
            { path: "h/c.csv", key: "h" },
        ];
        (await setListedGroups(pool, "d1", groups, generation))._unsafeUnwrap();
    }

    const byMeaningOf = async (view: FileSearchReach): Promise<string[]> =>
        (await search({ reach: view }))
            ._unsafeUnwrap()
            .hits.map((hit) => hit.entry)
            .sort();

    it("keeps a group shut when a look sees its protected member at a new path", async () => {
        await twoGroups();
        await listed("d2", ["copy.csv"], { fileKey: keyIn("d1", "g/a.csv") });
        await listed("d1", ["moved/a.csv"], { fileKey: keyIn("d1", "g/a.csv") });
        await gone("d1", "g/a.csv");

        expect(await entriesOf(reach, "treated")).toEqual(["h"]);
        expect(await byMeaningOf(reach)).toEqual(["h"]);
        expect(await found(reach, "b.csv")).toEqual([[root("d1"), "g/b.csv", null, ""]]);
    });

    it("gives no group of an index root with a protected file of no group and no words of a profile", async () => {
        await twoGroups();
        await listed("d1", ["new.csv"]);
        await listed("d2", ["copy.csv"], { fileKey: keyIn("d1", "new.csv") });

        expect(await entriesOf(reach, "treated")).toEqual([]);
        expect(await byMeaningOf(reach)).toEqual([]);
        expect(await found(reach, "b.csv")).toEqual([[root("d1"), "g/b.csv", null, ""]]);

        await gone("d2", "copy.csv");

        expect(await entriesOf(reach, "treated")).toEqual(["g", "h"]);
        expect(await found(reach, "b.csv")).toEqual([[root("d1"), "g/b.csv", null, "treated plots"]]);
    });

    it("keeps the groups open for a protected file that the profile described alone", async () => {
        await twoGroups();
        await listed("d1", ["alone.csv"]);
        await driveNotes("d1", [fileNote(keyIn("d1", "alone.csv"), "treated cells")]);
        await listed("d2", ["copy.csv"], { fileKey: keyIn("d1", "alone.csv") });

        expect(await entriesOf(reach, "treated")).toEqual(["g", "h"]);
        expect(await byMeaningOf(reach)).toEqual(["g", "h"]);
        expect(await found(reach, "b.csv")).toEqual([[root("d1"), "g/b.csv", null, "treated plots"]]);
    });

    it("gives no run, no step, no title of a step, and no thread for a hit that is not open", async () => {
        const report = "session/report.csv";
        await output(A, DE);
        const origin = { by: "thread", threadId: "t1", hash: "h" } as const;
        (await upsertSessionOutput(pool, A, { path: report, sizeBytes: 10, format: "csv", columns: null, origin }))._unsafeUnwrap();
        await stored("A", "d2", [DE, report]);
        const originsOf = async (view: FileSearchReach): Promise<Record<string, unknown>> =>
            Object.fromEntries((await search({ reach: view, vector: null, text: "csv" }))._unsafeUnwrap().hits.map((hit) => [hit.entry, hit.origin]));
        const none = { runId: null, stepId: null, stepTitle: null, threadId: null };

        // The outputs at their places, and then the listed rows of a reach with no place.
        expect(await originsOf(atD2)).toEqual({ [DE]: none, [report]: none });
        expect(await originsOf(reach)).toEqual({ [`out/${DE}`]: none, [`out/${report}`]: none });
        expect(await originsOf({ ...atD2, namesOnly: ALL_OPEN })).toEqual({
            [DE]: { runId: "r1", stepId: "de", stepTitle: "Differential expression", threadId: null },
            [report]: { runId: null, stepId: null, stepTitle: null, threadId: "t1" },
        });
    });

    it("lets the protected drive win over the open drive by meaning, and on each page of a search by words", async () => {
        await treatedFile("d1");
        await listed("d1", ["c.csv"]);
        await driveNotes("d1", [fileNote(keyIn("d1", "c.csv"), "treated", FAR)]);
        await listed("d2", ["b.csv"], { fileKey: KEY });

        const byMeaning = (await search({ reach }))._unsafeUnwrap().hits;
        expect(byMeaning.map((hit) => [hit.entry, hit.words, hit.score])).toEqual([["c.csv", "treated", 0]]);

        const pages: [string, string][] = [];
        let after: FileSearchPosition | undefined;
        do {
            const page = (await searchFiles(pool, { reach, vector: null, ...searchedText("csv"), limit: 1, after }))._unsafeUnwrap();
            pages.push(...page.hits.map((hit): [string, string] => [hit.entry, hit.words]));
            after = page.last ?? undefined;
        } while (after !== undefined);
        expect(pages).toEqual([
            ["a.csv", ""],
            ["b.csv", ""],
            ["c.csv", "treated"],
        ]);
    });

    it("hides the title, the note, the columns, the group, and the dimension of a drive that becomes protected, and shows each again", async () => {
        const shut: FileSearchReach = { ...reach, namesOnly: { analysisIds: [], indexRootIds: ["d1", "d2"] } };
        const open: FileSearchReach = { ...reach, namesOnly: ALL_OPEN };
        await listed("d1", ["raw/a.csv", "raw/p1.csv"], { columns: ["padj"] });
        const generation = await driveNotes("d1", [
            fileNote(keyIn("d1", "raw/a.csv"), "treated cells", NEAR, "Volcano"),
            groupNote("g", { name: "cohort", note: { description: "plots of each sample", kind: "figure" } }),
            dimensionNote("dimension/cohort", "cohort"),
        ]);
        (await setListedGroups(pool, "d1", [{ path: "raw/p1.csv", key: "g" }], generation))._unsafeUnwrap();
        const read = async (view: FileSearchReach): Promise<unknown[]> => {
            const answers: unknown[] = [];
            for (const word of ["treated", "padj", "cohort"]) answers.push(await entriesOf(view, word));
            const byMeaning = (await search({ reach: view }))._unsafeUnwrap().hits;
            answers.push(byMeaning.map((hit) => [hit.entry, hit.title]).sort());
            return answers;
        };
        const whenOpen = [
            ["raw/a.csv"],
            ["raw/a.csv", "raw/p1.csv"],
            ["dimension/cohort", "g"],
            [
                ["dimension/cohort", null],
                ["g", null],
                ["raw/a.csv", "Volcano"],
            ],
        ];

        expect(await read(open)).toEqual(whenOpen);
        expect(await read(shut)).toEqual([[], [], [], []]);
        expect(await read(open)).toEqual(whenOpen);
    });
});

describe("a protected file matches by its name and its path only", () => {
    const CLINIC = "d2";
    /** The outputs of `A` have their place in the index root. */
    const placed = (reach: FileSearchReach, indexRootId = "d2"): FileSearchReach => ({ ...reach, outputs: [placeOf("A", indexRootId)] });
    const open: FileSearchReach = { ownAnalysisId: null, analysisIds: ["A", "B"], indexRootIds: ["d1", "d2"], outputs: [], namesOnly: ALL_OPEN };
    /** The index root `d2` is protected. */
    const clinic: FileSearchReach = { ...open, namesOnly: { analysisIds: [], indexRootIds: ["d2"] } };
    /** The analysis `A` writes on a protected index root. */
    const hiddenA: FileSearchReach = { ...open, namesOnly: { analysisIds: ["A"], indexRootIds: [] } };

    beforeEach(async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d2', 'pending')");
    });

    const titled = (path: string, title: string, description: string): NoteWrite<StepNote> => ({
        note: { target: "item", path, note: { title, description, kind: "result-table" } },
        embedding: NEAR,
        textDigest: null,
    });
    const titledFile = (path: string, title: string, description: string): NoteWrite<ProfileNote> => fileNote(keyIn(CLINIC, path), description, NEAR, title);

    const found = async (reach: FileSearchReach, text: string): Promise<[string, string][]> =>
        (await search({ reach, vector: null, text }))._unsafeUnwrap().hits.map((hit) => [hit.entry, placesOf(hit)]);

    const shown = (hit: FileHit): unknown[] => [hit.entry, hit.title, hit.words, hit.descriptionOf, hit.kind];
    const bare = (entry: string): unknown[] => [entry, null, "", "none", null];

    it("gives no hit for a word of its title, its note, or its columns, and gives its path with no word of a note", async () => {
        await listed(CLINIC, ["raw/a.csv"], { columns: ["padj"] });
        await driveNotes(CLINIC, [titledFile("raw/a.csv", "Volcano", "treated cells")]);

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
        await driveNotes(CLINIC, [fileNote(keyIn(CLINIC, "secret.csv"), "a table")]);
        await driveNotes(DRIVE, [fileNote(keyIn(DRIVE, "shared.csv"), "a table", [1, 1, 0])]);

        expect((await search({ reach: clinic, limit: 1 }))._unsafeUnwrap().hits.map((hit) => hit.entry)).toEqual(["shared.csv"]);
        expect((await search({ reach: open, limit: 1 }))._unsafeUnwrap().hits.map((hit) => hit.entry)).toEqual(["secret.csv"]);
    });

    it("gives no group and no dimension of a protected index root", async () => {
        await driveNotes(CLINIC, [groupNote("raw-tables", { name: "cohort" }), dimensionNote("dimension/cohort", "cohort")]);

        expect(await found(clinic, "cohort")).toEqual([]);
        expect((await search({ reach: clinic }))._unsafeUnwrap().hits).toEqual([]);
        expect((await found(open, "cohort")).map(([entry]) => entry).sort()).toEqual(["dimension/cohort", "raw-tables"]);
    });

    it("reads no note of an analysis of `namesOnly`: of an output, of a group, of a summary, and of a dimension", async () => {
        const summary = "runs/r1/de/output/summary.md";
        await output(A, DE, ["padj"]);
        await output(A, summary, null, "summary");
        await notes(A, [
            itemNote(DE, "hepatocyte table"),
            { note: { target: "text", path: summary, words: "hepatocyte summary" }, embedding: NEAR, textDigest: null },
            stepGroup("g", { note: { description: "hepatocyte plots", kind: "figure" } }),
        ]);
        await analysisDimension("A", "dimension/hepatocyte", "hepatocyte");
        await grouped("A", [DE], "g");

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
        const reach = placed(clinic, indexRootId);

        for (const word of ["volcano", "treated", "padj"]) expect(await found(reach, word)).toEqual([]);
        expect((await search({ reach }))._unsafeUnwrap().hits).toEqual([]);
        expect((await search({ reach, text: "de.csv" }))._unsafeUnwrap().hits.map(shown)).toEqual([bare(DE)]);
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

        const hits = (await search({ reach: placed(clinic, "d1"), vector: null, text: "treated" }))._unsafeUnwrap().hits;

        expect(hits.map((hit) => [hit.entry, hit.words])).toEqual([
            [copied, "treated cells"],
            [local, "treated cells"],
        ]);
    });

    it("protects a group and a dimension of an analysis with one protected file", async () => {
        const plots = ["1", "2", "3"].map((n) => `runs/r1/de/figures/p${n}.png`);
        for (const path of plots) await output(A, path);
        await output(B, "b.csv");
        await notes(A, [stepGroup("g")]);
        await analysisDimension("A", "dimension/a", "volcano batch");
        await analysisDimension("B", "dimension/b", "volcano site");
        await grouped("A", plots, "g");

        expect((await found(clinic, "volcano")).map(([entry]) => entry).sort()).toEqual(["dimension/a", "dimension/b", "g"]);
        await stored("A", "d2", plots.slice(0, 1));

        expect(await found(placed(clinic), "volcano")).toEqual([["dimension/b", "name"]]);
        expect((await search({ reach: placed(clinic) }))._unsafeUnwrap().hits.map((hit) => hit.entry)).toEqual(["dimension/b"]);
        // An open file of the group gets no words of the group, which speak for the protected file too.
        expect((await search({ reach: placed(clinic), vector: null, text: "png" }))._unsafeUnwrap().hits.map(shown)).toEqual(plots.map(bare));
    });

    it("gives the pages and the order that the names and the paths give alone", async () => {
        await listed(CLINIC, ["b_liver.csv", "d/x.csv"], { columns: ["liver"] });
        await listed(DRIVE, ["c_liver.csv", "e/y.csv"]);
        await output(A, "a/z.csv", ["liver"]);
        await output(A, "liver/w.csv");
        await driveNotes(CLINIC, [fileNote(keyIn(CLINIC, "d/x.csv"), "liver"), groupNote("g", { name: "liver" })]);
        await driveNotes(DRIVE, [fileNote(keyIn(DRIVE, "e/y.csv"), "liver")]);
        await notes(A, [itemNote("a/z.csv", "liver")]);
        await analysisDimension("A", "dimension/liver", "liver");
        await stored("A", "d2", ["a/z.csv"]);

        for (const limit of [1, 2, 3, 10]) {
            const entries: string[] = [];
            let after: FileSearchPosition | undefined;
            do {
                const page = (await searchFiles(pool, { reach: placed(clinic), vector: null, ...searchedText("liver"), limit, after }))._unsafeUnwrap();
                // The count holds also the listed copy of the stored output.
                expect(page.items).toBe(7);
                entries.push(...page.hits.map((hit) => hit.entry));
                after = page.last ?? undefined;
            } while (after !== undefined);

            expect(entries).toEqual(["b_liver.csv", "c_liver.csv", "liver/w.csv", "e/y.csv"]);
        }
    });

    it("puts the own analysis first by the names alone, on each page, and gives no protected note by meaning", async () => {
        await listed(CLINIC, ["m_liver.csv", "n.csv"], { columns: ["liver"] });
        await output(A, "a_liver.csv", ["liver"]);
        await output(A, "x.csv", ["liver"]);
        await output(B, "o_liver.csv");
        await output(B, "z_liver.csv");
        await driveNotes(CLINIC, [titledFile("m_liver.csv", "Liver", "liver"), titledFile("n.csv", "Liver", "liver")]);
        await notes(A, [titled("a_liver.csv", "Liver", "liver"), titled("x.csv", "Liver", "liver")]);
        await notes(B, [itemNote("o_liver.csv", "an open note", [1, 1, 0])]);
        await stored("A", "d2", ["a_liver.csv", "x.csv"]);
        const reach: FileSearchReach = { ...placed(clinic), ownAnalysisId: "B" };
        const isBare = ["m_liver.csv", "a_liver.csv"].map(bare);
        const protectedOnes = (found: readonly FileHit[]): FileHit[] => found.filter((hit) => ["m_liver.csv", "a_liver.csv"].includes(hit.entry));

        for (const limit of [1, 2, 10]) {
            const seen: FileHit[] = [];
            let after: FileSearchPosition | undefined;
            do {
                const page = (await searchFiles(pool, { reach, vector: null, ...searchedText("liver"), limit, after }))._unsafeUnwrap();
                expect(page.items).toBe(8);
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
        expect(found.items).toBe(8);
        expect(found.hits.map((hit) => [hit.entry, placesOf(hit), hit.score === null])).toEqual([
            ["o_liver.csv", "name", false],
            ["m_liver.csv", "name", true],
            ["z_liver.csv", "name", true],
            ["a_liver.csv", "name", true],
        ]);
        expect(protectedOnes(found.hits).map(shown)).toEqual(isBare);
    });

    it("gives no title, no note, and no column of a protected file in a row of the statement", async () => {
        await listed(CLINIC, ["raw/a.csv"], { columns: ["secretcolumn"] });
        await output(A, DE, ["secretcolumn"]);
        await output(A, "runs/r1/de/output/open.csv");
        await driveNotes(CLINIC, [
            titledFile("raw/a.csv", "secrettitle", "secretwords"),
            groupNote("g", { note: { description: "secretgroup", kind: "figure" } }),
        ]);
        await notes(A, [titled(DE, "secrettitle", "secretwords"), stepGroup("g", { note: { description: "secretgroup", kind: "figure" } })]);
        await grouped("A", [DE, "runs/r1/de/output/open.csv"], "g");
        await stored("A", "d2", [DE]);
        const statement = fileSearchStatement({ reach: placed(clinic), vector: NEAR, minSimilarity: EVERY_NOTE, ...searchedText("csv"), limit: 10 });

        const { rows } = await pool.query<{ key: string }>(statement.text, statement.values);

        expect(rows.map((row) => row.key).sort()).toEqual(["raw/a.csv", DE, "runs/r1/de/output/open.csv"].sort());
        expect(JSON.stringify(rows)).not.toContain("secret");
    });
});
