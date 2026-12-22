/**
 * The file index stage of a step (`vectorIndexStepOutputs`) and the metadata request (`generateStepFileMetadata`).
 *
 * The stage is best-effort and degrades per row: one rejected embedding costs only its own row while every other file
 * and the step summary still land, and the step never fails. A partial index returns fewer search hits rather than an
 * error, so these tests read what landed in `cortex_file_index` and the text that the embedder received — and, for the
 * observability case where a log line is the only signal, the captured records.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { errAsync, okAsync } from "neverthrow";
import { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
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
import type { ArtifactRegistry } from "../artifact-registry.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import type { OutputNote } from "../artifact-metadata.js";
import { collectStepOutputs, generateStepFileMetadata, vectorIndexStepOutputs, type PostStepPipelineDeps } from "../post-step-pipeline.js";
import type { PostStepArtifacts, PostStepContext, SandboxStepInput } from "../../workflows/sandbox-step.js";
import { presentAt } from "../../lib/present.js";
import { testStepSetup } from "../../catalog/memory.js";
import { searchFileIndex } from "../../state/file-index.js";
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
    over: { readonly stepDir?: string; readonly title?: string; readonly withMetadataTool?: boolean } = {},
): PostStepContext {
    const input: SandboxStepInput = {
        setup: testStepSetup(),
        analysisId,
        runId: RUN_ID,
        stepId: STEP_ID,
        title: over.title,
        agentId: AGENT_ID,
        runSession: { ...makeRunSession(analysisId), runFrame: { runId: RUN_ID, stepId: STEP_ID } },
        level: 0,
        prompt: "",
    };
    const fileMetadata = createFileMetadataCell();
    return {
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

// The post-step seams this suite never drives refuse loudly instead of carrying a cast.
const refusingRegistry: ArtifactRegistry = {
    register() {
        throw new Error("artifactRegistry: not driven by this test");
    },
    sync() {
        throw new Error("artifactRegistry.sync: not driven by this test");
    },
};

function makeDeps(pool: Pool, embedding: EmbeddingProvider, logger: Logger, provider: ChatProvider = unusedChatProvider()): PostStepPipelineDeps {
    return {
        pool,
        logger,
        embedding,
        provider,
        artifactRegistry: refusingRegistry,
        resolveWorkspaceRoot: (id) => Promise.resolve(id),
    };
}

/** An embedder that records each text, and rejects each batch that holds a text matching `poison`. */
function recordingEmbedding(poison: (text: string) => boolean = () => false): EmbeddingProvider & { readonly texts: string[]; readonly batches: number[] } {
    const texts: string[] = [];
    const batches: number[] = [];
    return {
        texts,
        batches,
        dimensions: 3,
        embed: (inputs) => {
            batches.push(inputs.length);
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
    return { target: { kind: "file" }, paths: [path], note: { description, kind: "result-table" } };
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

type IndexedRow = {
    entry: string;
    type: string;
    project_id: string;
    owner_kind: string;
    run_id: string;
    step_id: string;
    step_title: string | null;
    tier: string | null;
    description: string;
    data_type: string | null;
    format: string | null;
    columns: string[] | null;
};

/** What landed in the file index for the analysis. */
async function readIndex(pool: Pool, analysisId: string): Promise<IndexedRow[]> {
    const { rows } = await pool.query<IndexedRow>(
        `SELECT f.entry, f.type, p.project_id, f.owner_kind, f.run_id, f.step_id, f.step_title, f.tier, f.description, f.data_type, f.format, f.columns
         FROM cortex_file_index f JOIN cortex_file_index_projects p ON p.analysis_id = f.analysis_id
         WHERE f.analysis_id = $1 ORDER BY f.entry`,
        [analysisId],
    );
    return rows;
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
async function stepDirWith(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "post-step-index-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    for (const [rel, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, rel)), { recursive: true });
        await writeFile(join(dir, rel), content);
    }
    return dir;
}

describe("vectorIndexStepOutputs — the rows of a step", () => {
    it("embeds the facts of a table: the path, the data type, the format, the step title, the description, and the column names", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-table");
        const stepDir = await stepDirWith({ "work/output/de.csv": "gene,log2FoldChange,padj\nTP53,2.1,0.001\n" });
        const embedding = recordingEmbedding();
        const artifacts: PostStepArtifacts = {
            notes: [fileNote("output/de.csv", "Differential expression of treated against control")],
            reconciledManifest: [manifestEntry("work/output/de.csv")],
            summary: undefined,
        };

        await vectorIndexStepOutputs(
            makeDeps(pool, embedding, createCapturingLogger()),
            makePostCtx(analysisId, { stepDir, title: "Differential expression" }),
            artifacts,
        );

        expect(embedding.texts).toEqual([
            `${entryOf("work/output/de.csv")} | result-table | csv | Differential expression | Differential expression of treated against control | gene, log2FoldChange, padj`,
        ]);
        expect(await readIndex(pool, analysisId)).toEqual([
            {
                entry: entryOf("work/output/de.csv"),
                type: "output",
                project_id: PROJECT_ID,
                owner_kind: "run",
                run_id: RUN_ID,
                step_id: STEP_ID,
                step_title: "Differential expression",
                tier: null,
                description: "Differential expression of treated against control",
                data_type: "result-table",
                format: "csv",
                columns: ["gene", "log2FoldChange", "padj"],
            },
        ]);
    });

    it("embeds no stand-in text for a file that the step agent did not describe", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-undescribed");
        const embedding = recordingEmbedding();
        const artifacts: PostStepArtifacts = {
            notes: [],
            reconciledManifest: [manifestEntry("work/figures/volcano.png", "figure")],
            summary: undefined,
        };

        await vectorIndexStepOutputs(
            makeDeps(pool, embedding, createCapturingLogger()),
            makePostCtx(analysisId, { title: "Differential expression" }),
            artifacts,
        );

        expect(embedding.texts).toEqual([`${entryOf("work/figures/volcano.png")} | figure | png | Differential expression`]);
        expect(await readIndex(pool, analysisId)).toMatchObject([{ description: "", data_type: "figure", format: "png", tier: null }]);
    });

    it("indexes a raw file with no note with a deterministic text and the tier raw", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-raw");
        const embedding = recordingEmbedding();
        const artifacts: PostStepArtifacts = {
            notes: [],
            reconciledManifest: [manifestEntry("work/logs/run.log", "log"), manifestEntry("work/output/adata.h5ad")],
            summary: undefined,
        };

        await vectorIndexStepOutputs(makeDeps(pool, embedding, createCapturingLogger()), makePostCtx(analysisId, { title: "QC" }), artifacts);

        expect(embedding.texts).toEqual([`${entryOf("work/logs/run.log")} | log | QC`, `${entryOf("work/output/adata.h5ad")} | output | h5ad | QC`]);
        expect((await readIndex(pool, analysisId)).map((row) => [row.entry, row.tier, row.description])).toEqual([
            [entryOf("work/logs/run.log"), "raw", ""],
            [entryOf("work/output/adata.h5ad"), "raw", ""],
        ]);
    });

    it("an object with a note is in the default search, and equal outputs give one hit", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-notes");
        const plots = Array.from({ length: 40 }, (_, i) => `figures/umap_${i}.png`);
        const artifacts: PostStepArtifacts = {
            notes: [
                {
                    target: { kind: "group", id: "group/umap-of-a-gene", name: "UMAP of a gene", pattern: "figures/umap_<digits>.png" },
                    paths: plots,
                    note: { description: "The UMAP colored by one gene.", kind: "figure" },
                },
                {
                    target: { kind: "file" },
                    paths: ["output/clustered.h5ad"],
                    note: { description: "The clustered cells.", kind: "single-cell", watchOut: "X is log-normalized." },
                },
            ],
            reconciledManifest: [...plots, "output/clustered.h5ad", "output/tmp.rds"].map((path) => manifestEntry(`work/${path}`)),
            summary: undefined,
        };

        await vectorIndexStepOutputs(makeDeps(pool, recordingEmbedding(), createCapturingLogger()), makePostCtx(analysisId), artifacts);

        const { hits } = (
            await searchFileIndex(pool, {
                reach: { kind: "analysis", projectId: PROJECT_ID, analysisId, indexRootIds: [] },
                vector: [0.1, 0.2, 0.3],
                text: "",
                limit: 50,
            })
        )._unsafeUnwrap();
        expect(hits.map((hit) => [hit.type, hit.entry]).sort()).toEqual([
            ["output", entryOf("work/output/clustered.h5ad")],
            ["output-group", entryOf("group/umap-of-a-gene")],
        ]);
        expect(hits.find((hit) => hit.type === "output")?.description).toBe("The clustered cells. Watch out: X is log-normalized.");
        expect(hits.find((hit) => hit.type === "output-group")?.details).toEqual({
            name: "UMAP of a gene",
            count: 40,
            pathPattern: entryOf("work/figures/umap_<digits>.png"),
        });
        expect(hits.some((hit) => hit.entry.endsWith("tmp.rds"))).toBe(false);
    });

    it("a group and a dataset of one name have a row each, and a row counts only the files that are on the disk", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-group-keys");
        const note = { description: "A part of the result.", kind: "other" as const };
        const artifacts: PostStepArtifacts = {
            notes: [
                { target: { kind: "group", id: "group/parts", name: "Parts", pattern: "a/…" }, paths: ["a/part_1.csv", "a/x.csv"], note },
                { target: { kind: "dataset", id: "dataset/parts", path: "parts" }, paths: ["parts/x.bin"], note },
                { target: { kind: "group", id: "group/gone", name: "Gone", pattern: "tmp/<digits>.csv" }, paths: ["tmp/1.csv"], note },
            ],
            reconciledManifest: ["a/part_1.csv", "parts/x.bin"].map((path) => manifestEntry(`work/${path}`)),
            summary: undefined,
        };

        await vectorIndexStepOutputs(makeDeps(pool, recordingEmbedding(), createCapturingLogger()), makePostCtx(analysisId), artifacts);

        const groups = (await readIndex(pool, analysisId)).filter((row) => row.type === "output-group");
        expect(groups.map((row) => row.entry).sort()).toEqual([entryOf("dataset/parts"), entryOf("group/parts")]);
        expect(groups.every((row) => row.description.includes("(1 files, "))).toBe(true);
    });

    it("indexes the summary of the step as its own row, and the summary file of the manifest as no output", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-summary");
        const embedding = recordingEmbedding();
        const artifacts: PostStepArtifacts = {
            notes: [],
            reconciledManifest: [manifestEntry("summary.md")],
            summary: summaryOf("## step summary"),
        };

        await vectorIndexStepOutputs(makeDeps(pool, embedding, createCapturingLogger()), makePostCtx(analysisId), artifacts);

        expect(embedding.texts).toEqual([`${entryOf("summary.md")} | md | ## step summary`]);
        expect((await readIndex(pool, analysisId)).map((row) => [row.entry, row.type, row.description])).toEqual([
            [entryOf("summary.md"), "summary", "## step summary"],
        ]);
    });
});

describe("vectorIndexStepOutputs — per-row isolation", () => {
    it("one poisoned file description costs only its own row; the rest and the summary still land", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-poisoned-file");
        const artifacts: PostStepArtifacts = {
            notes: [
                fileNote("output/a.csv", "alpha description"),
                fileNote("output/poison.csv", "poison description"),
                fileNote("output/c.csv", "gamma description"),
            ],
            reconciledManifest: [manifestEntry("output/a.csv"), manifestEntry("output/poison.csv"), manifestEntry("output/c.csv")],
            summary: summaryOf("## step summary"),
        };
        const deps = makeDeps(
            pool,
            recordingEmbedding((t) => t.includes("poison description")),
            createCapturingLogger(),
        );

        // Direct await: a throw here would fail the test — the stage must swallow.
        await vectorIndexStepOutputs(deps, makePostCtx(analysisId), artifacts);

        expect((await readIndex(pool, analysisId)).map((row) => row.entry)).toEqual([entryOf("output/a.csv"), entryOf("output/c.csv"), entryOf("summary.md")]);
    });

    it("a poisoned summary still lands every file", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-poisoned-summary");
        const artifacts: PostStepArtifacts = {
            notes: [fileNote("output/a.csv", "alpha description"), fileNote("output/b.csv", "beta description")],
            reconciledManifest: [manifestEntry("output/a.csv"), manifestEntry("output/b.csv")],
            summary: summaryOf("## poisoned summary"),
        };
        const deps = makeDeps(
            pool,
            recordingEmbedding((t) => t.includes("## poisoned summary")),
            createCapturingLogger(),
        );

        await vectorIndexStepOutputs(deps, makePostCtx(analysisId), artifacts);

        expect((await readIndex(pool, analysisId)).map((row) => row.entry)).toEqual([entryOf("output/a.csv"), entryOf("output/b.csv")]);
    });

    it("a store that refuses each write indexes nothing, does not throw, and logs the counts", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-store-failure");
        // A pool that rejects every query; the real schema pool below is untouched.
        const brokenPool = Object.assign(new Pool(), { query: () => Promise.reject(new Error("the store is down")) });
        const logger = createCapturingLogger();
        const artifacts: PostStepArtifacts = {
            notes: [fileNote("output/a.csv", "alpha description")],
            reconciledManifest: [manifestEntry("output/a.csv")],
            summary: summaryOf("## step summary"),
        };

        await vectorIndexStepOutputs(makeDeps(brokenPool, recordingEmbedding(), logger), makePostCtx(analysisId), artifacts);

        expect(await readIndex(pool, analysisId)).toHaveLength(0);
        const summary = logger.records.find((r) => r.msg === "[post-step.vector-index] indexed with failures");
        expect(summary?.fields).toMatchObject({ indexed: 0, failed: 2 });
    });

    it("logs each per-row failure with its entry and text length, and a summary with the counts", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-observability");
        const poisonDesc = "poison description body";
        const logger = createCapturingLogger();
        const artifacts: PostStepArtifacts = {
            notes: [fileNote("output/ok.csv", "fine description"), fileNote("output/bad.csv", poisonDesc)],
            reconciledManifest: [manifestEntry("output/ok.csv"), manifestEntry("output/bad.csv")],
            summary: summaryOf("## good summary"),
        };

        await vectorIndexStepOutputs(
            makeDeps(
                pool,
                recordingEmbedding((t) => t.includes(poisonDesc)),
                logger,
            ),
            makePostCtx(analysisId),
            artifacts,
        );

        const warns = logger.records.filter((r) => r.level === "warn");
        const itemWarn = warns.find((r) => r.msg === "[post-step.vector-index] indexing failed");
        expect(itemWarn?.fields.entry).toBe(entryOf("output/bad.csv"));
        expect(itemWarn?.fields.textLength).toBe(`${entryOf("output/bad.csv")} | result-table | csv | ${poisonDesc}`.length);
        // ok.csv + summary.md landed; bad.csv did not.
        const summaryWarn = warns.find((r) => r.msg === "[post-step.vector-index] indexed with failures");
        expect(summaryWarn?.fields).toMatchObject({ indexed: 2, failed: 1 });
    });

    it("embeds the rows in batches of 32, and indexes each of them", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-batches");
        const rels = Array.from({ length: 40 }, (_, i) => `output/f${String(i).padStart(2, "0")}.csv`);
        const artifacts: PostStepArtifacts = {
            notes: rels.map((rel) => fileNote(rel, `description of ${rel}`)),
            reconciledManifest: rels.map((rel) => manifestEntry(rel)),
            summary: summaryOf("## step summary"),
        };
        const embedding = recordingEmbedding();

        await vectorIndexStepOutputs(makeDeps(pool, embedding, createCapturingLogger()), makePostCtx(analysisId), artifacts);

        expect(embedding.batches).toEqual([32, 9]);
        expect(await readIndex(pool, analysisId)).toHaveLength(41);
    });
});

describe("generateStepFileMetadata", () => {
    it("lists each output by its path in the working directory of the agent, a log and an object too", async () => {
        const note = { target: { kind: "file", path: "output/cells.h5ad" }, description: "The cells.", kind: "single-cell" };
        const { provider, calls } = scriptedModel([callTools(toolCall("t1", "submit_file_metadata", { notes: [note] })), reply([text("done")])]);
        const deps = makeDeps(new Pool(), recordingEmbedding(), createCapturingLogger(), provider);

        const { notes } = await generateStepFileMetadata(deps, makePostCtx(uniqueAnalysisId(), { withMetadataTool: true }), [
            manifestEntry("work/output/cells.h5ad"),
            manifestEntry("work/logs/run.log", "log"),
        ]);

        const request = JSON.stringify(presentAt(calls, 0).prompt);
        expect(request).toContain("`output/cells.h5ad`");
        expect(request).toContain("`logs/run.log`");
        expect(notes.map((entry) => [entry.paths, entry.note.description])).toEqual([[["output/cells.h5ad"], "The cells."]]);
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
            reconciledManifest: ["p_1.png", "p_2.png", "x.log"].map((path) => manifestEntry(`work/${path}`)),
            summary: undefined,
        });
        expect(outputs?.files.map((file) => file.description)).toEqual(["One gene.", "The gene of interest.", ""]);
    });
});
