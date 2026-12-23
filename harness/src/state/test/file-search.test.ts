/**
 * The search over the items and the notes: one test for each scenario of the search in `project-file-index`, at the
 * level of the statement.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { setItemGroups, upsertNotes, type NoteWrite, type StoredNote } from "../file-notes.js";
import { searchFiles, type FileSearchQuery, type FileSearchReach } from "../file-search.js";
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
} from "../items.js";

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
                origin: { by: "step", ...STEP, role: "output", hash: "h", artifactType: "output", template: null },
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
        kind: "file",
    }));
    (await upsertListedItems(pool, owner, items))._unsafeUnwrap();
}

async function notes(owner: WriteOwner, writes: readonly NoteWrite[]): Promise<void> {
    (await upsertNotes(pool, owner, writes))._unsafeUnwrap();
}

function itemNote(path: string, description: string, embedding: number[] | null = NEAR): NoteWrite {
    return { note: { target: "item", path, note: { description, kind: "result-table" } }, embedding };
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
    };
}

function reachOfA(outputs: Extract<FileSearchReach, { kind: "analysis" }>["outputs"] = []): FileSearchReach {
    return { kind: "analysis", projectId: "P", analysisId: "A", indexRootIds: ["d1"], outputs };
}

async function search(query: Partial<FileSearchQuery> = {}): Promise<Awaited<ReturnType<typeof searchFiles>>> {
    return searchFiles(pool, { reach: reachOfA(), vector: NEAR, text: "", limit: 10, ...query });
}

async function hits(query: Partial<FileSearchQuery> = {}): Promise<[string, string, string, string][]> {
    return (await search(query))
        ._unsafeUnwrap()
        .hits.map((hit) => [hit.owner.kind === "analysis" ? hit.owner.analysisId : hit.owner.indexRootId, hit.type, hit.entry, hit.match]);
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
                match: "semantic",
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
            match: "path",
            score: null,
            words: "volcano plots",
            descriptionOf: "group",
            kind: "figure",
            shape: { kind: "file" },
            facts: null,
            sizeBytes: 10,
            format: "csv",
        });
        expect(group).toMatchObject({ entry: "runs/r1/de/figures", match: "semantic" });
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
            ["A", "output-group", key, "semantic"],
            ["B", "output-group", key, "semantic"],
        ]);
    });

    it("gives no hit by meaning for a file with no note, and gives it for a part of its path", async () => {
        await output(A, "runs/r1/de/logs/run.log");

        expect(await hits({ text: "errors of the alignment" })).toEqual([]);
        expect(await hits({ text: "RUN.log" })).toEqual([["A", "output", "runs/r1/de/logs/run.log", "path"]]);
        expect((await search({ text: "run.log" }))._unsafeUnwrap().hits[0]).toMatchObject({ words: "", descriptionOf: "none", score: null });
    });

    it("gives the exact matches first, a column before a path, and no hit twice", async () => {
        await output(A, "runs/r1/de/output/padj_notes.txt");
        await output(A, DE, ["gene", "padj"]);
        await output(A, "runs/r1/de/output/other.csv", ["x"]);
        await notes(A, [itemNote(DE, "differential expression"), itemNote("runs/r1/de/output/other.csv", "other", FAR)]);

        const found = (await search({ text: "PADJ" }))._unsafeUnwrap().hits;

        expect(found.map((hit) => [hit.entry, hit.match, hit.score])).toEqual([
            [DE, "column", 1],
            ["runs/r1/de/output/padj_notes.txt", "path", null],
            ["runs/r1/de/output/other.csv", "semantic", 0],
        ]);
        const limited = (await search({ text: "padj", limit: 1 }))._unsafeUnwrap();
        expect(limited.items).toBe(3);
        expect(limited.hits.map((hit) => hit.entry)).toEqual([DE]);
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

        expect(found.map((hit) => [hit.type, hit.entry, hit.match, hit.headerPath])).toEqual([["project-file-group", "raw-tables", "column", "raw/s1.csv"]]);
    });

    it("gives only the exact matches with no vector, and ranks no note of another width", async () => {
        await output(A, DE, ["padj"]);
        await output(A, "runs/r1/de/output/wide.csv");
        await notes(A, [itemNote(DE, "de", NEAR), itemNote("runs/r1/de/output/wide.csv", "wide", [1, 0, 0, 0])]);

        expect(await hits({ vector: null, text: "padj" })).toEqual([["A", "output", DE, "column"]]);
        expect((await search({ vector: null, text: "padj" }))._unsafeUnwrap().hits[0]).toMatchObject({ score: null, words: "de" });
        expect(await hits({ vector: null, text: "expression" })).toEqual([]);
        expect(await hits({ text: "" })).toEqual([["A", "output", DE, "semantic"]]);
        expect(await hits({ vector: [1, 0, 0, 0] })).toEqual([["A", "output", "runs/r1/de/output/wide.csv", "semantic"]]);
    });

    it("reaches the analyses of the project and the roots of the view, and not another project", async () => {
        await output(A, "a.csv");
        await output(B, DE);
        await output(D, "d.csv");
        await listed(DRIVE, ["drive.csv"]);
        await listed({ kind: "index_root", indexRootId: "other" }, ["other.csv"]);
        await notes(B, [itemNote(DE, "differential expression")]);
        await notes(D, [itemNote("d.csv", "of another project")]);

        const found = (await search({ text: ".csv" }))._unsafeUnwrap();

        expect(found.items).toBe(3);
        expect(found.hits.map((hit) => hit.entry)).toEqual([DE, "a.csv", "drive.csv"]);
        expect(await hits({ reach: { kind: "index_root", indexRootId: "d1" }, text: ".csv" })).toEqual([["d1", "project-file", "drive.csv", "path"]]);
        (await setAnalysisProject(pool, "B", "Q"))._unsafeUnwrap();
        expect((await search({ text: ".csv" }))._unsafeUnwrap().items).toBe(2);
        await notes(B, [itemNote(DE, "updated by a writer of the old project")]);
        expect(await hits({ text: "de.csv", vector: null })).toEqual([]);
        const moved = (await search({ reach: { ...D, indexRootIds: [], outputs: [] }, text: "DE.CSV", vector: null }))._unsafeUnwrap();
        expect(moved.hits).toMatchObject([{ entry: DE, words: "updated by a writer of the old project" }]);
    });

    it("drops the excluded analyses before the limit, and keeps the items of the own analysis of another project", async () => {
        await output(A, "a.csv");
        await output(B, "b.csv");
        (await setAnalysisProject(pool, "A", "Z"))._unsafeUnwrap();
        await notes(A, [itemNote("a.csv", "a", FAR)]);
        await notes(B, [itemNote("b.csv", "b", NEAR)]);

        const found = (await search({ limit: 1, excludeAnalysisIds: ["B"] }))._unsafeUnwrap();

        expect(found.items).toBe(1);
        expect(found.hits.map((hit) => hit.entry)).toEqual(["a.csv"]);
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
        await notes(DRIVE, [{ note: { target: "dimension", key: "dimension/visit", name: "visit", seenIn: [] }, embedding: NEAR }]);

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
                    kind: "dataset",
                    dataset: "zarr",
                    members: 501,
                },
            ])
        )._unsafeUnwrap();
        await notes(DRIVE, [
            { note: { target: "item", path: "cells", note: { description: "x".repeat(395), kind: "single-cell", watchOut: "batch" } }, embedding: NEAR },
        ]);

        const [hit] = (await search())._unsafeUnwrap().hits;

        expect(hit?.words).toBe(`${"x".repeat(395)} Watc`);
        expect(hit?.shape).toEqual({ kind: "dataset", dataset: "zarr", members: 501 });
    });

    it("sends one statement, and none for a limit of 0", async () => {
        const { querier, calls } = countingQuerier(pool);

        const none = await searchFiles(querier, { reach: reachOfA(), vector: NEAR, text: "x", limit: 0 });
        const empty = await searchFiles(querier, { reach: reachOfA(), vector: NEAR, text: "x", limit: 5 });

        expect(none._unsafeUnwrap()).toEqual({ hits: [], items: 0 });
        expect(empty._unsafeUnwrap()).toEqual({ hits: [], items: 0 });
        expect(calls()).toBe(1);
    });
});

describe("one file gives one hit", () => {
    const COPY = `out/A/${DE}`;
    const place = { analysisId: "A", indexRootId: "d1", folder: "out/A" };

    beforeEach(async () => {
        await output(A, DE, ["gene", "padj"]);
        await notes(A, [itemNote(DE, "the note of the step")]);
        (await recordStoredFiles(pool, place, [{ path: DE, sizeBytes: 10, version: "v1" }]))._unsafeUnwrap();
        await listed(DRIVE, [COPY]);
        (await copyOutputColumns(pool, place.indexRootId, [place]))._unsafeUnwrap();
    });

    it("gives the item of the analysis to the own analysis and to a sibling", async () => {
        for (const analysisId of ["A", "B"]) {
            const reach: FileSearchReach = { kind: "analysis", projectId: "P", analysisId, indexRootIds: ["d1"], outputs: [place] };

            const found = (await search({ reach, text: "padj", limit: 1 }))._unsafeUnwrap().hits;

            expect(found.map((hit) => [hit.entry, hit.words])).toEqual([[DE, "the note of the step"]]);
        }
    });

    it("gives the drive file with its columns and no word of the note to another project", async () => {
        const reach: FileSearchReach = { kind: "analysis", projectId: "Q", analysisId: "D", indexRootIds: ["d1"], outputs: [] };

        const found = (await search({ reach, text: "padj", limit: 1 }))._unsafeUnwrap().hits;

        expect(found.map((hit) => [hit.entry, hit.match, hit.words])).toEqual([[COPY, "column", ""]]);
    });

    it("drops the drive file also when only its note matched", async () => {
        await listed(DRIVE, ["other.csv"]);
        await notes(DRIVE, [itemNote("other.csv", "a different file", FAR)]);
        await notes(DRIVE, [itemNote(COPY, "a note of the drive profile", [0.9, 0.1, 0])]);

        expect(await hits({ reach: reachOfA([place]), text: "out/A/", limit: 2 })).toEqual([
            ["A", "output", DE, "semantic"],
            ["d1", "project-file", "other.csv", "semantic"],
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
                },
            ])
        )._unsafeUnwrap();

        const reach: FileSearchReach = { kind: "analysis", projectId: "P", analysisId: "B", indexRootIds: ["d1"], outputs: [place] };
        expect((await hits({ reach, text: "cells.zarr", vector: null })).sort()).toEqual([
            ["A", "output", chunk, "path"],
            ["A", "output", metadata, "path"],
            ["d1", "project-file", `out/A/${store}`, "path"],
        ]);
    });

    it("keeps the drive file when its analysis is excluded", async () => {
        const reach: FileSearchReach = { kind: "analysis", projectId: "P", analysisId: "B", indexRootIds: ["d1"], outputs: [place] };

        expect(await hits({ reach, text: "padj", excludeAnalysisIds: ["A"] })).toEqual([["d1", "project-file", COPY, "column"]]);
    });

    it("takes a folder at the root of a drive", async () => {
        await listed(DRIVE, [DE]);
        const rootPlace = { analysisId: "A", indexRootId: "d1", folder: "" };

        expect(await hits({ reach: reachOfA([rootPlace]), text: "de.csv" })).toEqual([
            ["A", "output", DE, "path"],
            ["d1", "project-file", COPY, "path"],
        ]);
    });
});
