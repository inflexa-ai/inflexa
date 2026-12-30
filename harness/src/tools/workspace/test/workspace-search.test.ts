/**
 * `workspace_search` over the items and the notes, within the view of the session: the reach of the view, the match by
 * words first, the ask of the port for the analyses of the hits, the drop of each hit whose analysis the view does not name,
 * one hit for an output and its copy in a drive, the marker of a hit of another analysis, and the hit shape.
 */

import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { setupDbosForTests } from "../../../__tests__/setup/dbos.js";
import { makeToolCallValue } from "../../../loop/tool-value.js";
import { createCapturingLogger, silentLogger } from "../../../__tests__/setup/logger.js";
import type { AgentSession, Scope } from "../../../auth/types.js";
import { presentFirst } from "../../../lib/present.js";
import type { EmbeddingProvider } from "../../../providers/types.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import type { FileNote } from "../../../contracts/file-notes.js";
import { replaceProfileNotes, setOutputGroups, upsertStepNotes, type NoteWrite, type ProfileNote } from "../../../state/file-notes.js";
import type { FileHitType } from "../../../state/file-search.js";
import { upsertListedFiles, type ListedFile } from "../../../state/listed-files.js";
import { writeDownloads } from "../../../state/downloads.js";
import { recordStoredFiles, setAnalysisProject, upsertStepOutputs, type OutputOf } from "../../../state/outputs.js";
import type { OutputFolder, ProjectView, ProjectViewAsk, ReaderSession } from "../../../workspace/project-view.js";
import { createReadAccess } from "../../../workspace/read-access.js";
import type { ToolContext } from "../../define-tool.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createWorkspaceSearchTool, type WorkspaceSearchHit, type WorkspaceSearchOpts } from "../workspace-search.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

let pool: Pool;
let drop: () => Promise<void>;
let dropWorkflow: () => Promise<unknown> = () => Promise.resolve();

beforeEach(async () => {
    const rig = await setupDbosForTests("workspace-search");
    pool = rig.pool;
    drop = () => rig.drop();
    // The items of an index root reference its profile row.
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('src1', 'pending'), ('src2', 'pending')");
});

afterEach(async () => {
    await dropWorkflow();
    dropWorkflow = () => Promise.resolve();
    await drop();
});

/** The analyses of each project, with their names, as the embedder holds them. */
const PROJECTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    P: { A: "Own analysis", B: "Cohort ‮B", C: "Cohort C" },
    Q: { D: "Other project", E: "Moved into Q" },
};

/** The view that the port gives a test: the listed siblings, the index roots, and the output place of each analysis. */
type ViewOf = {
    readonly listed?: readonly string[];
    readonly indexRoots?: readonly string[];
    readonly protectedRoots?: readonly string[];
    readonly outputs?: Readonly<Record<string, OutputFolder>>;
};

/**
 * The port of an embedder: it lists the siblings of the test, and it names each asked analysis of the project of the
 * session. An analysis that left the project is never named.
 */
function portOf(viewOf: ViewOf, asks: ProjectViewAsk[] = []) {
    return (session: ReaderSession, ask?: ProjectViewAsk): Promise<ProjectView> => {
        if (ask !== undefined) asks.push(ask);
        const scope = session.scope;
        if (scope.kind === "index_root") {
            return Promise.resolve({
                project: {
                    indexRoots: [
                        { indexRootId: scope.indexRootId, name: scope.indexRootId, root: { hostPath: `/index-roots/${scope.indexRootId}` }, protected: false },
                    ],
                },
                output: null,
                outputsProtected: false,
                siblings: [],
            });
        }
        const analyses = PROJECTS[scope.projectId] ?? {};
        const ownId = scope.kind === "analysis" ? scope.analysisId : undefined;
        const outputOf = (analysisId: string): OutputFolder | null => viewOf.outputs?.[analysisId] ?? null;
        const named = [...(viewOf.listed ?? []), ...(ask?.analysisIds ?? [])].filter((id) => id !== ownId && analyses[id] !== undefined);
        return Promise.resolve({
            project: {
                indexRoots: (viewOf.indexRoots ?? []).map((indexRootId) => ({
                    indexRootId,
                    name: indexRootId,
                    root: { hostPath: `/index-roots/${indexRootId}` },
                    protected: viewOf.protectedRoots?.includes(indexRootId) ?? false,
                })),
            },
            output: ownId === undefined ? null : outputOf(ownId),
            outputsProtected: false,
            siblings: [...new Set(named)].map((analysisId) => ({
                analysisId,
                name: analyses[analysisId] ?? analysisId,
                output: outputOf(analysisId),
                outputsProtected: false,
            })),
        });
    };
}

/** The embedding of a text: the query and each note share one direction, thus the cosine rank is a tie that the match by words orders. */
const embedding: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) };

function toolFor(viewOf: ViewOf, asks?: ProjectViewAsk[], opts?: WorkspaceSearchOpts, provider: EmbeddingProvider = embedding) {
    const readAccess = createReadAccess(
        diskReads({
            resolveWorkspaceRoot: (id) => Promise.resolve(`/roots/${id}`),
            resolveProjectView: portOf(viewOf, asks),
            logger: silentLogger,
        }),
    );
    return createWorkspaceSearchTool(pool, provider, readAccess, opts);
}

function contextOf(scope: Scope = { kind: "analysis", analysisId: "A", projectId: "P" }): ToolContext {
    const session: AgentSession = makeSession({ scope });
    return { ...makeToolContext().ctx, session };
}

async function search(
    viewOf: ViewOf,
    input: { query: string; type?: FileHitType; limit?: number },
    scope?: Scope,
    asks?: ProjectViewAsk[],
    opts?: WorkspaceSearchOpts,
): Promise<WorkspaceSearchHit[]> {
    const tool = toolFor(viewOf, asks, opts);
    const result = await tool.execute({ limit: 8, ...input }, contextOf(scope));
    return result._unsafeUnwrap().results;
}

const DE = "runs/r1/de/output/de.csv";
const NOTE: FileNote = { description: "Treated against control", kind: "result-table" };

type OutputFile = Partial<Pick<OutputOf<"step">, "sizeBytes" | "format" | "columns">> & {
    readonly note?: FileNote | null;
    readonly stepTitle?: string;
    readonly embedding?: number[];
};

/** An output of a step with a note, as the end of the step writes it. `note: null` leaves the note out. */
async function output(analysisId: string, projectId: string, path: string, more: OutputFile = {}): Promise<void> {
    const { note = NOTE, stepTitle = "DE", embedding: vector = [1, 0, 0], sizeBytes = 10, format = null, columns = null } = more;
    const owner = { kind: "analysis", analysisId, projectId } as const;
    const origin = {
        by: "step",
        runId: "r1",
        stepId: "de",
        stepTitle,
        role: "output",
        hash: "sha256:h",
        artifactType: "output",
        template: null,
        linkTarget: null,
    } as const;
    (await upsertStepOutputs(pool, owner, [{ path, sizeBytes, format, columns, kind: "file", origin }]))._unsafeUnwrap();
    if (note !== null) (await upsertStepNotes(pool, owner, [{ note: { target: "item", path, note }, embedding: vector, textDigest: null }]))._unsafeUnwrap();
}

/** Files of an index root, as a sync writes them. */
async function driveFiles(
    indexRootId: string,
    files: readonly (Pick<ListedFile, "path"> & Partial<Pick<ListedFile, "sizeBytes" | "format" | "columns">>)[],
): Promise<void> {
    const items = files.map((file): ListedFile => ({
        kind: "file",
        sizeBytes: 10,
        format: null,
        columns: null,
        version: "v1",
        modifiedAt: "2026-12-01T00:00:00.000Z",
        fileKey: `${indexRootId}:${file.path}`,
        ...file,
    }));
    (await upsertListedFiles(pool, indexRootId, items))._unsafeUnwrap();
}

async function driveNotes(indexRootId: string, notes: readonly NoteWrite<ProfileNote>[]): Promise<void> {
    (await replaceProfileNotes(pool, indexRootId, [notes], { keepsOlder: true }))._unsafeUnwrap();
}

describe("workspace_search over the view of the session", () => {
    it("finds the output of another analysis of the project, with its canonical path and the marker of that analysis", async () => {
        await output("B", "P", DE);
        const asks: ProjectViewAsk[] = [];

        const hits = await search({}, { query: "differential expression" }, undefined, asks);

        expect(hits).toHaveLength(1);
        // B is not listed, thus the search asks the port for it, and the name of the marker is cleaned.
        expect(presentFirst(hits)).toMatchObject({ path: `/B/${DE}`, fromAnalysis: { analysisId: "B", name: "Cohort B" } });
        expect(asks).toEqual([{ analysisIds: ["B"] }]);
    });

    it("a stopped call ends the embedding and reads no file", async () => {
        await output("B", "P", DE);
        const controller = new AbortController();
        const given: (AbortSignal | undefined)[] = [];
        const provider: EmbeddingProvider = {
            ...embedding,
            embed: (_texts, _session, signal) => {
                given.push(signal);
                controller.abort();
                return errAsync({ type: "provider", retryable: false, message: "stopped" });
            },
        };
        const asks: ProjectViewAsk[] = [];
        const call = toolFor({}, asks, undefined, provider).execute({ query: "drug", limit: 8 }, { ...contextOf(), signal: controller.signal });
        await expect(call).rejects.toHaveProperty("name", "AbortError");
        expect(given).toEqual([controller.signal]);
        expect(asks).toEqual([]);
    });

    it.each([1, 30])("shows only the id of another analysis with %p hits, and the model reads the name", async (count) => {
        const description = "Treated against control. ".repeat(16);
        for (let i = 0; i < count; i += 1) await output("B", "P", `runs/r1/de/output/de-${String(i)}.csv`, { note: { description, kind: "result-table" } });
        const tool = toolFor({}, undefined, undefined, { ...embedding, minSimilarity: 0 });
        const input = { query: "differential expression", limit: 50 };

        const result = (await tool.execute(input, contextOf()))._unsafeUnwrap();
        const shown = makeToolCallValue(tool.view?.result?.(input, result))._unsafeUnwrap();

        expect(result.results).toHaveLength(count);
        expect(result.results.every((hit) => hit.fromAnalysis?.name === "Cohort B")).toBe(true);
        expect(shown).toMatchObject({ kind: "json", cut: count > 1 });
        expect(JSON.stringify(shown)).toContain('fromAnalysis\\":{\\"analysisId\\":\\"B\\"}');
        expect(JSON.stringify(shown)).not.toContain("Cohort");
    });

    it("gives the free text of a hit with no control or bidi character", async () => {
        await output("B", "P", DE, { note: { ...NOTE, description: "Treated\u202e against\u0007 control\u2028" }, stepTitle: "Step\u0000 one" });

        expect(presentFirst(await search({}, { query: "treated" }))).toMatchObject({ description: "Treated against control", stepTitle: "Step one" });
    });

    it("gives an own hit no marker, and no hit holds the embedded text, the column names, or the embedding", async () => {
        await output("A", "P", DE, {
            format: "csv",
            sizeBytes: 2048,
            columns: ["gene", "log2FoldChange", "padj"],
            note: { ...NOTE, watchOut: "padj is raw." },
        });

        const { score, fileTime, ...facts } = presentFirst(await search({}, { query: "differential expression" }));

        expect(score).toBeCloseTo(1);
        expect(new Date(fileTime ?? "").toISOString()).toBe(fileTime ?? "");
        expect(facts).toEqual({
            path: `/A/${DE}`,
            type: "output",
            description: "Treated against control Watch out: padj is raw.",
            runId: "r1",
            stepId: "de",
            stepTitle: "DE",
            sizeBytes: 2048,
            dataType: "result-table",
            format: "csv",
        });
    });

    it("does not reach an analysis of another project", async () => {
        await output("D", "Q", DE);

        expect(await search({}, { query: "de" })).toEqual([]);
    });

    it("gives no hit of an analysis that the port does not name after the ask, for example an analysis that left the project", async () => {
        // The record of E still names P: no host opened E since the embedder moved it to Q.
        await output("E", "P", DE);
        await output("B", "P", DE);
        const asks: ProjectViewAsk[] = [];

        const hits = await search({}, { query: "de" }, undefined, asks);

        expect(hits.map((hit) => hit.path)).toEqual([`/B/${DE}`]);
        expect(asks).toHaveLength(1);
        expect([...presentFirst(asks).analysisIds].sort()).toEqual(["B", "E"]);
    });

    it("excludes an unavailable sibling before ranking so it does not displace usable hits", async () => {
        await output("E", "P", DE);
        await output("B", "P", "runs/r1/de/output/other.csv", { embedding: [0.9, 0.1, 0] });

        const hits = await search({ listed: ["B"] }, { query: "de", limit: 1 });

        expect(hits.map((hit) => hit.path)).toEqual(["/B/runs/r1/de/output/other.csv"]);
    });

    it("gives the files of a moved analysis in its new project only, also those that a writer of the old project adds", async () => {
        await output("E", "P", DE);
        (await setAnalysisProject(pool, "E", "Q"))._unsafeUnwrap();
        await output("E", "P", "runs/r1/de/output/late.csv");

        expect(await search({}, { query: "de" })).toEqual([]);
        const inQ = await search({}, { query: "de" }, { kind: "analysis", analysisId: "D", projectId: "Q" });
        expect(inQ.map((hit) => hit.path).sort()).toEqual([`/E/${DE}`, "/E/runs/r1/de/output/late.csv"]);
        expect(presentFirst(inQ).fromAnalysis).toEqual({ analysisId: "E", name: "Moved into Q" });
    });

    it("finds the group of a drive with its facts, and one file of it by its name", async () => {
        await driveFiles("src1", [{ path: "raw/s1.fastq", format: "fastq" }]);
        const group = { target: "group", key: "group/raw", name: "Raw reads", pattern: "raw/{sample}.fastq", files: 4, header: null } as const;
        await driveNotes("src1", [
            { note: { ...group, note: { description: "One file for each sample", kind: "reads" } }, embedding: [1, 0, 0], textDigest: null },
        ]);

        const byMeaning = await search({ indexRoots: ["src1"] }, { query: "sequencing data" });
        const byName = await search({ indexRoots: ["src1"] }, { query: "s1.fastq" });

        expect(byMeaning).toHaveLength(1);
        expect(presentFirst(byMeaning)).toMatchObject({
            pattern: "group/raw",
            indexRootId: "src1",
            description: "One file for each sample",
            facts: { name: "Raw reads", count: 4, pathPattern: "raw/{sample}.fastq" },
        });
        expect(presentFirst(byName)).toMatchObject({ path: "/project/src1/raw/s1.fastq", why: [{ place: "name" }, { place: "name" }], format: "fastq" });
    });

    it("reads the files of its index root only in a session of an index root scope", async () => {
        await driveFiles("src1", [{ path: "raw/s1.fastq" }]);
        await driveFiles("src2", [{ path: "raw/s2.fastq" }]);
        await output("A", "P", "runs/r1/de/output/x.fastq");

        const hits = await search({}, { query: "fastq" }, { kind: "index_root", indexRootId: "src1" });

        expect(hits.map((hit) => hit.path)).toEqual(["/project/src1/raw/s1.fastq"]);
    });

    it("gives the table with a column of the query before a note that holds it, also when the model wraps the query in spaces", async () => {
        await output("A", "P", "runs/r1/de/output/notes.txt", { note: { ...NOTE, description: "padj is discussed here" } });
        await output("A", "P", DE, { columns: ["gene", "padj"] });
        const tool = toolFor({});

        const hits = (await tool.execute(tool.inputSchema.parse({ query: " padj\n", limit: 8 }), contextOf()))._unsafeUnwrap().results;

        expect(presentFirst(hits)).toMatchObject({ path: `/A/${DE}`, why: [{ place: "column", text: "padj" }] });
    });

    it("says that the columns of a group come from one file of it, and gives no other file of the group", async () => {
        await driveFiles("src1", [{ path: "de/s1.csv" }, { path: "de/s2.csv" }]);
        const header = { path: "de/s1.csv", columns: ["gene", "padj"] };
        const group = { target: "group", key: "group/de", name: "Contrasts", pattern: "de/{sample}.csv", files: 2, note: null, header } as const;
        await driveNotes("src1", [{ note: group, embedding: null, textDigest: null }]);

        const hits = await search({ indexRoots: ["src1"] }, { query: "padj" });

        expect(hits).toHaveLength(1);
        expect(presentFirst(hits)).toMatchObject({
            pattern: "group/de",
            why: [{ place: "column" }],
            columnsReadFrom: "/project/src1/de/s1.csv",
            facts: { count: 2 },
        });
        expect(presentFirst(hits).score).toBeUndefined();
    });

    it("says that the words of a hit speak for the group of the file", async () => {
        const path = "runs/r1/de/figures/umap_1.png";
        await output("A", "P", path, { note: null });
        const owner = { kind: "analysis", analysisId: "A", projectId: "P" } as const;
        const step = { runId: "r1", stepId: "de", stepTitle: "DE" };
        const group = { target: "group", key: "runs/r1/de/group/umap", name: "UMAPs", pattern: "umap_<n>.png", files: 40, header: null } as const;
        (
            await upsertStepNotes(pool, owner, [
                { note: { ...group, note: { description: "One gene each", kind: "figure" }, step }, embedding: [1, 0, 0], textDigest: null },
            ])
        )._unsafeUnwrap();
        (await setOutputGroups(pool, "A", step, [{ path, key: "runs/r1/de/group/umap" }]))._unsafeUnwrap();

        const [plot, ofGroup] = await search({}, { query: "umap_1" });

        expect(plot).toMatchObject({ path: `/A/${path}`, description: "One gene each", descriptionOf: "group" });
        expect(ofGroup).toMatchObject({ pattern: "runs/r1/de/group/umap" });
        expect(ofGroup?.descriptionOf).toBeUndefined();
    });

    it("names a dataset with the count of its files", async () => {
        const store: ListedFile = {
            kind: "dataset",
            dataset: "zarr",
            members: 501,
            path: "cells",
            sizeBytes: 9,
            format: null,
            columns: null,
            version: "v1",
            modifiedAt: "2026-12-01T00:00:00.000Z",
            fileKey: null,
        };
        (await upsertListedFiles(pool, "src1", [store]))._unsafeUnwrap();

        const hits = await search({ indexRoots: ["src1"] }, { query: "cells" });

        expect(hits).toMatchObject([{ path: "/project/src1/cells", facts: { dataset: "zarr", count: 501 } }]);
    });

    it("drops a hit under the hidden directory of an analysis", async () => {
        await output("A", "P", ".sandbox/exec-records/x.json");
        await output("A", "P", DE);

        expect((await search({}, { query: "x" })).map((hit) => hit.path)).toEqual([`/A/${DE}`]);
    });

    it("takes a query of at most 1,000 characters", () => {
        const { inputSchema } = toolFor({});

        expect(inputSchema.safeParse({ query: "a".repeat(1_000) }).success).toBe(true);
        expect(inputSchema.safeParse({ query: "a".repeat(1_001) }).success).toBe(false);
    });

    it("gives no hit by meaning below the lowest similarity of its provider, and 5 for a provider with none", async () => {
        await output("A", "P", "runs/r1/de/output/far.csv", { embedding: [0.5, 0.8, 0] });
        for (let index = 0; index < 5; index++) await output("A", "P", `runs/r1/de/output/${index}.csv`, { embedding: [0.4, 0.9, 0] });
        const search = async (minSimilarity?: number): Promise<number> => {
            const tool = toolFor({}, undefined, undefined, { ...embedding, minSimilarity });
            return (await tool.execute({ query: "lunch menu", limit: 8 }, contextOf()))._unsafeUnwrap().results.length;
        };

        expect([await search(0.6), await search(0.5), await search()]).toEqual([0, 1, 5]);
    });

    it("says that the search by meaning failed when the embedding is empty", async () => {
        const empty: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [])) };

        const result = (await toolFor({}, undefined, undefined, empty).execute({ query: "de.csv", limit: 8 }, contextOf()))._unsafeUnwrap();

        expect(result.notes?.join()).toContain("search by meaning failed");
    });

    it("gives the matches by words with a note about the missing part when the query gets no embedding", async () => {
        await output("A", "P", DE);
        await output("A", "P", "runs/r1/de/output/other.txt");
        const down: EmbeddingProvider = { dimensions: 3, embed: () => errAsync({ type: "provider", retryable: true, message: "down" }) };

        const result = (await toolFor({}, undefined, undefined, down).execute({ query: "de.csv", limit: 8 }, contextOf()))._unsafeUnwrap();

        expect(result.results).toMatchObject([{ path: `/A/${DE}`, why: [{ place: "name" }, { place: "name" }], description: "Treated against control" }]);
        expect(result.notes?.join()).toContain("search by meaning failed");
    });

    it("An agent searches while the first index runs", async () => {
        await output("A", "P", DE, { note: null });
        const workflowId = `first-index-${randomUUID()}`;
        await pool.query("INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ($1, 'PENDING', 'index-root-profile')", [workflowId]);
        // The schema of DBOS is shared, thus its row goes after the test.
        dropWorkflow = () => pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = $1", [workflowId]);
        await pool.query("UPDATE cortex_index_root_profiles SET status = 'running', started_at = now(), workflow_id = $1 WHERE index_root_id = 'src1'", [
            workflowId,
        ]);
        const readsOf = async (indexRoots: string[]) =>
            (await toolFor({ indexRoots }).execute({ query: "sample sheet", limit: 8 }, contextOf()))._unsafeUnwrap();

        const result = await readsOf(["src1"]);

        expect(result.results).toEqual([]);
        expect(result.unread).toEqual([{ indexRootId: "src1", name: "src1", reason: "indexing" }]);
        expect(result.notes?.join()).toContain("A file that no result shows can be in one of them");
        expect(await readsOf([])).toEqual({ results: [], unread: undefined, namesOnly: undefined, notes: undefined });
    });

    it("The agent knows which index roots it searched by name only", async () => {
        await driveFiles("src1", [{ path: "raw/dose.csv", columns: ["gene", "padj"] }]);
        const note = { target: "item", fileKey: "src1:raw/dose.csv", note: { title: "Dose", description: "Treated samples", kind: "result-table" } } as const;
        await driveNotes("src1", [{ note, embedding: [1, 0, 0], textDigest: null }]);
        const viewOf = { indexRoots: ["src1", "src2"], protectedRoots: ["src1"] };
        const search = async (query: string) => (await toolFor(viewOf).execute({ query, limit: 8 }, contextOf()))._unsafeUnwrap();

        const result = await search("dose.csv");

        for (const query of ["treated", "padj"]) expect((await search(query)).results).toEqual([]);
        expect(result.results).toMatchObject([{ path: "/project/src1/raw/dose.csv", description: "", dataType: undefined, descriptionOf: undefined }]);
        expect(result.namesOnly).toEqual([{ indexRootId: "src1", name: "src1" }]);
        expect(result.notes?.join()).toContain("only by the name and the path");
    });

    it("says where each word of the query is, with no position", async () => {
        await output("A", "P", DE, { columns: ["gene", "Padj"], note: null });

        expect(presentFirst(await search({}, { query: "de padj" })).why).toEqual([
            { word: "de", place: "name", text: "de.csv" },
            { word: "padj", place: "column", text: "Padj" },
        ]);
    });

    it("includes the source and stored reason for a downloaded project file", async () => {
        const url = "https://ftp.ensembl.org/pub/ref.fa.gz";
        await driveFiles("src1", [{ path: "raw/ref.fa.gz" }]);
        (
            await writeDownloads(pool, [
                {
                    fileKey: "src1:raw/ref.fa.gz",
                    indexRootId: "src1",
                    path: "raw/ref.fa.gz",
                    version: "v1",
                    sizeBytes: 10,
                    requestKey: url,
                    requestPath: "raw/ref.fa.gz",
                    requestFiles: 1,
                    source: { kind: "url", url },
                    analysisId: "B",
                    reason: "Reference genome",
                },
            ])
        )._unsafeUnwrap();

        const hits = await search({ indexRoots: ["src1"] }, { query: "ref.fa.gz" });

        expect(presentFirst(hits)).toMatchObject({ path: "/project/src1/raw/ref.fa.gz", source: url, reason: "Reference genome" });
    });
});

describe("workspace_search over an output and its copy in a drive", () => {
    const PLACE: OutputFolder = { indexRootId: "src1", folder: "out/A" };

    /** An output of `A` with a note, and its copy in the drive, which lists it by its key with its columns. */
    async function storedOutput(analysisId: string, folder: string): Promise<void> {
        await output(analysisId, "P", DE, { columns: ["gene", "padj"] });
        const place = { analysisId, indexRootId: "src1", folder };
        (await recordStoredFiles(pool, place, [{ path: DE, sizeBytes: 10, version: "v1", fileKey: `${analysisId}:${DE}` }]))._unsafeUnwrap();
    }

    it("gives one hit in the project of the analysis, and the file of the drive with no word of the note in another project", async () => {
        await storedOutput("A", PLACE.folder);
        const viewOf: ViewOf = { listed: ["A"], indexRoots: ["src1"], outputs: { A: PLACE } };
        const query = { query: "padj", limit: 1 };

        const own = await search(viewOf, query);
        const sibling = await search(viewOf, query, { kind: "analysis", analysisId: "B", projectId: "P" });
        const elsewhere = await search({ indexRoots: ["src1"] }, query, { kind: "analysis", analysisId: "D", projectId: "Q" });

        expect(own).toMatchObject([{ path: `/A/${DE}`, description: "Treated against control" }]);
        expect(own[0]?.fromAnalysis).toBeUndefined();
        expect(sibling).toMatchObject([{ path: `/A/${DE}`, description: "Treated against control", fromAnalysis: { analysisId: "A", name: "Own analysis" } }]);
        expect(elsewhere).toMatchObject([{ path: `/project/src1/out/A/${DE}`, why: [{ place: "column" }], description: "" }]);
    });

    it("gives one hit for an analysis past the list of the view, whose place only the ask names", async () => {
        await storedOutput("B", "out/B");
        const viewOf: ViewOf = { indexRoots: ["src1"], outputs: { B: { indexRootId: "src1", folder: "out/B" } } };

        const hits = await search(viewOf, { query: "padj" });

        expect(hits.map((hit) => hit.path)).toEqual([`/B/${DE}`]);
    });

    it("gives one hit when the outputs are at the root of the drive", async () => {
        await storedOutput("A", "");

        const hits = await search({ indexRoots: ["src1"], outputs: { A: { indexRootId: "src1", folder: "" } } }, { query: "padj" });

        expect(hits.map((hit) => hit.path)).toEqual([`/A/${DE}`]);
    });
});

describe("workspace_search past the bound of the files that one search reads", () => {
    async function threeFiles(): Promise<void> {
        await output("A", "P", DE);
        await output("A", "P", "runs/r1/de/output/b.csv");
        await output("B", "P", DE);
    }

    it("gives its hits, and logs one warning with the count of the files, the project, and the analysis", async () => {
        await threeFiles();
        const logger = createCapturingLogger();

        const hits = await search({}, { query: "de", limit: 1 }, undefined, undefined, { logger, itemBound: 2 });

        expect(hits).toHaveLength(1);
        expect(logger.records).toEqual([
            {
                level: "warn",
                msg: "[workspace-search] a search reads more files than the bound of 2",
                fields: { items: 3, projectId: "P", analysisId: "A" },
            },
        ]);
    });

    it("logs nothing when the search reads no more files than the bound", async () => {
        await threeFiles();
        const logger = createCapturingLogger();

        const hits = await search({}, { query: "de" }, undefined, undefined, { logger, itemBound: 3 });

        expect(hits).toHaveLength(3);
        expect(logger.records).toEqual([]);
    });
});

describe("the hits of an agent over a project with each kind of file", () => {
    const TABLE = { columns: ["gene", "padj"] };
    const VIEW: ViewOf = {
        listed: ["B"],
        indexRoots: ["src1"],
        outputs: { A: { indexRootId: "src1", folder: "out/A" }, B: { indexRootId: "src1", folder: "out/B" }, C: { indexRootId: "src1", folder: "out/C" } },
    };

    async function storedOutput(analysisId: string, file: OutputFile): Promise<void> {
        const place = { analysisId, indexRootId: "src1", folder: `out/${analysisId}` };
        await output(analysisId, "P", DE, { ...TABLE, ...file });
        (await recordStoredFiles(pool, place, [{ path: DE, sizeBytes: 10, version: "v1", fileKey: `${analysisId}:${DE}` }]))._unsafeUnwrap();
    }

    beforeEach(async () => {
        await storedOutput("A", { embedding: [0.9, 0.1, 0] });
        // The list of the view names B, only an ask names C, and no view names E, which left the project.
        await storedOutput("B", { embedding: [0.8, 0.2, 0] });
        await storedOutput("C", { embedding: [0.7, 0.3, 0] });
        await storedOutput("E", { embedding: [1, 0, 0] });
        await output("A", "P", "runs/r1/de/figures/volcano.png", { embedding: [0.6, 0.4, 0] });
        await output("A", "P", ".sandbox/padj.json", { note: null });
        await output("D", "Q", "runs/r1/de/output/padj.csv");
        await driveFiles("src1", [{ path: "meta/padj_limits.csv" }, { path: "raw/s1.fastq" }]);
        await driveFiles("src2", [{ path: "padj_elsewhere.csv" }]);
        const reads = { target: "group", key: "group/raw", name: "Raw reads", pattern: "raw/{sample}.fastq", files: 4, header: null } as const;
        await driveNotes("src1", [
            { note: { ...reads, note: { description: "One file for each sample", kind: "reads" } }, embedding: [0.5, 0.5, 0], textDigest: null },
        ]);
    });

    const lineOf = (hit: WorkspaceSearchHit): string =>
        [
            hit.path ?? hit.pattern,
            hit.type,
            hit.why?.map(({ place }) => place).join() ?? "semantic",
            ...(hit.fromAnalysis === undefined ? [] : [`from ${hit.fromAnalysis.analysisId}`]),
        ].join(" | ");

    const cases: [name: string, input: { query: string; type?: FileHitType; limit?: number }, lines: string[]][] = [
        [
            "a column name",
            { query: "padj", limit: 20 },
            [
                "/project/src1/meta/padj_limits.csv | project-file | name",
                "/A/runs/r1/de/output/de.csv | output | column",
                "/project/src1/out/E/runs/r1/de/output/de.csv | project-file | column",
                "/B/runs/r1/de/output/de.csv | output | column | from B",
                "/C/runs/r1/de/output/de.csv | output | column | from C",
                "/A/runs/r1/de/figures/volcano.png | output | semantic",
                "group/raw | project-file-group | semantic",
            ],
        ],
        [
            "a column name with a small limit",
            { query: "padj", limit: 3 },
            [
                "/project/src1/meta/padj_limits.csv | project-file | name",
                "/A/runs/r1/de/output/de.csv | output | column",
                "/A/runs/r1/de/figures/volcano.png | output | semantic",
            ],
        ],
        [
            "a part of a path",
            { query: "runs/r1", limit: 20 },
            [
                "/A/runs/r1/de/output/de.csv | output | path,path",
                "/A/runs/r1/de/figures/volcano.png | output | path,path",
                "/project/src1/out/E/runs/r1/de/output/de.csv | project-file | path,path",
                "/B/runs/r1/de/output/de.csv | output | path,path | from B",
                "/C/runs/r1/de/output/de.csv | output | path,path | from C",
                "group/raw | project-file-group | semantic",
            ],
        ],
        [
            "a name with a small limit",
            { query: "de.csv", limit: 2 },
            ["/A/runs/r1/de/output/de.csv | output | name,name", "/A/runs/r1/de/figures/volcano.png | output | semantic"],
        ],
        [
            "the meaning only",
            { query: "treated samples", limit: 20 },
            [
                "/A/runs/r1/de/output/de.csv | output | semantic",
                "/B/runs/r1/de/output/de.csv | output | semantic | from B",
                "/C/runs/r1/de/output/de.csv | output | semantic | from C",
                "/A/runs/r1/de/figures/volcano.png | output | semantic",
                "group/raw | project-file-group | semantic",
            ],
        ],
        [
            "the outputs only",
            { query: "padj", type: "output", limit: 20 },
            [
                "/A/runs/r1/de/output/de.csv | output | column",
                "/B/runs/r1/de/output/de.csv | output | column | from B",
                "/C/runs/r1/de/output/de.csv | output | column | from C",
                "/A/runs/r1/de/figures/volcano.png | output | semantic",
            ],
        ],
        // The copies of A, of the listed B, and of the asked C are hidden. Nobody can read E, thus its copy is a drive file.
        [
            "the project files only",
            { query: "padj", type: "project-file", limit: 20 },
            ["/project/src1/meta/padj_limits.csv | project-file | name", "/project/src1/out/E/runs/r1/de/output/de.csv | project-file | column"],
        ],
    ];

    it.each(cases)("The hits of the agent: %s", async (_name, input, lines) => {
        expect((await search(VIEW, input)).map(lineOf)).toEqual(lines);
    });
});
