import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import type { FolderShape } from "../../input-scan/datasets.js";
import type { Connectable } from "../../lib/db-result.js";
import { appendAnalysisEntries } from "../../memory/postgres-store.js";
import type { Querier } from "../db.js";
import { setOutputGroups, upsertStepNotes } from "../file-notes.js";
import { ITEM_PAGE_ROWS, type AnalysisOwner, type ItemFacts } from "../file-rows.js";
import {
    countArtifactsByRuns,
    deleteSessionOutputs,
    getAnalysisProject,
    knownAnalyses,
    pathsOfRuns,
    queryAnalysisArtifacts,
    queryArtifactOrigins,
    queryArtifactPage,
    queryDatasets,
    queryStepArtifactPaths,
    queryStepSummaryPaths,
    queryStepTemplateArtifacts,
    readHashesOfStored,
    recordStoredFiles,
    replaceStepOutputs,
    setAnalysisProject,
    setArtifactIds,
    upsertSessionOutput,
    upsertStepOutputs,
    upsertSynthesisOutput,
    type ArtifactPageQuery,
    type OutputOf,
    type StoredFile,
} from "../outputs.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    const rig = await setupDbosForTests("outputs");
    pool = rig.pool;
    drop = () => rig.drop();
});

afterAll(async () => {
    await drop();
});

function analysis(analysisId: string, projectId = "p1"): AnalysisOwner {
    return { kind: "analysis", analysisId, projectId };
}

function stepOutput(path: string, over: Partial<ItemFacts> = {}, origin: Partial<OutputOf<"step">["origin"]> = {}): OutputOf<"step"> {
    const [, runId = "r1", stepId = "s1"] = path.split("/");
    return {
        path,
        sizeBytes: 10,
        format: "csv",
        columns: null,
        ...over,
        kind: "file",
        origin: {
            by: "step",
            runId,
            stepId,
            stepTitle: "DE",
            role: "output",
            hash: "sha256:h",
            artifactType: "output",
            template: null,
            linkTarget: null,
            ...origin,
        },
    };
}

function stepDataset(path: string, dataset: "zarr" | "10x" | "dicom", members = 3, anySliceName = false): OutputOf<"step"> {
    const shape: FolderShape = dataset === "dicom" ? { dataset, anySliceName } : { dataset };
    return { ...stepOutput(path), ...shape, kind: "dataset", members };
}

function sessionOutput(path: string, origin: OutputOf<"thread">["origin"] = { by: "thread", threadId: "t1", hash: "sha256:s" }): OutputOf<"thread"> {
    return { path, sizeBytes: 3, format: null, columns: null, origin };
}

type OutputRow = { path: string; created_at: Date; stored_version: string | null; group_key: string | null; file_key: string | null };

async function rowsOf(analysisId: string): Promise<OutputRow[]> {
    const { rows } = await pool.query<OutputRow>({ text: "SELECT * FROM cortex_outputs WHERE analysis_id = $1 ORDER BY path", values: [analysisId] });
    return rows;
}

const PATH_SORT: Pick<ArtifactPageQuery, "sort" | "limit" | "offset"> = { sort: "path", limit: 50, offset: 0 };

describe("output constraints", () => {
    it("refuses a step output with no run", async () => {
        await expect(
            pool.query(
                `INSERT INTO cortex_outputs (analysis_id, path, size_bytes, shape, origin, hash, step_id, step_title, role, artifact_type)
             VALUES ('output-check', 'x.csv', 1, 'file', 'step', 'h', 's1', 't', 'output', 'output')`,
            ),
        ).rejects.toMatchObject({ constraint: "cortex_outputs_kind_check" });
    });

    it("refuses an empty version of a stored copy", async () => {
        const owner = analysis("stored-check");
        (await upsertSessionOutput(pool, owner, sessionOutput("output.csv")))._unsafeUnwrap();
        await expect(pool.query("UPDATE cortex_outputs SET stored_version = '' WHERE analysis_id = $1", [owner.analysisId])).rejects.toMatchObject({
            constraint: "cortex_outputs_stored_version_check",
        });
    });
});

describe("the writes of the files that the harness wrote", () => {
    it("writes the items of a step, makes the record of the analysis, and skips a bad path", async () => {
        const owner = analysis("step-a");

        const written = await upsertStepOutputs(pool, owner, [stepOutput("runs/r1/s1/output/a.csv"), stepOutput("runs/r1/s1/output/b\\c.csv")]);

        expect(written._unsafeUnwrap()).toEqual({ written: 1, refused: 1 });
        const { rows } = await pool.query("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = 'step-a'");
        expect(rows).toEqual([{ project_id: "p1" }]);
    });

    it("writes 2,500 items in one statement for each 1000", async () => {
        const items = Array.from({ length: 2500 }, (_, i) => stepOutput(`runs/r1/s1/output/f${i}.csv`));
        const { querier, calls } = countingQuerier(pool);

        const written = await upsertStepOutputs(querier, analysis("step-many"), items);

        expect(written._unsafeUnwrap()).toEqual({ written: 2500, refused: 0 });
        expect(calls()).toBe(3);
    });

    it("does not move the analysis back to the project of an earlier writer", async () => {
        (await setAnalysisProject(pool, "step-moved", "p2"))._unsafeUnwrap();

        (await upsertStepOutputs(pool, analysis("step-moved", "p1"), [stepOutput("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();

        const { rows } = await pool.query("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = 'step-moved'");
        expect(rows).toEqual([{ project_id: "p2" }]);
    });

    it("replaces a session output at the same path and keeps the artifact id and the first time", async () => {
        const owner = analysis("step-replace");
        const path = "runs/r1/s1/output/a.csv";
        (await upsertSessionOutput(pool, owner, sessionOutput(path, { by: "thread", threadId: "t1", hash: "sha256:old" })))._unsafeUnwrap();
        (await setArtifactIds(pool, owner.analysisId, [{ path, artifactId: "art-1" }]))._unsafeUnwrap();
        const [before] = await rowsOf(owner.analysisId);

        (await upsertStepOutputs(pool, owner, [stepOutput(path, { columns: ["gene", "padj\u0007"] })]))._unsafeUnwrap();

        const [after] = await rowsOf(owner.analysisId);
        expect(after).toMatchObject({
            origin: "step",
            thread_id: null,
            run_id: "r1",
            hash: "sha256:h",
            columns: ["gene", "padj"],
            artifact_id: "art-1",
            created_at: before?.created_at,
        });
    });

    it("never changes an item of a step or a run by a session write, and keeps the first time of a session item", async () => {
        const owner = analysis("session-a");
        (await upsertStepOutputs(pool, owner, [stepOutput("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        (
            await upsertSynthesisOutput(pool, owner, {
                path: "runs/r1/synthesis.json",
                sizeBytes: 5,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, sessionOutput("notes/a.md")))._unsafeUnwrap();
        await pool.query("UPDATE cortex_outputs SET origin = 'analysis', thread_id = NULL WHERE analysis_id = $1 AND path = 'notes/a.md'", [owner.analysisId]);
        const before = await rowsOf(owner.analysisId);

        for (const path of ["runs/r1/s1/output/a.csv", "runs/r1/synthesis.json", "notes/a.md"]) {
            (await upsertSessionOutput(pool, owner, sessionOutput(path, { by: "thread", threadId: "t2", hash: "sha256:new" })))._unsafeUnwrap();
        }

        const after = await rowsOf(owner.analysisId);
        const byPath = new Map(after.map((row) => [row.path, row]));
        const earlier = new Map(before.map((row) => [row.path, row]));
        expect(byPath.get("runs/r1/s1/output/a.csv")).toEqual(earlier.get("runs/r1/s1/output/a.csv"));
        expect(byPath.get("runs/r1/synthesis.json")).toEqual(earlier.get("runs/r1/synthesis.json"));
        expect(byPath.get("notes/a.md")).toMatchObject({
            origin: "thread",
            thread_id: "t2",
            hash: "sha256:new",
            created_at: earlier.get("notes/a.md")?.created_at,
        });
    });

    it("Two chats write one path", async () => {
        const owner = analysis("first-thread");
        const path = "notes/a.md";
        (await upsertSessionOutput(pool, owner, sessionOutput(path, { by: "thread", threadId: "t1", hash: "sha256:one" })))._unsafeUnwrap();
        const [before] = await rowsOf(owner.analysisId);

        (await upsertSessionOutput(pool, owner, sessionOutput(path, { by: "thread", threadId: "t2", hash: "sha256:two" })))._unsafeUnwrap();

        const [after] = await rowsOf(owner.analysisId);
        expect(after).toMatchObject({ origin: "thread", thread_id: "t2", first_thread_id: "t1", created_at: before?.created_at });
    });

    const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");
    const age = (ownerId: string): Promise<unknown> => pool.query("UPDATE cortex_outputs SET created_at = $2 WHERE analysis_id = $1", [ownerId, LONG_AGO]);
    const timesOf = async (ownerId: string): Promise<{ path: string; createdOld: boolean }[]> =>
        (await rowsOf(ownerId)).map((row) => ({ path: row.path, createdOld: row.created_at.getTime() === LONG_AGO.getTime() }));

    it("keeps the time of the first write of an item on each rewrite", async () => {
        const owner = analysis("first-time");
        const step = "runs/r1/s1/output/a.csv";
        const chat = "notes/a.md";
        const write = async (hash: string): Promise<void> => {
            (await upsertStepOutputs(pool, owner, [stepOutput(step, {}, { hash })]))._unsafeUnwrap();
            (await upsertSessionOutput(pool, owner, sessionOutput(chat, { by: "thread", threadId: "t1", hash })))._unsafeUnwrap();
        };
        await write("sha256:one");
        await age(owner.analysisId);

        await write("sha256:one");
        await write("sha256:two");
        expect(await timesOf(owner.analysisId)).toEqual([chat, step].map((path) => ({ path, createdOld: true })));
    });

    it("keeps the time of the first write of a synthesis", async () => {
        const owner = analysis("first-time-synthesis");
        const synthesis: OutputOf<"run"> = {
            path: "runs/r1/synthesis.json",
            sizeBytes: 5,
            format: "json",
            columns: null,
            origin: { by: "run", runId: "r1", role: "synthesis" },
        };
        (await upsertSynthesisOutput(pool, owner, synthesis))._unsafeUnwrap();
        await age(owner.analysisId);

        (await upsertSynthesisOutput(pool, owner, synthesis))._unsafeUnwrap();

        expect(await timesOf(owner.analysisId)).toEqual([{ path: synthesis.path, createdOld: true }]);
    });

    it("deletes only the session items at the named paths of the analysis", async () => {
        const owner = analysis("session-delete");
        const other = analysis("session-delete-other");
        const note = sessionOutput("notes/n.md");
        (await upsertStepOutputs(pool, owner, [stepOutput("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, note))._unsafeUnwrap();
        (await upsertSessionOutput(pool, other, note))._unsafeUnwrap();

        (await deleteSessionOutputs(pool, owner.analysisId, [note.path, "runs/r1/s1/output/a.csv", "input.csv"]))._unsafeUnwrap();

        expect((await rowsOf(owner.analysisId)).map((row) => row.path)).toEqual(["runs/r1/s1/output/a.csv"]);
        expect((await rowsOf(other.analysisId)).map((row) => row.path)).toEqual([note.path]);
    });
});

/** A pool that keeps the text of each statement of its connections. */
function recordingConnections(pool: Pool): { connections: Connectable; statements: string[] } {
    const statements: string[] = [];
    const connections: Connectable = {
        connect: async () => {
            const client = await pool.connect();
            return {
                query: (textOrConfig, values) => {
                    statements.push(typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text);
                    return client.query(textOrConfig, values);
                },
                release: () => client.release(),
            };
        },
    };
    return { connections, statements };
}

describe("a second registration of a step", () => {
    const step = { runId: "r1", stepId: "s1" };
    const folder = "runs/r1/s1/output/sc";
    const members = ["matrix.mtx.gz", "barcodes.tsv.gz", "features.tsv.gz"].map((name) => stepOutput(`${folder}/${name}`));
    const table = stepOutput("runs/r1/s1/output/de.csv");
    const paths = async (ownerId: string): Promise<string[]> => (await rowsOf(ownerId)).map((row) => row.path);

    it("deletes the items of the step that it did not write, with their notes, and no other item", async () => {
        const owner = analysis("step-retry");
        const other = analysis("step-retry-other");
        const session = sessionOutput("conversation-sessions/t1/x.csv");
        const otherStep = stepOutput("runs/r1/s2/output/a.csv");
        const otherRun = stepOutput("runs/r2/s1/output/a.csv");
        (await upsertStepOutputs(pool, owner, [...members, table, otherStep, otherRun]))._unsafeUnwrap();
        (await upsertStepOutputs(pool, other, members))._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, session))._unsafeUnwrap();
        (
            await upsertStepNotes(
                pool,
                owner,
                [`${folder}/matrix.mtx.gz`, table.path].map((path) => ({
                    note: { target: "item" as const, path, note: { description: "counts", kind: "count-matrix" as const } },
                    embedding: null,
                    textDigest: null,
                })),
            )
        )._unsafeUnwrap();
        const second = [stepDataset(folder, "10x"), table];

        expect((await replaceStepOutputs(pool, owner, step, second))._unsafeUnwrap()).toEqual({ written: second.length, refused: 0 });

        expect(await paths(owner.analysisId)).toEqual([session.path, table.path, folder, otherStep.path, otherRun.path]);
        expect(await paths(other.analysisId)).toHaveLength(members.length);
        const notes = await pool.query("SELECT path FROM cortex_file_notes WHERE analysis_id = $1", [owner.analysisId]);
        expect(notes.rows).toEqual([{ path: table.path }]);
    });

    it("deletes each item of the step for an empty list, and deletes beside 10,000 paths in one statement", async () => {
        const owner = analysis("step-retry-all");
        const items = Array.from({ length: 10_000 }, (_, i) => stepOutput(`runs/r1/s1/output/f${i}.csv`));
        (await upsertStepOutputs(pool, owner, items))._unsafeUnwrap();
        const { connections, statements } = recordingConnections(pool);

        const replaced = await replaceStepOutputs(connections, owner, step, [...items, stepOutput("a\u0000b")]);

        expect(replaced._unsafeUnwrap()).toEqual({ written: items.length, refused: 1 });
        expect(statements.filter((text) => text.startsWith("DELETE"))).toHaveLength(1);
        expect(await paths(owner.analysisId)).toHaveLength(items.length);
        expect((await replaceStepOutputs(pool, owner, step, []))._unsafeUnwrap()).toEqual({ written: 0, refused: 0 });
        expect(await paths(owner.analysisId)).toEqual([]);
    });
});
describe("the versions of stored files", () => {
    it("keeps the stored copy on the same hash and clears it on a new hash or a synthesis rewrite", async () => {
        const owner = analysis("stored-rewrite");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const step = stepOutput("runs/r1/s1/output/a.csv");
        const chat = sessionOutput("notes/a.md");
        const synthesis: OutputOf<"run"> = {
            path: "runs/r1/synthesis.json",
            sizeBytes: 1,
            format: "json",
            columns: null,
            origin: { by: "run", runId: "r1", role: "synthesis" },
        };
        (await upsertStepOutputs(pool, owner, [step]))._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, chat))._unsafeUnwrap();
        (await upsertSynthesisOutput(pool, owner, synthesis))._unsafeUnwrap();
        const files = [step, chat, synthesis].map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "drive-v1", fileKey: null }));
        expect((await recordStoredFiles(pool, place, files))._unsafeUnwrap()).toBe(3);

        (await upsertStepOutputs(pool, owner, [step]))._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, chat))._unsafeUnwrap();
        (await upsertSynthesisOutput(pool, owner, synthesis))._unsafeUnwrap();
        expect((await rowsOf(owner.analysisId)).map((row) => [row.path, row.stored_version])).toEqual([
            [chat.path, "drive-v1"],
            [step.path, "drive-v1"],
            [synthesis.path, null],
        ]);

        (await upsertStepOutputs(pool, owner, [stepOutput(step.path, {}, { hash: "sha256:new-step" })]))._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, sessionOutput(chat.path, { ...chat.origin, hash: "sha256:new-chat" })))._unsafeUnwrap();
        expect((await rowsOf(owner.analysisId)).map((row) => row.stored_version)).toEqual([null, null, null]);
    });

    it("records 2,500 versions in pages and sends no statement for an empty list", async () => {
        const owner = analysis("stored-pages");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const items = Array.from({ length: 2500 }, (_, i) => stepOutput(`runs/r1/s1/output/p${i}.csv`));
        (await upsertStepOutputs(pool, owner, items))._unsafeUnwrap();
        const files = items.map(({ path, sizeBytes }) => ({ path, sizeBytes, version: "drive-v1", fileKey: null }));
        const { querier, calls } = countingQuerier(pool);

        expect((await recordStoredFiles(querier, place, []))._unsafeUnwrap()).toBe(0);
        expect(calls()).toBe(0);
        expect((await recordStoredFiles(querier, place, files))._unsafeUnwrap()).toBe(2500);
        expect(calls()).toBeLessThanOrEqual(6);
        const stored = await rowsOf(owner.analysisId);
        expect(stored.filter((row) => row.stored_version === "drive-v1")).toHaveLength(2500);
    });
});

describe("the datasets of the steps", () => {
    const insert = (origin: "step" | "thread", shape: string): Promise<unknown> => {
        const columns = origin === "step" ? "run_id, step_id, step_title, role, artifact_type" : "thread_id";
        const values = origin === "step" ? "'r1', 's1', 't', 'output', 'output'" : "'t1'";
        return pool.query(
            `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, members, size_bytes, hash, ${columns})
             VALUES ('shapes', '${origin}-${shape}', '${origin}', '${shape}', 2, 1, 'h', ${values})`,
        );
    };
    const shapesOf = async (ownerId: string): Promise<unknown[]> =>
        (
            await pool.query<{ shape: string; members: number | null }>("SELECT shape, members FROM cortex_outputs WHERE analysis_id = $1 ORDER BY path", [
                ownerId,
            ])
        ).rows;

    it("writes the kind and the count, changes them on a second write, and keeps the other shapes refused", async () => {
        const owner = analysis("step-datasets");
        const path = "runs/r1/s1/output/cells";

        (await upsertStepOutputs(pool, owner, [stepDataset(path, "zarr", 3)]))._unsafeUnwrap();
        expect(await shapesOf(owner.analysisId)).toEqual([{ shape: "zarr", members: 3 }]);

        (await upsertStepOutputs(pool, owner, [stepDataset(path, "10x", 5)]))._unsafeUnwrap();
        expect(await shapesOf(owner.analysisId)).toEqual([{ shape: "10x", members: 5 }]);

        (await upsertStepOutputs(pool, owner, [stepOutput(path)]))._unsafeUnwrap();
        expect(await shapesOf(owner.analysisId)).toEqual([{ shape: "file", members: null }]);

        await expect(insert("step", "indexed")).rejects.toMatchObject({ constraint: "cortex_outputs_kind_check" });
        await expect(insert("thread", "zarr")).rejects.toMatchObject({ constraint: "cortex_outputs_kind_check" });
    });

    it("removes the artifact id and file key when a file becomes a dataset", async () => {
        const owner = analysis("step-dataset-ids");
        const path = "runs/r1/s1/output/cells";
        const ids = async (): Promise<unknown[]> =>
            (await pool.query<{ shape: string }>("SELECT shape, artifact_id, file_key FROM cortex_outputs WHERE analysis_id = $1", [owner.analysisId])).rows;
        (await upsertStepOutputs(pool, owner, [stepOutput(path)]))._unsafeUnwrap();
        (await setArtifactIds(pool, owner.analysisId, [{ path, artifactId: "art-cells" }]))._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { analysisId: owner.analysisId, indexRootId: "drive", folder: "" }, [
                { path, version: "v1", sizeBytes: 10, fileKey: "file-cells" },
            ])
        )._unsafeUnwrap();

        (await upsertStepOutputs(pool, owner, [stepDataset(path, "zarr")]))._unsafeUnwrap();
        expect(await ids()).toEqual([{ shape: "zarr", artifact_id: null, file_key: null }]);

        (await setArtifactIds(pool, owner.analysisId, [{ path, artifactId: "art-late" }]))._unsafeUnwrap();
        expect(await ids()).toEqual([{ shape: "zarr", artifact_id: null, file_key: null }]);
    });

    it("refuses a dataset of a step with a fact of one file", async () => {
        const insert = (name: string, role: string, column: string, value: string): Promise<unknown> =>
            pool.query(
                `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, members, size_bytes, hash, run_id, step_id, step_title, artifact_type, role${column})
                 VALUES ('one-file-facts', '${name}', 'step', 'zarr', 2, 1, 'h', 'r1', 's1', 't', 'output', '${role}'${value})`,
            );

        await expect(insert("summary", "summary", "", "")).rejects.toMatchObject({ constraint: "cortex_outputs_kind_check" });
        await expect(insert("artifact-id", "output", ", artifact_id", ", 'a'")).rejects.toMatchObject({ constraint: "cortex_outputs_kind_check" });
        await expect(insert("template", "output", ", template", ", '{}'")).rejects.toMatchObject({ constraint: "cortex_outputs_kind_check" });
    });

    it("sends one statement for each page of paths, and none for an empty list", async () => {
        const { querier, calls } = countingQuerier(pool);
        const paths = Array.from({ length: 2500 }, (_, i) => `d${i}`);

        (await queryDatasets(querier, analysis("set-pages"), paths))._unsafeUnwrap();
        expect(calls()).toBe(3);

        (await queryDatasets(querier, analysis("set-pages"), []))._unsafeUnwrap();
        expect(calls()).toBe(3);
    });

    it("gives a member of a dataset of a step the run and the step of the dataset", async () => {
        const owner = analysis("member-origins");
        const zarr = "runs/r1/s1/output/cells.zarr";
        const tenx = "runs/r2/s2/output/sc";
        const dicom = "runs/r3/s3/output/series";
        (await upsertStepOutputs(pool, owner, [stepDataset(zarr, "zarr"), stepDataset(tenx, "10x"), stepDataset(dicom, "dicom")]))._unsafeUnwrap();
        const paths = [
            zarr,
            `${zarr}/c/0/0`,
            `${zarr}-old/a`,
            `${tenx}/matrix.mtx.gz`,
            `${tenx}/README.md`,
            `${dicom}/1.dcm`,
            `${dicom}/I10`,
            `${dicom}/sub/1.dcm`,
            "data/inputs/raw.zarr/c/0",
        ];
        const origins = async (): Promise<unknown[]> =>
            (await queryArtifactOrigins(pool, owner.analysisId, paths))._unsafeUnwrap().sort((a, b) => (a.path < b.path ? -1 : 1));
        const members = [
            { path: zarr, runId: "r1", stepId: "s1", size: 10 },
            { path: `${zarr}/c/0/0`, runId: "r1", stepId: "s1", size: null },
            { path: `${tenx}/matrix.mtx.gz`, runId: "r2", stepId: "s2", size: null },
            { path: `${dicom}/1.dcm`, runId: "r3", stepId: "s3", size: null },
        ];

        expect(await origins()).toEqual(members);

        (await upsertStepOutputs(pool, owner, [stepOutput(`${tenx}/README.md`, {}, { runId: "r9", stepId: "s9" })]))._unsafeUnwrap();
        expect(await origins()).toEqual([...members.slice(0, 2), { path: `${tenx}/README.md`, runId: "r9", stepId: "s9", size: 10 }, ...members.slice(2)]);

        (await upsertStepOutputs(pool, owner, [stepDataset(dicom, "dicom", 3, true)]))._unsafeUnwrap();
        expect(await origins()).toEqual([
            ...members.slice(0, 2),
            { path: `${tenx}/README.md`, runId: "r9", stepId: "s9", size: 10 },
            ...members.slice(2),
            { path: `${dicom}/I10`, runId: "r3", stepId: "s3", size: null },
        ]);
    });

    it("keeps the slice name rule through successive DICOM output writes", async () => {
        const owner = analysis("slice-names");
        const path = "runs/r1/s1/output/series";
        for (const anySliceName of [true, false, true]) {
            (await upsertStepOutputs(pool, owner, [stepDataset(path, "dicom", 3, anySliceName)]))._unsafeUnwrap();
            const { rows } = await pool.query("SELECT any_slice_name FROM cortex_outputs WHERE analysis_id = $1 AND path = $2", [owner.analysisId, path]);
            expect(rows).toEqual([{ any_slice_name: anySliceName }]);
        }
    });
});

describe("the reads of the artifacts of an analysis", () => {
    const id = "reads-a";

    beforeAll(async () => {
        const owner = analysis(id);
        (
            await upsertStepOutputs(pool, owner, [
                stepOutput("runs/r1/s1/output/de.csv"),
                stepOutput("runs/r1/s1/figures/Volcano.PNG", { format: "png" }, { artifactType: "figure" }),
                stepOutput("runs/r1/s1/scripts/de.py", { format: "py" }, { artifactType: "script", template: { template: "tpl@1", label: "DE" } }),
                stepOutput("runs/r1/s1/output/summary.md", { format: "md" }, { role: "summary" }),
                stepOutput("runs/r2/s1/output/d.csv"),
            ])
        )._unsafeUnwrap();
        (
            await upsertSynthesisOutput(pool, owner, {
                path: "runs/r1/synthesis.json",
                sizeBytes: 5,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        (
            await upsertSessionOutput(pool, owner, sessionOutput("report-sessions/t-1/derived/by.csv", { by: "thread", threadId: "t-1", hash: "h" }))
        )._unsafeUnwrap();
        (await upsertStepOutputs(pool, analysis("reads-b"), [stepOutput("runs/r1/s1/output/de.csv")]))._unsafeUnwrap();
    });

    it("gives the page with the role and the owner of each item", async () => {
        const { querier, calls } = countingQuerier(pool);

        const page = (await queryArtifactPage(querier, id, PATH_SORT))._unsafeUnwrap();

        expect(calls()).toBe(1);
        expect(page.entries.map((entry) => [entry.path, entry.role, entry.ownerKind, entry.threadId, entry.fileType])).toEqual([
            ["report-sessions/t-1/derived/by.csv", "step_output", "thread", "t-1", null],
            ["runs/r1/s1/figures/Volcano.PNG", "step_output", "run", null, "figure"],
            ["runs/r1/s1/output/de.csv", "step_output", "run", null, "output"],
            ["runs/r1/s1/output/summary.md", "step_summary", "run", null, "output"],
            ["runs/r1/s1/scripts/de.py", "step_output", "run", null, "script"],
            ["runs/r1/synthesis.json", "synthesis", "run", null, null],
            ["runs/r2/s1/output/d.csv", "step_output", "run", null, "output"],
        ]);
        expect(page.total).toBe(7);
        expect(page.extensionCounts).toEqual([
            { extension: "csv", count: 3 },
            { extension: "json", count: 1 },
            { extension: "md", count: 1 },
            { extension: "png", count: 1 },
            { extension: "py", count: 1 },
        ]);
        expect(Date.parse(page.entries[0]?.createdAt ?? "")).toBeGreaterThan(0);
        expect(page.entries[0]?.createdAt.endsWith("Z")).toBe(true);
    });

    it("gives the dataset of each entry from the statement of the page", async () => {
        const owner = analysis("artifact-page-datasets");
        const out = "runs/r1/s1/output";
        (
            await upsertStepOutputs(pool, owner, [
                stepOutput(`${out}/de.csv`),
                stepDataset(`${out}/sc`, "10x", 3),
                stepOutput(`${out}/sc/README.md`),
                stepDataset(`${out}/cells.zarr`, "zarr", 40),
            ])
        )._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        const page = (await queryArtifactPage(querier, owner.analysisId, PATH_SORT))._unsafeUnwrap();
        const folder = (await queryArtifactPage(pool, owner.analysisId, { ...PATH_SORT, path: `${out}/sc` }))._unsafeUnwrap();

        expect(calls()).toBe(1);
        expect(page.entries.map((entry) => [entry.path, entry.dataset])).toEqual([
            [`${out}/cells.zarr`, { kind: "zarr", files: 40, sizeBytes: 10, otherFiles: false }],
            [`${out}/de.csv`, null],
            [`${out}/sc`, { kind: "10x", files: 3, sizeBytes: 10, otherFiles: true }],
            [`${out}/sc/README.md`, null],
        ]);
        expect(folder.entries.map((entry) => entry.dataset)).toEqual([{ kind: "10x", files: 3, sizeBytes: 10, otherFiles: true }]);
    });

    it("filters by the role, the run, and a part of the path where each character matches only itself", async () => {
        const outputs = (await queryArtifactPage(pool, id, { ...PATH_SORT, role: "step_output" }))._unsafeUnwrap();
        const run = (await queryArtifactPage(pool, id, { ...PATH_SORT, runId: "r1", q: "VOLCANO" }))._unsafeUnwrap();
        const wildcard = (await queryArtifactPage(pool, id, { ...PATH_SORT, q: "d_.csv" }))._unsafeUnwrap();

        expect(outputs.total).toBe(5);
        expect(run.entries.map((entry) => entry.path)).toEqual(["runs/r1/s1/figures/Volcano.PNG"]);
        expect(wildcard.total).toBe(0);
    });

    it("combines the run, step, type, extension, exact path, role, and text filters in one statement", async () => {
        const { querier, calls } = countingQuerier(pool);
        const path = "runs/r1/s1/figures/Volcano.PNG";
        const filter: ArtifactPageQuery = {
            ...PATH_SORT,
            runId: "r1",
            stepId: "s1",
            fileType: "figure",
            extensions: ["png"],
            role: "step_output",
            path,
            q: "VOLCANO",
        };
        const match = (await queryArtifactPage(querier, id, filter))._unsafeUnwrap();
        const otherCase = (await queryArtifactPage(querier, id, { ...filter, path: path.toLowerCase(), limit: 200 }))._unsafeUnwrap();
        const otherStep = (await queryArtifactPage(querier, id, { ...filter, stepId: "s2" }))._unsafeUnwrap();

        expect(match.entries.map((entry) => entry.path)).toEqual([path]);
        expect(match.extensionCounts).toEqual([{ extension: "png", count: 1 }]);
        expect(otherCase).toEqual({ entries: [], extensionCounts: [], total: 0, results: 0 });
        expect(otherStep).toEqual(otherCase);
        expect(calls()).toBe(3);
    });

    it("sends the counts by extension on one row of the page only", async () => {
        const carriesCounts: boolean[][] = [];
        const querier: Querier = {
            query: async (...args) => {
                const result = await pool.query(...args);
                carriesCounts.push(result.rows.map((row: { extension_counts: unknown }) => row.extension_counts !== null));
                return result;
            },
        };

        const page = (await queryArtifactPage(querier, id, { ...PATH_SORT, limit: 3 }))._unsafeUnwrap();

        expect(carriesCounts).toEqual([[true, false, false]]);
        expect(page.entries.map((entry) => entry.path)).toEqual([
            "report-sessions/t-1/derived/by.csv",
            "runs/r1/s1/figures/Volcano.PNG",
            "runs/r1/s1/output/de.csv",
        ]);
        expect(page.total).toBe(7);
        expect(page.extensionCounts).toEqual([
            { extension: "csv", count: 3 },
            { extension: "json", count: 1 },
            { extension: "md", count: 1 },
            { extension: "png", count: 1 },
            { extension: "py", count: 1 },
        ]);
    });

    it("sorts recent items by registration time and path, and counts extensions past the end", async () => {
        const owner = analysis("artifact-page-window");
        const paths = ["a.PNG", "b.svg", "z.tar.gz", ".env", "README", "notes."];
        (
            await upsertStepOutputs(
                pool,
                owner,
                paths.map((path) => stepOutput(path)),
            )
        )._unsafeUnwrap();
        await pool.query(
            `UPDATE cortex_outputs SET created_at = CASE
                 WHEN path = 'z.tar.gz' THEN '2026-12-03'::date
                 WHEN path IN ('a.PNG', 'b.svg') THEN '2026-12-02'::date
                 ELSE '2026-12-01'::date END
             WHERE analysis_id = $1`,
            [owner.analysisId],
        );
        const page = { ...PATH_SORT, sort: "recent" as const, extensions: [], limit: 2 };
        const first = (await queryArtifactPage(pool, owner.analysisId, page))._unsafeUnwrap();
        const second = (await queryArtifactPage(pool, owner.analysisId, { ...page, limit: 1, offset: 2 }))._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);
        const past = (await queryArtifactPage(querier, owner.analysisId, { ...page, offset: 8 }))._unsafeUnwrap();
        const figures = (await queryArtifactPage(pool, owner.analysisId, { ...PATH_SORT, extensions: ["png", "svg"] }))._unsafeUnwrap();

        expect(calls()).toBe(1);
        expect(first.entries.map((entry) => entry.path)).toEqual(["z.tar.gz", "a.PNG"]);
        expect(second.entries.map((entry) => entry.path)).toEqual(["b.svg"]);
        expect(past).toEqual({
            entries: [],
            total: paths.length,
            results: 5,
            extensionCounts: [
                { extension: "gz", count: 1 },
                { extension: "png", count: 1 },
                { extension: "svg", count: 1 },
                { extension: null, count: 3 },
            ],
        });
        expect(first.extensionCounts).toEqual(past.extensionCounts);
        expect(second.extensionCounts).toEqual(past.extensionCounts);
        expect(figures.entries.map((entry) => entry.path)).toEqual(["a.PNG", "b.svg"]);
        expect(figures.extensionCounts).toEqual([
            { extension: "png", count: 1 },
            { extension: "svg", count: 1 },
        ]);
    });

    it("gives the step outputs, most consequential first", async () => {
        const paths = (await queryStepArtifactPaths(pool, id, "r1", "s1", 10))._unsafeUnwrap();

        expect(paths.map((ref) => ref.path)).toEqual(["runs/r1/s1/output/de.csv", "runs/r1/s1/figures/Volcano.PNG", "runs/r1/s1/scripts/de.py"]);
    });

    it("gives the pin the items of the steps only", async () => {
        const pinned = (await queryAnalysisArtifacts(pool, id))._unsafeUnwrap();

        expect(pinned.map((ref) => ref.path)).toEqual([
            "runs/r1/s1/figures/Volcano.PNG",
            "runs/r1/s1/output/de.csv",
            "runs/r1/s1/output/summary.md",
            "runs/r1/s1/scripts/de.py",
            "runs/r2/s1/output/d.csv",
        ]);
        expect(pinned[1]).toEqual({ path: "runs/r1/s1/output/de.csv", hash: "sha256:h", fileType: "output" });
    });

    it("gives the pin no dataset of a step", async () => {
        const owner = analysis("pin-dataset");
        const file = "runs/r1/s1/output/de.csv";
        (await upsertStepOutputs(pool, owner, [stepOutput(file), stepDataset("runs/r1/s1/output/cells.zarr", "zarr")]))._unsafeUnwrap();

        const pinned = (await queryAnalysisArtifacts(pool, owner.analysisId))._unsafeUnwrap();

        expect(pinned.map((ref) => ref.path)).toEqual([file]);
    });

    describe("the list that a host serves", () => {
        const SYNTHESIS = "runs/r1/synthesis.json";

        it("has the synthesis of a run, in its own role, with the size that it has", async () => {
            const list = async (query: Partial<ArtifactPageQuery>) => (await queryArtifactPage(pool, id, { ...PATH_SORT, ...query }))._unsafeUnwrap().entries;

            expect(await list({ role: "synthesis" })).toMatchObject([
                { path: SYNTHESIS, role: "synthesis", ownerKind: "run", runId: "r1", stepId: null, threadId: null, fileKey: null, size: 5 },
            ]);
            expect((await list({ runId: "r1" })).map(({ path }) => path)).toContain(SYNTHESIS);
            expect((await list({ role: "step_output" })).map(({ path }) => path)).not.toContain(SYNTHESIS);
        });

        it.each([
            [undefined, { r1: 5, r2: 1 }],
            ["step_output", { r1: 3, r2: 1 }],
            ["step_summary", { r1: 1 }],
            ["synthesis", { r1: 1 }],
        ] as const)("counts each run by the rule of the total of the list, for the role %s", async (role, expected) => {
            const totalOf = async (runId: string) => (await queryArtifactPage(pool, id, { ...PATH_SORT, runId, role }))._unsafeUnwrap().total;
            const totals = [["r1", await totalOf("r1")] as const, ["r2", await totalOf("r2")] as const].filter(([, total]) => total > 0);

            const counts = (await countArtifactsByRuns(pool, id, ["r1", "r2", "r3"], role))._unsafeUnwrap();

            expect(Object.fromEntries(counts.map(({ runId, count }) => [runId, count]))).toEqual(expected);
            expect(Object.fromEntries(totals)).toEqual(expected);
        });

        it("gives the key of a stored file, and only the files below a folder", async () => {
            const owner = analysis("below-a-folder");
            const at = (name: string) => `runs/r1/s1/output/${name}`;
            const paths = ["cells/a.csv", "cells/deep/b.csv", "cells", "cells.csv", "cells_x/c.csv", "Cells/d.csv", "c%lls/e.csv"].map(at);
            (
                await upsertStepOutputs(
                    pool,
                    owner,
                    paths.map((path) => stepOutput(path)),
                )
            )._unsafeUnwrap();
            await pool.query("UPDATE cortex_outputs SET file_key = 'key-a' WHERE analysis_id = $1 AND path = $2", [owner.analysisId, at("cells/a.csv")]);
            const below = async (under: string) => (await queryArtifactPage(pool, owner.analysisId, { ...PATH_SORT, under }))._unsafeUnwrap();

            const cells = await below(at("cells"));
            expect(cells.entries.map(({ path, fileKey }) => [path, fileKey])).toEqual([
                [at("cells/a.csv"), "key-a"],
                [at("cells/deep/b.csv"), null],
            ]);
            expect(cells.total).toBe(2);
            expect((await below(at("c%lls"))).entries.map(({ path }) => path)).toEqual([at("c%lls/e.csv")]);
            expect((await below(at("cells.csv"))).entries).toEqual([]);
        });

        it("gives the size with the origin of a path, and none for a member of a dataset", async () => {
            const owner = analysis("origin-size");
            const zarr = "runs/r1/s1/output/cells.zarr";
            const file = "runs/r1/s1/output/de.csv";
            (await upsertStepOutputs(pool, owner, [stepOutput(file), stepDataset(zarr, "zarr")]))._unsafeUnwrap();
            await pool.query("UPDATE cortex_outputs SET size_bytes = 42 WHERE analysis_id = $1", [owner.analysisId]);

            const origins = (await queryArtifactOrigins(pool, owner.analysisId, [file, zarr, `${zarr}/zarr.json`]))._unsafeUnwrap();
            expect(new Map(origins.map(({ path, size }) => [path, size]))).toEqual(
                new Map([
                    [file, 42],
                    [zarr, 42],
                    [`${zarr}/zarr.json`, null],
                ]),
            );
            expect((await queryArtifactOrigins(pool, id, [SYNTHESIS]))._unsafeUnwrap()).toMatchObject([{ path: SYNTHESIS, runId: "r1", stepId: null }]);
        });

        it("asks nothing about a text that is no path of a file, and still answers for the others", async () => {
            const { querier, calls } = countingQuerier(pool);
            const owner = analysis("origin-no-path");
            const zarr = "runs/r1/s1/output/cells.zarr";
            (await upsertStepOutputs(pool, owner, [stepDataset(zarr, "zarr")]))._unsafeUnwrap();
            const noPaths = [`${zarr}/`, `${zarr}/../de.csv`, `${zarr}//a`, "a\u0000b", "a/".repeat(1000) + "a"];

            expect((await queryArtifactOrigins(querier, owner.analysisId, noPaths))._unsafeUnwrap()).toEqual([]);
            expect(calls()).toBe(0);
            expect((await queryArtifactOrigins(querier, owner.analysisId, [...noPaths, zarr]))._unsafeUnwrap().map(({ path }) => path)).toEqual([zarr]);
        });

        it("gives no size for a synthesis whose size nobody recorded", async () => {
            const owner = analysis("origin-no-size");
            (
                await upsertSynthesisOutput(pool, owner, {
                    path: SYNTHESIS,
                    sizeBytes: 5,
                    format: "json",
                    columns: null,
                    origin: { by: "run", runId: "r1", role: "synthesis" },
                })
            )._unsafeUnwrap();
            await pool.query("UPDATE cortex_outputs SET size_bytes = NULL WHERE analysis_id = $1", [owner.analysisId]);

            const origins = (await queryArtifactOrigins(pool, owner.analysisId, [SYNTHESIS]))._unsafeUnwrap();

            expect(origins).toEqual([{ path: SYNTHESIS, runId: "r1", stepId: null, size: null }]);
        });
    });

    it("gives the origins, the counts of the runs, the summaries, the templates, and the paths of runs", async () => {
        const origins = (await queryArtifactOrigins(pool, id, ["runs/r1/s1/output/de.csv", "runs/r1/synthesis.json", "data/inputs/f1/counts.csv", "no"]))
            ._unsafeUnwrap()
            .sort((a, b) => (a.path < b.path ? -1 : 1));
        const counts = (await countArtifactsByRuns(pool, id, ["r1", "r2", "r3"], "step_output"))._unsafeUnwrap().sort((a, b) => (a.runId < b.runId ? -1 : 1));
        const summaries = (await queryStepSummaryPaths(pool, id, "r1"))._unsafeUnwrap();
        const templates = (await queryStepTemplateArtifacts(pool, id, "r1", "s1"))._unsafeUnwrap();
        const ofRuns = (
            await pathsOfRuns(pool, id, [
                { runId: "r1", stepId: null },
                { runId: "r2", stepId: "s9" },
            ])
        )._unsafeUnwrap();
        const ofStep = (await pathsOfRuns(pool, id, [{ runId: "r2", stepId: "s1" }]))._unsafeUnwrap();

        expect(origins).toEqual([
            { path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", size: 10 },
            { path: "runs/r1/synthesis.json", runId: "r1", stepId: null, size: 5 },
        ]);
        expect(counts).toEqual([
            { runId: "r1", count: 3, results: 2 },
            { runId: "r2", count: 1, results: 1 },
        ]);
        expect([...summaries]).toEqual([["s1", "runs/r1/s1/output/summary.md"]]);
        expect(templates).toEqual([{ path: "runs/r1/s1/scripts/de.py", template: { template: "tpl@1", label: "DE" } }]);
        expect(ofRuns.sort()).toEqual([
            "runs/r1/s1/figures/Volcano.PNG",
            "runs/r1/s1/output/de.csv",
            "runs/r1/s1/output/summary.md",
            "runs/r1/s1/scripts/de.py",
            "runs/r1/synthesis.json",
        ]);
        expect(ofStep).toEqual(["runs/r2/s1/output/d.csv"]);
    });

    it("counts a repeated run once, also when the repeats are more than a page apart", async () => {
        const others = Array.from({ length: ITEM_PAGE_ROWS }, (_, index) => `absent-${index}`);

        const counts = (await countArtifactsByRuns(pool, id, ["r1", ...others, "r1"], "step_output"))._unsafeUnwrap();

        expect(counts).toEqual([{ runId: "r1", count: 3, results: 2 }]);
    });

    it("gives a driver failure as an err", async () => {
        const broken = { query: () => Promise.reject(new Error("down")) };

        expect((await queryArtifactPage(broken, id, PATH_SORT))._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "outputs.queryArtifactPage" });
        expect((await queryArtifactOrigins(broken, id, ["a.csv"]))._unsafeUnwrapErr()).toMatchObject({
            type: "query_failed",
            op: "outputs.queryArtifactOrigins",
        });
        expect((await countArtifactsByRuns(broken, id, ["r1"], undefined))._unsafeUnwrapErr()).toMatchObject({
            type: "query_failed",
            op: "outputs.countArtifactsByRuns",
        });
        expect((await queryAnalysisArtifacts(broken, id))._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "outputs.queryAnalysisArtifacts" });
        expect((await upsertStepOutputs(broken, analysis(id), [stepOutput("runs/r1/s1/output/z.csv")]))._unsafeUnwrapErr()).toMatchObject({
            type: "mutation_failed",
        });
    });

    it("reads origins and run counts in one statement each and skips empty inputs", async () => {
        const { querier, calls } = countingQuerier(pool);
        const paths = Array.from({ length: 200 }, (_, index) => `unknown-${index}.csv`);
        const runs = Array.from({ length: 20 }, (_, index) => `r${index + 10}`);
        expect((await queryArtifactOrigins(querier, id, []))._unsafeUnwrap()).toEqual([]);
        expect((await countArtifactsByRuns(querier, id, [], undefined))._unsafeUnwrap()).toEqual([]);
        expect(calls()).toBe(0);

        expect((await queryArtifactOrigins(querier, id, [...paths, "runs/r1/s1/output/de.csv"]))._unsafeUnwrap()).toEqual([
            { path: "runs/r1/s1/output/de.csv", runId: "r1", stepId: "s1", size: 10 },
        ]);
        expect(calls()).toBe(1);
        expect((await countArtifactsByRuns(querier, id, [...runs, "r1"], "step_output"))._unsafeUnwrap()).toEqual([{ runId: "r1", count: 3, results: 2 }]);
        expect(calls()).toBe(2);
    });
});

describe("the target of a link", () => {
    const work = "runs/r1/s1/work";
    const results = `${work}/results.csv`;
    const latest = `${work}/latest.csv`;
    const targets = async (analysisId: string): Promise<unknown[]> =>
        (await queryArtifactPage(pool, analysisId, PATH_SORT))._unsafeUnwrap().entries.map((entry) => [entry.path, entry.linkTarget]);

    it("gives the target of a link in the page of the files, and none for each other item", async () => {
        const owner = analysis("link-page");
        (await upsertStepOutputs(pool, owner, [stepOutput(latest, {}, { linkTarget: results }), stepOutput(results)]))._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, sessionOutput("conversation-sessions/t1/x.csv")))._unsafeUnwrap();

        expect(await targets(owner.analysisId)).toEqual([
            ["conversation-sessions/t1/x.csv", null],
            [latest, results],
            [results, null],
        ]);
    });

    it("replaces the target at a new registration, and drops it when the path is a file again", async () => {
        const owner = analysis("link-again");
        const step = { runId: "r1", stepId: "s1" };
        const register = async (linkTarget: string | null): Promise<unknown[]> => {
            (await replaceStepOutputs(pool, owner, step, [stepOutput(latest, {}, { linkTarget })]))._unsafeUnwrap();
            return targets(owner.analysisId);
        };

        expect(await register(results)).toEqual([[latest, results]]);
        expect(await register(`${work}/other.csv`)).toEqual([[latest, `${work}/other.csv`]]);
        expect(await register(null)).toEqual([[latest, null]]);
    });
});

describe("the hashes of the stored files", () => {
    const out = "runs/r1/s1/output";
    const de = `${out}/de.csv`;
    const stored = async (analysisId: string, files: readonly StoredFile[]): Promise<number> =>
        (await recordStoredFiles(pool, { analysisId, indexRootId: "hash-drive", folder: "" }, files))._unsafeUnwrap();
    const read = async (analysisId: string, path: string, version: string): Promise<unknown[]> =>
        (await readHashesOfStored(pool, [{ analysisId, path, version }]))._unsafeUnwrap();

    beforeAll(async () => {
        (await upsertStepOutputs(pool, analysis("hash-a"), [stepOutput(de, {}, { hash: "sha256:a" }), stepOutput(`${out}/unstored.csv`)]))._unsafeUnwrap();
        (await upsertStepOutputs(pool, analysis("hash-b"), [stepOutput(de, {}, { hash: "sha256:b" })]))._unsafeUnwrap();
        (await upsertStepOutputs(pool, analysis("hash-a"), [stepDataset(`${out}/cells.zarr`, "zarr")]))._unsafeUnwrap();
        (
            await upsertSynthesisOutput(pool, analysis("hash-a"), {
                path: "runs/r1/synthesis.json",
                sizeBytes: 5,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        await stored("hash-a", [
            { path: de, version: "va", sizeBytes: 10, fileKey: null },
            { path: `${out}/cells.zarr/zarr.json`, version: "vz", sizeBytes: 10, fileKey: "key-zarr" },
            { path: "runs/r1/synthesis.json", version: "vs", sizeBytes: 5, fileKey: null },
        ]);
        await stored("hash-b", [{ path: de, version: "vb", sizeBytes: 10, fileKey: null }]);
    });

    it("gives the hash of a file whose item holds the asked stored version", async () => {
        expect(await read("hash-a", de, "va")).toEqual([{ analysisId: "hash-a", path: de, hash: "sha256:a" }]);
    });

    it("gives nothing for another version", async () => {
        expect(await read("hash-a", de, "v-other")).toEqual([]);
    });

    it("gives nothing for an item with no stored version", async () => {
        expect(await read("hash-a", `${out}/unstored.csv`, "va")).toEqual([]);
    });

    it("gives nothing for a dataset, a member of it, or an item with no hash", async () => {
        const { rows } = await pool.query(
            "SELECT path, file_key, stored_version FROM cortex_outputs WHERE analysis_id = 'hash-a' AND (file_key = 'key-zarr' OR stored_version = 'vs') ORDER BY path",
        );
        expect(rows).toEqual([
            { path: `${out}/cells.zarr`, file_key: "key-zarr", stored_version: null },
            { path: "runs/r1/synthesis.json", file_key: null, stored_version: "vs" },
        ]);

        expect(await read("hash-a", `${out}/cells.zarr`, "vz")).toEqual([]);
        expect(await read("hash-a", `${out}/cells.zarr/c/0/0`, "vz")).toEqual([]);
        expect(await read("hash-a", "runs/r1/synthesis.json", "vs")).toEqual([]);
    });

    it("gives nothing for an item with an empty hash", async () => {
        const path = `${out}/empty-hash.csv`;
        (await upsertStepOutputs(pool, analysis("hash-a"), [stepOutput(path, {}, { hash: "" })]))._unsafeUnwrap();
        expect(await stored("hash-a", [{ path, version: "ve", sizeBytes: 10, fileKey: null }])).toBe(1);

        expect(await read("hash-a", path, "ve")).toEqual([]);
    });

    it("keeps the analyses that have the same path apart", async () => {
        const found = (
            await readHashesOfStored(pool, [
                { analysisId: "hash-b", path: de, version: "va" },
                { analysisId: "hash-b", path: de, version: "vb" },
            ])
        )._unsafeUnwrap();

        expect(found).toEqual([{ analysisId: "hash-b", path: de, hash: "sha256:b" }]);
    });

    it("sends one statement for each page, asks a repeated file once, and sends none for no file", async () => {
        const items = Array.from({ length: ITEM_PAGE_ROWS + 1 }, (_, i) => stepOutput(`${out}/f${i}.csv`, {}, { hash: `sha256:${i}` }));
        (await upsertStepOutputs(pool, analysis("hash-pages"), items))._unsafeUnwrap();
        await stored(
            "hash-pages",
            items.map((item) => ({ path: item.path, version: "v1", sizeBytes: 10, fileKey: null })),
        );
        const files = items.map((item) => ({ analysisId: "hash-pages", path: item.path, version: "v1" }));
        const { querier, calls } = countingQuerier(pool);

        expect((await readHashesOfStored(querier, []))._unsafeUnwrap()).toEqual([]);
        expect(calls()).toBe(0);
        const found = (
            await readHashesOfStored(querier, [...files, ...files.slice(0, 2), { analysisId: "hash-pages", path: "a\u0000b", version: "v1" }])
        )._unsafeUnwrap();

        expect(calls()).toBe(2);
        expect(found.map((row) => row.hash).sort()).toEqual(items.map((_, i) => `sha256:${i}`).sort());
    });
});
describe("output facts and ownership", () => {
    it("recognizes analyses that have a record", async () => {
        const owner = analysis("known-output-owner");
        (await upsertStepOutputs(pool, owner, [stepOutput("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        (await setAnalysisProject(pool, "known-empty-owner", owner.projectId))._unsafeUnwrap();

        const known = (await knownAnalyses(pool, [owner.analysisId, "missing-owner", "known-empty-owner"]))._unsafeUnwrap();
        expect(known).toEqual(new Set([owner.analysisId, "known-empty-owner"]));
    });

    it("keeps the last facts of a repeated path and cleans header and title text", async () => {
        const owner = analysis("clean-facts");
        const path = "runs/r1/s1/output/a.csv";
        const dirty = "a\u0000b\u202ec\u0007d\u2028e\ufefff\ud800g\u2066h";
        const repeated = stepOutput(path, { format: dirty, columns: [dirty, "\u0000", "padj"] }, { stepTitle: dirty });

        expect((await upsertStepOutputs(pool, owner, [stepOutput(path), repeated]))._unsafeUnwrap()).toEqual({ written: 1, refused: 0 });
        expect(await rowsOf(owner.analysisId)).toMatchObject([{ path, format: "abcdefgh", step_title: "abcdefgh", columns: ["abcdefgh", "padj"] }]);
    });

    it("sets the groups of the items of one step, and leaves each other item", async () => {
        const owner = analysis("step-groups");
        (await upsertStepOutputs(pool, owner, [stepOutput("runs/r1/s1/a"), stepOutput("runs/r1/s1/b"), stepOutput("runs/r2/s1/c")]))._unsafeUnwrap();
        (await setOutputGroups(pool, owner.analysisId, { runId: "r2", stepId: "s1" }, [{ path: "runs/r2/s1/c", key: "other" }]))._unsafeUnwrap();

        (await setOutputGroups(pool, owner.analysisId, { runId: "r1", stepId: "s1" }, [{ path: "runs/r1/s1/a", key: "g" }]))._unsafeUnwrap();

        expect((await rowsOf("step-groups")).map((row) => row.group_key)).toEqual(["g", null, "other"]);
    });

    it("moves an analysis, and writes nothing when the record names the project", async () => {
        expect((await setAnalysisProject(pool, "move-a", "p1"))._unsafeUnwrap()).toBe(true);
        const before = await pool.query("SELECT xmin::text AS xmin, project_id FROM cortex_analysis_projects WHERE analysis_id = 'move-a'");

        expect((await setAnalysisProject(pool, "move-a", "p1"))._unsafeUnwrap()).toBe(false);
        expect((await pool.query("SELECT xmin::text AS xmin, project_id FROM cortex_analysis_projects WHERE analysis_id = 'move-a'")).rows).toEqual(
            before.rows,
        );
        expect((await setAnalysisProject(pool, "move-a", "p2"))._unsafeUnwrap()).toBe(true);
    });

    it("gives null for an analysis with no record, then its project after the first record and after a move", async () => {
        (await setAnalysisProject(pool, "project-of-other", "p9"))._unsafeUnwrap();
        expect((await getAnalysisProject(pool, "project-of-a"))._unsafeUnwrap()).toBeNull();

        (await setAnalysisProject(pool, "project-of-a", "p1"))._unsafeUnwrap();
        expect((await getAnalysisProject(pool, "project-of-a"))._unsafeUnwrap()).toBe("p1");

        (await setAnalysisProject(pool, "project-of-a", "p2"))._unsafeUnwrap();
        expect((await getAnalysisProject(pool, "project-of-a"))._unsafeUnwrap()).toBe("p2");
        expect((await getAnalysisProject(pool, "project-of-other"))._unsafeUnwrap()).toBe("p9");
    });
});

describe("the results of an analysis", () => {
    const out = "runs/r1/s1/output";

    /** Each entry of the list, read in pages of two, with the `results` that each page gives. */
    async function listOf(analysisId: string, query: Partial<ArtifactPageQuery> = {}) {
        const read = async (offset: number) => (await queryArtifactPage(pool, analysisId, { ...PATH_SORT, ...query, limit: 2, offset }))._unsafeUnwrap();
        const first = await read(0);
        const entries = [...first.entries];
        const results = [first.results];
        for (let offset = 2; offset < first.total; offset += 2) {
            const page = await read(offset);
            entries.push(...page.entries);
            results.push(page.results);
        }
        return { entries, results, total: first.total };
    }

    /** The paths of the list by `isResult`. It also makes sure that `results` of each page is the count of them. */
    async function splitOf(analysisId: string): Promise<{ results: string[]; others: string[] }> {
        const list = await listOf(analysisId);
        expect(list.entries.filter((entry) => typeof entry.isResult !== "boolean")).toEqual([]);
        const results = list.entries.filter((entry) => entry.isResult).map((entry) => entry.path);
        expect(new Set(list.results)).toEqual(new Set([results.length]));
        return {
            results: results.sort(),
            others: list.entries
                .filter((entry) => !entry.isResult)
                .map((entry) => entry.path)
                .sort(),
        };
    }

    type NewLink = { relation: "file" | "deliverable" | "supersedes"; target: string };

    async function nameInFinding(analysisId: string, links: readonly NewLink[]): Promise<void> {
        await addEntry(analysisId, `finding-${analysisId}`, "finding", links);
    }

    async function addEntry(analysisId: string, entryId: string, type: "finding" | "caveat", links: readonly NewLink[]): Promise<void> {
        const appended = await appendAnalysisEntries(pool, {
            analysisId,
            entries: [
                {
                    id: entryId,
                    type,
                    text: "The file holds the result.",
                    confidence: "medium",
                    origin: "synthesis",
                    author: { kind: "agent", id: "fold" },
                    links,
                },
            ],
        });
        expect(appended._unsafeUnwrap().kind).toBe("ok");
    }

    it("tells a result from a script, a log, and a working file by the name", async () => {
        const owner = analysis("results-names");
        const results = ["report.html", "de.csv", "plot.png", "README"].map((name) => `${out}/${name}`);
        const others = ["a.py", "b.R", "c.ipynb", "d.Rmd", "e.log", "f.json", "g.txt", "h.qmd", "i.yaml", "Makefile", "nextflow.config"].map(
            (name) => `${out}/${name}`,
        );
        (
            await upsertStepOutputs(
                pool,
                owner,
                [...results, ...others].map((path) => stepOutput(path)),
            )
        )._unsafeUnwrap();

        expect(await splitOf(owner.analysisId)).toEqual({ results: results.sort(), others: others.sort() });
    });

    it("takes no script and no derived file of a session", async () => {
        const owner = analysis("results-sessions");
        const others = ["conversation-sessions/t1", "report-sessions/t2"].flatMap((session) => [
            `${session}/scripts/plot.py`,
            `${session}/scripts/table.csv`,
            `${session}/derived/table.csv`,
            `${session}/derived/deep/table.csv`,
        ]);
        const results = [
            "exports/table.csv",
            "conversation-sessions/t1/table.csv",
            "conversation-sessions/t1/derived.csv",
            "conversation-sessions/t1/deep/derived/table.csv",
            "runs/r1/s1/derived/table.csv",
        ];
        for (const path of [...others, ...results]) (await upsertSessionOutput(pool, owner, sessionOutput(path)))._unsafeUnwrap();

        expect(await splitOf(owner.analysisId)).toEqual({ results: results.sort(), others: others.sort() });
    });

    it("takes each folder dataset, whatever its name", async () => {
        const owner = analysis("results-datasets");
        const datasets = [stepDataset(`${out}/cells.zarr`, "zarr"), stepDataset(`${out}/matrix.json`, "10x"), stepDataset(`${out}/series.log`, "dicom")];
        (await upsertStepOutputs(pool, owner, datasets))._unsafeUnwrap();

        expect(await splitOf(owner.analysisId)).toEqual({ results: datasets.map((dataset) => dataset.path).sort(), others: [] });
    });

    it("takes a file that a finding of the same analysis names, and not one that a finding of another analysis names", async () => {
        const owner = analysis("results-findings");
        const other = analysis("results-findings-other");
        const named = `${out}/named.json`;
        const namedScript = "conversation-sessions/t1/scripts/final.py";
        const namedElsewhere = `${out}/elsewhere.json`;
        (await upsertStepOutputs(pool, owner, [stepOutput(named), stepOutput(namedElsewhere)]))._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, sessionOutput(namedScript)))._unsafeUnwrap();
        await nameInFinding(owner.analysisId, [
            { relation: "file", target: named },
            { relation: "file", target: namedScript },
        ]);
        await nameInFinding(other.analysisId, [{ relation: "file", target: namedElsewhere }]);

        expect(await splitOf(owner.analysisId)).toEqual({ results: [namedScript, named].sort(), others: [namedElsewhere] });
    });

    it("takes no script and no log from a deliverable link of a finding", async () => {
        const owner = analysis("results-deliverables");
        const table = `${out}/de.csv`;
        const script = `${out}/de.R`;
        const log = `${out}/run.log`;
        (await upsertStepOutputs(pool, owner, [stepOutput(table), stepOutput(script), stepOutput(log)]))._unsafeUnwrap();
        await nameInFinding(
            owner.analysisId,
            [table, script, log].map((target) => ({ relation: "deliverable" as const, target })),
        );

        expect(await splitOf(owner.analysisId)).toEqual({ results: [table], others: [script, log].sort() });
    });

    it("takes a file only from a link of a finding, also of a finding that a later one supersedes", async () => {
        const owner = analysis("results-entry-types");
        const ofCaveat = `${out}/of-caveat.json`;
        const ofOldFinding = `${out}/of-old-finding.json`;
        const ofBoth = `${out}/of-both.json`;
        (await upsertStepOutputs(pool, owner, [stepOutput(ofCaveat), stepOutput(ofOldFinding), stepOutput(ofBoth)]))._unsafeUnwrap();
        await addEntry(owner.analysisId, "caveat-entry-types", "caveat", [
            { relation: "file", target: ofCaveat },
            { relation: "file", target: ofBoth },
        ]);
        await addEntry(owner.analysisId, "old-finding-entry-types", "finding", [
            { relation: "file", target: ofOldFinding },
            { relation: "file", target: ofBoth },
        ]);
        await addEntry(owner.analysisId, "new-finding-entry-types", "finding", [
            { relation: "supersedes", target: "old-finding-entry-types" },
            { relation: "file", target: ofBoth },
        ]);

        expect(await splitOf(owner.analysisId)).toEqual({ results: [ofBoth, ofOldFinding], others: [ofCaveat] });
    });

    it("counts the results of the filtered rows, and the results of each run", async () => {
        const owner = analysis("results-filters");
        const named = "runs/r1/s1/output/named.log";
        (
            await upsertStepOutputs(pool, owner, [
                stepOutput("runs/r1/s1/output/de.csv"),
                stepOutput("runs/r1/s1/output/summary.md", {}, { role: "summary" }),
                stepOutput("runs/r1/s1/scripts/de.py"),
                stepOutput(named),
                stepOutput("runs/r2/s1/scripts/a.py"),
                stepOutput("runs/r2/s1/scripts/b.sh"),
                stepOutput("runs/r3/s1/output/c.csv"),
            ])
        )._unsafeUnwrap();
        await nameInFinding(owner.analysisId, [{ relation: "file", target: named }]);

        const filters: [Partial<ArtifactPageQuery>, number, number][] = [
            [{}, 7, 4],
            [{ role: "step_output" }, 6, 3],
            [{ runId: "r1" }, 4, 3],
            [{ runId: "r2" }, 2, 0],
            [{ extensions: ["log", "py"] }, 3, 1],
            [{ q: "OUTPUT/" }, 4, 4],
        ];
        for (const [filter, total, results] of filters) {
            const list = await listOf(owner.analysisId, filter);
            expect({
                filter,
                total: list.total,
                results: [...new Set(list.results)],
                flagged: list.entries.filter((entry) => entry.isResult).length,
            }).toEqual({ filter, total, results: [results], flagged: results });
        }
        const counts = (await countArtifactsByRuns(pool, owner.analysisId, ["r1", "r2", "r3"], "step_output"))._unsafeUnwrap();
        expect(counts.sort((a, b) => (a.runId < b.runId ? -1 : 1))).toEqual([
            { runId: "r1", count: 3, results: 2 },
            { runId: "r2", count: 2, results: 0 },
            { runId: "r3", count: 1, results: 1 },
        ]);
    });
});

type PlanNode = { "Node Type": string; "Index Name"?: string; Plans?: PlanNode[] };

function nodesOf(node: PlanNode): PlanNode[] {
    return [node, ...(node.Plans ?? []).flatMap(nodesOf)];
}

describe("the plans of the reads of one analysis beside 50,000 items of another one", () => {
    let planPool: Pool;
    let dropPlanPool: () => Promise<void>;
    const statements: { text: string; values: unknown[] }[] = [];

    beforeAll(async () => {
        const rig = await setupDbosForTests("outputs_plans");
        planPool = rig.pool;
        dropPlanPool = () => rig.drop();
        await planPool.query(
            `INSERT INTO cortex_outputs (analysis_id, path, origin, size_bytes, format, shape, hash, run_id, step_id, step_title, role, artifact_type)
             SELECT 'big', 'runs/r' || (n % 50) || '/s1/output/f' || n, 'step', 1, NULL, 'file', 'h', 'r' || (n % 50), 's1', 't', 'output', 'output'
             FROM generate_series(1, 50000) AS n`,
        );
        const owner = analysis("small");
        (await upsertStepOutputs(planPool, owner, [stepOutput("runs/r1/s1/output/a.csv")]))._unsafeUnwrap();
        (await upsertSessionOutput(planPool, owner, sessionOutput("report-sessions/t-1/a")))._unsafeUnwrap();
        await planPool.query("ANALYZE cortex_outputs");

        const querier: Querier = {
            query: (...args) => {
                const [config, values] = args;
                // A copy, because a read can add values to its array after it sends a statement.
                const params: readonly unknown[] = (typeof config === "string" ? values : config.values) ?? [];
                statements.push({ text: typeof config === "string" ? config : config.text, values: [...params] });
                return planPool.query(...args);
            },
        };
        (await queryArtifactPage(querier, "small", PATH_SORT))._unsafeUnwrap();
        (await queryArtifactPage(querier, "small", { ...PATH_SORT, under: "runs/r1/s1/output" }))._unsafeUnwrap();
        (await queryArtifactPage(querier, "small", { ...PATH_SORT, role: "step_output" }))._unsafeUnwrap();
        (await queryStepArtifactPaths(querier, "small", "r1", "s1", 10))._unsafeUnwrap();
        (await queryAnalysisArtifacts(querier, "small"))._unsafeUnwrap();
        (await queryArtifactOrigins(querier, "small", ["runs/r1/s1/output/a.csv"]))._unsafeUnwrap();
        (await countArtifactsByRuns(querier, "small", ["r1"], undefined))._unsafeUnwrap();
        (await countArtifactsByRuns(querier, "small", ["r1"], "step_output"))._unsafeUnwrap();
        (await queryStepSummaryPaths(querier, "small", "r1"))._unsafeUnwrap();
        (await queryStepTemplateArtifacts(querier, "small", "r1", "s1"))._unsafeUnwrap();
        (await pathsOfRuns(querier, "small", [{ runId: "r1", stepId: null }]))._unsafeUnwrap();
        (await setArtifactIds(querier, "small", [{ path: "runs/r1/s1/output/a.csv", artifactId: "art-small" }]))._unsafeUnwrap();
        (await readHashesOfStored(querier, [{ analysisId: "small", path: "runs/r1/s1/output/a.csv", version: "v1" }]))._unsafeUnwrap();
    });

    afterAll(async () => {
        await dropPlanPool();
    });

    it("reads no row of the other analysis", async () => {
        expect(statements.length).toBe(13);
        for (const statement of statements) {
            const { rows } = await planPool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (FORMAT JSON) ${statement.text}`, statement.values);
            const plan = rows[0]?.["QUERY PLAN"][0].Plan;
            const nodes = plan === undefined ? [] : nodesOf(plan);
            expect({ text: statement.text, seq: nodes.filter((node) => node["Node Type"] === "Seq Scan").length }).toEqual({ text: statement.text, seq: 0 });
            expect(nodes.some((node) => node["Index Name"] !== undefined)).toBe(true);
        }
    });
});
describe("the keys of stored outputs", () => {
    it("keeps the key of each stored file, also of a synthesis, and a null key removes none", async () => {
        const owner = analysis("key-stored");
        const place = { analysisId: owner.analysisId, indexRootId: "drive", folder: "" };
        const paths = ["runs/r1/s1/output/a.csv", "runs/r1/synthesis.json", "out.csv"] as const;
        (await upsertStepOutputs(pool, owner, [stepOutput(paths[0])]))._unsafeUnwrap();
        (
            await upsertSynthesisOutput(pool, owner, {
                path: paths[1],
                sizeBytes: 10,
                format: "json",
                columns: null,
                origin: { by: "run", runId: "r1", role: "synthesis" },
            })
        )._unsafeUnwrap();
        (await upsertSessionOutput(pool, owner, sessionOutput(paths[2])))._unsafeUnwrap();
        const files = (fileKey: string | null) => paths.map((path) => ({ path, version: "s1", sizeBytes: path === "out.csv" ? 3 : 10, fileKey }));

        expect((await recordStoredFiles(pool, place, files(null)))._unsafeUnwrap()).toBe(3);
        expect((await recordStoredFiles(pool, place, files("k")))._unsafeUnwrap()).toBe(3);
        expect((await recordStoredFiles(pool, place, files(null)))._unsafeUnwrap()).toBe(0);
        expect((await recordStoredFiles(pool, place, files("k")))._unsafeUnwrap()).toBe(0);

        expect((await rowsOf("key-stored")).map((row) => row.file_key)).toEqual(["k", "k", "k"]);
    });
});
