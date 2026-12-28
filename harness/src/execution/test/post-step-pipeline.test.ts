/**
 * The notes of a step (`writeStepNotes`) and the metadata request (`generateStepFileMetadata`).
 *
 * The notes are best-effort: an embedding that fails costs only the embedding, and a store that refuses costs the notes
 * and never the step. These tests register the files first, as the step does, then read what a search and the tables
 * give and the text that the embedder received.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { errAsync, okAsync } from "neverthrow";
import { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { RunSession } from "../../auth/types.js";
import type { Logger } from "../../lib/logger.js";
import { ProvenanceCollector } from "../../provenance/collector.js";
import type { ProviderError } from "../../providers/errors.js";
import type { ChatProvider, EmbeddingProvider } from "../../providers/types.js";
import type { ArtifactManifestEntry } from "../../schemas/artifact-manifest.js";
import type { StepSummary } from "../../schemas/step-summary.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../testing.js";
import { createFileMetadataCell, createSubmitFileMetadataTool } from "../../tools/sandbox/submit-file-metadata.js";
import { registerStepArtifacts } from "../artifact-registration.js";
import { createNoopArtifactRegistry } from "../noop-artifact-registry.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import type { OutputNote } from "../artifact-metadata.js";
import { parquetWithColumns } from "../../input-scan/__fixtures__/parquet.js";
import { collectStepOutputs, generateStepFileMetadata, writeStepNotes, type PostStepPipelineDeps } from "../post-step-pipeline.js";
import { stepEntries, type StepEntry } from "../step-datasets.js";
import type { PostStepArtifacts, PostStepContext, SandboxStepInput } from "../../workflows/sandbox-step.js";
import { presentAt } from "../../lib/present.js";
import { testStepSetup } from "../../catalog/memory.js";
import { queryFileNotes } from "../../state/file-notes.js";
import { searchFiles, type FileHit, type FileSearchQuery } from "../../state/file-search.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";

const RUN_ID = "run-vec";
const STEP_ID = "T1S1";
const AGENT_ID = "test-agent";
const PROJECT_ID = "p1";

let analysisCounter = 0;
function uniqueAnalysisId(): string {
    return `analysis_vec_${Date.now().toString(36)}_${analysisCounter++}`;
}

function makeRunSession(analysisId: string): RunSession {
    return {
        identity: { user: "user-vec", org: "org-1" },
        scope: { kind: "analysis", analysisId, projectId: PROJECT_ID },
        provenance: { agentId: AGENT_ID, callPath: [AGENT_ID] },
        runFrame: { runId: RUN_ID },
        auth: makeLocalAuth(),
    };
}

function makePostCtx(
    analysisId: string,
    over: { readonly stepDir?: string; readonly title?: string; readonly withMetadataTool?: boolean; readonly provider?: ChatProvider } = {},
): PostStepContext {
    const input: SandboxStepInput = {
        setup: testStepSetup(),
        analysisId,
        runId: RUN_ID,
        stepId: STEP_ID,
        title: over.title ?? "Differential expression",
        agentId: AGENT_ID,
        runSession: { ...makeRunSession(analysisId), runFrame: { runId: RUN_ID, stepId: STEP_ID } },
        level: 0,
        prompt: "",
    };
    const fileMetadata = createFileMetadataCell();
    return {
        provider: over.provider ?? unusedChatProvider(),
        askedModel: undefined,
        recordModels: undefined,
        input,
        session: makeRunSession(analysisId),
        transcript: [],
        agent: {
            id: AGENT_ID,
            systemPrompt: "unused",
            model: "test-model",
            tools: over.withMetadataTool === true ? [createSubmitFileMetadataTool(fileMetadata)] : [],
            maxIterations: 1,
        },
        fileMetadata,
        stepDir: over.stepDir ?? "/unused",
        lineageCollector: new ProvenanceCollector({ stepId: STEP_ID, runId: RUN_ID }),
        startedAtFsMs: 0,
        startView: EMPTY_PROJECT_VIEW,
    };
}

const ROOTS = { resolveWorkspaceRoot: (id: string) => Promise.resolve(id), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) };

function makeDeps(
    pool: Pool,
    embedding: EmbeddingProvider,
    logger: Logger,
): PostStepPipelineDeps & { readonly pool: Pool } {
    return {
        pool,
        logger,
        embedding,
        artifactRegistry: createNoopArtifactRegistry(ROOTS),
        resolveWorkspaceRoot: (id) => Promise.resolve(id),
        workspaceFs: { readAccess: refusingReadAccess },
    };
}

/** An embedder that records each text, and rejects each batch that holds a text matching `poison`. */
function recordingEmbedding(poison: (text: string) => boolean = () => false): EmbeddingProvider & { readonly texts: string[] } {
    const texts: string[] = [];
    return {
        texts,
        dimensions: 3,
        embed: (inputs) => {
            if (inputs.some(poison)) {
                const providerErr: ProviderError = { type: "provider", retryable: false, message: "embedding backend rejected input" };
                return errAsync(providerErr);
            }
            texts.push(...inputs);
            return okAsync(inputs.map(() => [0.1, 0.2, 0.3]));
        },
    };
}

/** A note on one file, by its path in the working directory of the agent. */
function fileNote(path: string, description: string): OutputNote {
    return { target: { kind: "item" }, paths: [path], note: { description, kind: "result-table" } };
}

function manifestEntry(rel: string, type: ArtifactManifestEntry["type"] = "output"): ArtifactManifestEntry {
    return { stepId: STEP_ID, runId: RUN_ID, path: rel, size: 100, type };
}

function summaryOf(markdown: string): StepSummary {
    return { stepId: STEP_ID, agentId: AGENT_ID, markdown };
}

function entryOf(rel: string): string {
    return `runs/${RUN_ID}/${STEP_ID}/${rel}`;
}

type NoteRow = {
    target: string;
    key: string;
    words: string | null;
    kind: string | null;
    watch_out: string | null;
    name: string | null;
    pattern: string | null;
    files: number | null;
    header_path: string | null;
    header_columns: string[] | null;
    step_title: string | null;
    embedded: boolean;
};

/** The notes of the analysis, in the order of their paths and keys. */
async function readNotes(pool: Pool, analysisId: string): Promise<NoteRow[]> {
    const { rows } = await pool.query<NoteRow>(
        `SELECT * FROM (
             SELECT target, key, words, kind, watch_out, name, pattern, files, header_path, header_columns, step_title, embedding IS NOT NULL AS embedded
             FROM cortex_group_notes WHERE owner_kind = 'analysis' AND owner_id = $1
             UNION ALL
             SELECT target, path, words, kind, watch_out, NULL, NULL, NULL, NULL, NULL, NULL, embedding IS NOT NULL
             FROM cortex_file_notes WHERE analysis_id = $1) AS n
         ORDER BY key COLLATE "C"`,
        [analysisId],
    );
    return rows;
}

const fileEntry = (file: ArtifactManifestEntry): StepEntry => ({ kind: "file", path: file.path, file });

const filesOf = (entry: StepEntry): readonly ArtifactManifestEntry[] => (entry.kind === "file" ? [entry.file] : entry.members);

/** Register the files of a step, then write its notes, as the step does. */
async function registerAndNote(
    deps: PostStepPipelineDeps & { readonly pool: Pool },
    postCtx: PostStepContext,
    artifacts: Omit<PostStepArtifacts, "columns">,
): Promise<void> {
    await writeStepNotes(deps, postCtx, { ...artifacts, columns: await register(deps, postCtx, artifacts.entries) });
}

/** Register the files of a step, and give the columns of its tables. */
async function register(deps: { readonly pool: Pool }, postCtx: PostStepContext, entries: readonly StepEntry[]): Promise<PostStepArtifacts["columns"]> {
    const { input, session, stepDir, lineageCollector } = postCtx;
    const registered = (
        await registerStepArtifacts(
            deps.pool,
            createNoopArtifactRegistry(ROOTS),
            {
                resourceId: input.analysisId,
                runId: input.runId,
                stepId: input.stepId,
                artifacts: entries.flatMap(filesOf).map((file) => ({ ...file, hash: `sha256:${"a".repeat(64)}` })),
                collector: lineageCollector,
            },
            { title: input.title, dir: stepDir, notStored: [] },
            session,
        )
    )._unsafeUnwrap();
    return registered.columns;
}

async function search(pool: Pool, analysisId: string, { vector, text }: Pick<FileSearchQuery, "vector"> & { readonly text: string }): Promise<FileHit[]> {
    const reach = { ownAnalysisId: null, analysisIds: [analysisId], indexRootIds: [], outputs: [], namesOnly: { analysisIds: [], indexRootIds: [] } } as const;
    const meaning = vector === null ? { vector } : { vector, minSimilarity: null };
    return (await searchFiles(pool, { reach, limit: 50, ...meaning, ...searchedText(text) }))._unsafeUnwrap().hits;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const drop of cleanups.splice(0)) await drop();
});

async function schema(name: string): Promise<Pool> {
    const { pool, drop } = await withSchema(name);
    cleanups.push(drop);
    return pool;
}

/** A step directory with `files` on disk, removed after the test. */
async function stepDirWith(files: Record<string, string | Buffer>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "post-step-index-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    for (const [rel, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, rel)), { recursive: true });
        await writeFile(join(dir, rel), content);
    }
    return dir;
}

describe("writeStepNotes", () => {
    it("embeds the title and the words of a table with its path, kind, format, step title, and column names", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-table");
        const stepDir = await stepDirWith({ "work/output/de.csv": "gene,log2FoldChange,padj\nTP53,2.1,0.001\n" });
        const embedding = recordingEmbedding();

        await registerAndNote(makeDeps(pool, embedding, createCapturingLogger()), makePostCtx(analysisId, { stepDir }), {
            notes: [
                {
                    target: { kind: "item" },
                    paths: ["output/de.csv"],
                    note: { title: "Treated vs control, all genes", description: "Treated against control", kind: "result-table" },
                },
            ],
            entries: [manifestEntry("work/output/de.csv")].map(fileEntry),
            summary: undefined,
        });

        expect(embedding.texts).toEqual([
            `${entryOf("work/output/de.csv")} | result-table | csv | Differential expression | Treated vs control, all genes | Treated against control | gene, log2FoldChange, padj`,
        ]);
        expect(await readNotes(pool, analysisId)).toMatchObject([
            { target: "item", key: entryOf("work/output/de.csv"), words: "Treated against control", kind: "result-table", embedded: true },
        ]);
        const stored = (
            await queryFileNotes(pool, analysisId, [entryOf("work/output/de.csv")], { indexRoots: [], output: null, outputsProtected: false })
        )._unsafeUnwrap();
        expect(stored.get(entryOf("work/output/de.csv"))?.title).toBe("Treated vs control, all genes");
    });

    it("asks for no embedding for a file with no note, and a search by its name gives it", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-undescribed");
        const embedding = recordingEmbedding();

        await registerAndNote(makeDeps(pool, embedding, createCapturingLogger()), makePostCtx(analysisId), {
            notes: [],
            entries: [manifestEntry("work/logs/run.log", "log")].map(fileEntry),
            summary: undefined,
        });

        expect(embedding.texts).toEqual([]);
        expect(await search(pool, analysisId, { vector: [0.1, 0.2, 0.3], text: "alignment errors" })).toEqual([]);
        expect((await search(pool, analysisId, { vector: null, text: "run.log" })).map((hit) => hit.entry)).toEqual([entryOf("work/logs/run.log")]);
    });

    it("equal outputs give one hit by meaning, and one plot of them gives the words of the group", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-group");
        const plots = Array.from({ length: 40 }, (_, i) => `figures/umap_${i}.png`);

        await registerAndNote(makeDeps(pool, recordingEmbedding(), createCapturingLogger()), makePostCtx(analysisId), {
            notes: [
                {
                    target: { kind: "group", id: "group/umap-of-a-gene", name: "UMAP of a gene", pattern: "figures/umap_<digits>.png" },
                    paths: plots,
                    note: { description: "The UMAP colored by one gene.", kind: "figure" },
                },
                {
                    target: { kind: "item" },
                    paths: ["output/clustered.h5ad"],
                    note: { description: "The clustered cells.", kind: "single-cell", watchOut: "X is log-normalized." },
                },
            ],
            entries: [...plots, "output/clustered.h5ad", "output/tmp.rds"].map((path) => manifestEntry(`work/${path}`)).map(fileEntry),
            summary: undefined,
        });

        const byMeaning = await search(pool, analysisId, { vector: [0.1, 0.2, 0.3], text: "" });
        expect(byMeaning.map((hit) => [hit.type, hit.entry]).sort()).toEqual([
            ["output", entryOf("work/output/clustered.h5ad")],
            ["output-group", entryOf("group/umap-of-a-gene")],
        ]);
        expect(byMeaning.find((hit) => hit.type === "output")?.words).toContain("X is log-normalized.");
        expect(byMeaning.find((hit) => hit.type === "output-group")?.facts).toEqual({
            kind: "group",
            name: "UMAP of a gene",
            pattern: entryOf("work/figures/umap_<digits>.png"),
            files: 40,
        });
        expect((await search(pool, analysisId, { vector: null, text: "umap_7.png" }))[0]).toMatchObject({
            entry: entryOf("work/figures/umap_7.png"),
            words: "The UMAP colored by one gene.",
            descriptionOf: "group",
        });
    });

    it("the note of a group of tables holds the header of its first table", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-group-header");
        const stepDir = await stepDirWith({ "work/output/de_1.csv": "gene,padj\n", "work/output/de_2.csv": "gene,padj\n" });

        await registerAndNote(makeDeps(pool, recordingEmbedding(), createCapturingLogger()), makePostCtx(analysisId, { stepDir }), {
            notes: [
                {
                    target: { kind: "group", id: "group/contrasts", name: "Contrasts", pattern: "output/de_<digits>.csv" },
                    paths: ["output/de_1.csv", "output/de_2.csv"],
                    note: { description: "One contrast.", kind: "result-table" },
                },
            ],
            entries: ["work/output/de_1.csv", "work/output/de_2.csv"].map((path) => manifestEntry(path)).map(fileEntry),
            summary: undefined,
        });

        expect(await readNotes(pool, analysisId)).toMatchObject([{ header_path: entryOf("work/output/de_1.csv"), header_columns: ["gene", "padj"] }]);
    });

    it("a search for a column of a group of Parquet tables gives the group, and the notes read no file of the step", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-group-parquet");
        const paths = Array.from({ length: 12 }, (_, i) => `output/de_${i}.parquet`);
        const table = parquetWithColumns(["gene", "padj"]);
        const stepDir = await stepDirWith(Object.fromEntries(paths.map((path) => [`work/${path}`, table])));
        const embedding = recordingEmbedding();
        const deps = makeDeps(pool, embedding, createCapturingLogger());
        const postCtx = makePostCtx(analysisId, { stepDir });
        const artifacts = {
            notes: [
                {
                    target: { kind: "group", id: "group/contrasts", name: "Contrasts", pattern: "output/de_<digits>.parquet" },
                    paths,
                    note: { description: "One contrast.", kind: "result-table" },
                } satisfies OutputNote,
            ],
            entries: paths.map((path) => manifestEntry(`work/${path}`)).map(fileEntry),
            summary: undefined,
        };

        const columns = await register(deps, postCtx, artifacts.entries);
        await rm(stepDir, { recursive: true });
        await writeStepNotes(deps, postCtx, { ...artifacts, columns });

        const [group] = (await search(pool, analysisId, { vector: null, text: "padj" })).filter((hit) => hit.type === "output-group");
        expect(group).toMatchObject({ entry: entryOf("group/contrasts"), why: [{ place: "column" }], headerPath: entryOf("work/output/de_0.parquet") });
        expect(embedding.texts.map((text) => text.split(" | ").at(-1))).toEqual(["gene, padj"]);
    });

    it("a group and a dataset of one name have a note each, and a note counts only the files that the step registered", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-group-keys");
        const note = { description: "A part of the result.", kind: "other" as const };

        await registerAndNote(makeDeps(pool, recordingEmbedding(), createCapturingLogger()), makePostCtx(analysisId), {
            notes: [
                { target: { kind: "group", id: "group/parts", name: "Parts", pattern: "a/…" }, paths: ["a/part_1.csv", "a/x.csv"], note },
                { target: { kind: "group", id: "dataset/parts", name: "Parts", pattern: "parts/" }, paths: ["parts/x.bin"], note },
                { target: { kind: "group", id: "group/gone", name: "Gone", pattern: "tmp/<digits>.csv" }, paths: ["tmp/1.csv"], note },
            ],
            entries: ["a/part_1.csv", "parts/x.bin"].map((path) => manifestEntry(`work/${path}`)).map(fileEntry),
            summary: undefined,
        });

        expect((await readNotes(pool, analysisId)).map((row) => [row.key, row.name, row.pattern, row.files])).toEqual([
            [entryOf("dataset/parts"), "Parts", entryOf("work/parts/"), 1],
            [entryOf("group/parts"), "Parts", entryOf("work/a/…"), 1],
        ]);
    });

    it("the summary of the step is a note that a search finds", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-summary");
        const embedding = recordingEmbedding();

        await registerAndNote(makeDeps(pool, embedding, createCapturingLogger()), makePostCtx(analysisId), {
            notes: [],
            entries: [manifestEntry("summary.md")].map(fileEntry),
            summary: summaryOf("## step summary"),
        });

        expect(embedding.texts).toEqual([`${entryOf("summary.md")} | md | Differential expression | ## step summary`]);
        expect(await search(pool, analysisId, { vector: [0.1, 0.2, 0.3], text: "" })).toMatchObject([
            { type: "summary", entry: entryOf("summary.md"), origin: { runId: RUN_ID, stepId: STEP_ID } },
        ]);
    });
});

describe("a store of a step", () => {
    const NOTE = { description: "The cells after the clustering.", kind: "other" as const };

    it("has one item with its note, and one entry in the outputs of the step", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("step-store");
        const chunks = Array.from({ length: 20 }, (_, i) => `work/output/cells.zarr/c/${i}`);
        const paths = ["work/output/de.csv", "work/output/cells.zarr/zarr.json", ...chunks];
        const stepDir = await stepDirWith({
            "work/output/de.csv": "gene,padj\n",
            "work/output/cells.zarr/zarr.json": '{"zarr_format":3}',
            ...Object.fromEntries(chunks.map((path) => [path, "x"])),
        });
        const artifacts: PostStepArtifacts = {
            notes: [{ target: { kind: "item" }, paths: ["output/cells.zarr"], note: NOTE }],
            entries: await stepEntries(
                stepDir,
                paths.map((path) => manifestEntry(path)),
            ),
            columns: new Map(),
            summary: undefined,
        };

        await registerAndNote(makeDeps(pool, recordingEmbedding(), createCapturingLogger()), makePostCtx(analysisId, { stepDir }), artifacts);

        const { rows } = await pool.query("SELECT path, shape, members FROM cortex_outputs WHERE analysis_id = $1 ORDER BY path", [analysisId]);
        expect(rows).toEqual([
            { path: entryOf("work/output/cells.zarr"), shape: "zarr", members: 21 },
            { path: entryOf("work/output/de.csv"), shape: "file", members: null },
        ]);
        expect((await search(pool, analysisId, { vector: null, text: "cells.zarr" }))[0]).toMatchObject({
            entry: entryOf("work/output/cells.zarr"),
            words: NOTE.description,
            shape: { kind: "dataset", dataset: "zarr", members: 21 },
        });
        expect(collectStepOutputs(artifacts)?.files.map((file) => [file.path, file.description])).toEqual([
            ["work/output/de.csv", ""],
            ["work/output/cells.zarr", NOTE.description],
        ]);
    });
});

describe("the file tree of a step", () => {
    it("holds each file of a 10x folder that also holds another file", async () => {
        const folder = "work/output/s1";
        const files = { "matrix.mtx": "%%MatrixMarket matrix\n", "barcodes.tsv": "A\n", "features.tsv": "G\n", "README.md": "# s1\n" };
        const stepDir = await stepDirWith(Object.fromEntries(Object.entries(files).map(([name, text]) => [`${folder}/${name}`, text])));
        const manifest = Object.keys(files).map((name) => manifestEntry(`${folder}/${name}`));

        const outputs = collectStepOutputs({ notes: [], entries: await stepEntries(stepDir, manifest), columns: new Map(), summary: undefined });

        expect(outputs?.files.map(({ path }) => path)).toEqual([`${folder}/README.md`, folder]);
        expect(new Set(outputs?.tree.map(({ path }) => path))).toEqual(new Set(manifest.map(({ path }) => path)));
    });
});

describe("writeStepNotes — a failure", () => {
    it("an embedding that fails for one text costs only that embedding", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-poisoned");
        const embedding = recordingEmbedding((t) => t.includes("poison description"));

        await registerAndNote(makeDeps(pool, embedding, createCapturingLogger()), makePostCtx(analysisId), {
            notes: [fileNote("output/a.csv", "alpha description"), fileNote("output/poison.csv", "poison description")],
            entries: [manifestEntry("output/a.csv"), manifestEntry("output/poison.csv"), manifestEntry("summary.md")].map(fileEntry),
            summary: summaryOf("## step summary"),
        });

        expect((await readNotes(pool, analysisId)).map((row) => [row.key, row.words, row.embedded])).toEqual([
            [entryOf("output/a.csv"), "alpha description", true],
            [entryOf("output/poison.csv"), "poison description", false],
            [entryOf("summary.md"), "## step summary", true],
        ]);
    });

    it("a provider that is down leaves each item and each note, and a search by the path gives the words", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("notes-provider-down");
        const logger = createCapturingLogger();

        await registerAndNote(
            makeDeps(
                pool,
                recordingEmbedding(() => true),
                logger,
            ),
            makePostCtx(analysisId),
            {
                notes: [fileNote("output/a.csv", "alpha description")],
                entries: [manifestEntry("output/a.csv"), manifestEntry("summary.md")].map(fileEntry),
                summary: summaryOf("## step summary"),
            },
        );

        expect((await search(pool, analysisId, { vector: null, text: "a.csv" }))[0]).toMatchObject({ words: "alpha description", descriptionOf: "item" });
        expect(logger.records.find((r) => r.msg.includes("notes landed with no embedding"))?.fields).toMatchObject({ failed: 2, notes: 2 });
    });

    it("a store that refuses each write throws nothing, and the log names each part that did not land", async () => {
        const logger = createCapturingLogger();
        const down = Object.assign(new Pool(), { query: () => Promise.reject(new Error("the store is down")) });

        await writeStepNotes(makeDeps(down, recordingEmbedding(), logger), makePostCtx(uniqueAnalysisId()), {
            notes: [fileNote("output/a.csv", "alpha description")],
            entries: [manifestEntry("output/a.csv")].map(fileEntry),
            columns: new Map(),
            summary: undefined,
        });

        expect(logger.records.filter((r) => r.msg.includes("did not land")).map((r) => r.fields.part)).toEqual(["notes", "groups"]);
    });
});

describe("generateStepFileMetadata", () => {
    it("lists each output by its path in the working directory of the agent, a log and an object too", async () => {
        const note = { target: { kind: "file", path: "output/cells.h5ad", title: "Cells" }, description: "The cells.", kind: "single-cell" };
        const { provider, calls } = scriptedModel([callTools(toolCall("t1", "submit_file_metadata", { notes: [note] })), reply([text("done")])]);
        const deps = makeDeps(new Pool(), recordingEmbedding(), createCapturingLogger());

        const { notes } = await generateStepFileMetadata(deps, makePostCtx(uniqueAnalysisId(), { withMetadataTool: true, provider }), [
            manifestEntry("work/output/cells.h5ad"),
            manifestEntry("work/logs/run.log", "log"),
        ]);

        const request = JSON.stringify(presentAt(calls, 0).prompt);
        expect(request).toContain("`output/cells.h5ad`");
        expect(request).toContain("`logs/run.log`");
        expect(notes.map((entry) => [entry.paths, entry.note])).toEqual([
            [["output/cells.h5ad"], { title: "Cells", description: "The cells.", kind: "single-cell" }],
        ]);
    });
});

describe("collectStepOutputs", () => {
    it("gives each file its own description, else the description of its group", () => {
        const outputs = collectStepOutputs({
            notes: [
                {
                    target: { kind: "group", id: "g", name: "plots", pattern: "p_<n>.png" },
                    paths: ["p_1.png", "p_2.png"],
                    note: { description: "One gene.", kind: "figure" },
                },
                fileNote("p_2.png", "The gene of interest."),
            ],
            entries: ["p_1.png", "p_2.png", "x.log"].map((path) => manifestEntry(`work/${path}`)).map(fileEntry),
            columns: new Map(),
            summary: undefined,
        });
        expect(outputs?.files.map((file) => file.description)).toEqual(["One gene.", "The gene of interest.", ""]);
    });
});
