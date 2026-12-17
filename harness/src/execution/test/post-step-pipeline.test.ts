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
import type { FileMetadataEntry } from "../artifact-metadata.js";
import { generateStepFileMetadata, vectorIndexStepOutputs, type PostStepPipelineDeps } from "../post-step-pipeline.js";
import type { PostStepArtifacts, PostStepContext, SandboxStepInput } from "../../workflows/sandbox-step.js";
import { presentAt } from "../../lib/present.js";
import { testStepSetup } from "../../catalog/memory.js";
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

function fileEntry(rel: string, description: string, metadata: Record<string, unknown> = {}): FileMetadataEntry {
    return {
        dbPath: `runs/${RUN_ID}/${STEP_ID}/${rel}`,
        description,
        metadata: { role: "step_output", ...metadata },
    };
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
            metadataEntries: [
                fileEntry("work/output/de.csv", "Differential expression of treated against control", {
                    dataType: "differential expression table",
                    format: "csv",
                }),
            ],
            reconciledManifest: [manifestEntry("work/output/de.csv")],
            summary: undefined,
        };

        await vectorIndexStepOutputs(
            makeDeps(pool, embedding, createCapturingLogger()),
            makePostCtx(analysisId, { stepDir, title: "Differential expression" }),
            artifacts,
        );

        expect(embedding.texts).toEqual([
            `${entryOf("work/output/de.csv")} | differential expression table | csv | Differential expression | Differential expression of treated against control | gene, log2FoldChange, padj`,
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
                data_type: "differential expression table",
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
            metadataEntries: [fileEntry("work/figures/volcano.png", "", { dataType: "figure", format: "png" })],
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

    it("indexes a raw file with a deterministic text and the tier raw", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-raw");
        const embedding = recordingEmbedding();
        const artifacts: PostStepArtifacts = {
            metadataEntries: [],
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

    it("indexes the summary of the step as its own row, and the summary file of the manifest as no output", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-summary");
        const embedding = recordingEmbedding();
        const artifacts: PostStepArtifacts = {
            metadataEntries: [],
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
            metadataEntries: [
                fileEntry("output/a.csv", "alpha description"),
                fileEntry("output/poison.csv", "poison description"),
                fileEntry("output/c.csv", "gamma description"),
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
            metadataEntries: [fileEntry("output/a.csv", "alpha description"), fileEntry("output/b.csv", "beta description")],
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
            metadataEntries: [fileEntry("output/a.csv", "alpha description")],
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
            metadataEntries: [fileEntry("output/ok.csv", "fine description"), fileEntry("output/bad.csv", poisonDesc)],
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
        expect(itemWarn?.fields.textLength).toBe(`${entryOf("output/bad.csv")} | output | csv | ${poisonDesc}`.length);
        // ok.csv + summary.md landed; bad.csv did not.
        const summaryWarn = warns.find((r) => r.msg === "[post-step.vector-index] indexed with failures");
        expect(summaryWarn?.fields).toMatchObject({ indexed: 2, failed: 1 });
    });

    it("embeds the rows in batches of 32, and indexes each of them", async () => {
        const analysisId = uniqueAnalysisId();
        const pool = await schema("vec-batches");
        const rels = Array.from({ length: 40 }, (_, i) => `output/f${String(i).padStart(2, "0")}.csv`);
        const artifacts: PostStepArtifacts = {
            metadataEntries: rels.map((rel) => fileEntry(rel, `description of ${rel}`)),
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
    it("names each file by its path in the working directory of the agent, and keys it by its path in the workspace", async () => {
        const analysisId = uniqueAnalysisId();
        const deps = makeDeps(new Pool(), recordingEmbedding(), createCapturingLogger());

        const { entries } = await generateStepFileMetadata(deps, makePostCtx(analysisId), [manifestEntry("work/de/table.csv")]);

        expect(entries).toMatchObject([{ dbPath: `runs/${RUN_ID}/${STEP_ID}/work/de/table.csv`, description: "", metadata: { format: "csv" } }]);
        expect(entries).toHaveLength(1);
    });

    it("names no raw file in the request of the step agent, and gives a raw file no entry", async () => {
        const analysisId = uniqueAnalysisId();
        const { provider, calls } = scriptedModel([
            callTools(
                toolCall("t1", "submit_file_metadata", { files: [{ path: "output/de.csv", description: "The table.", dataType: "table", format: "csv" }] }),
            ),
            reply([text("done")]),
        ]);
        const deps = makeDeps(new Pool(), recordingEmbedding(), createCapturingLogger(), provider);

        const { entries } = await generateStepFileMetadata(deps, makePostCtx(analysisId, { withMetadataTool: true }), [
            manifestEntry("work/output/de.csv"),
            manifestEntry("work/logs/run.log", "log"),
        ]);

        const request = JSON.stringify(presentAt(calls, 0).prompt);
        expect(request).toContain("output/de.csv");
        expect(request).not.toContain("run.log");
        expect(entries.map((entry) => [entry.dbPath, entry.description])).toEqual([[`runs/${RUN_ID}/${STEP_ID}/work/output/de.csv`, "The table."]]);
    });

    it("sends no request when each file of the step is raw", async () => {
        const analysisId = uniqueAnalysisId();
        const { provider, calls } = scriptedModel([]);
        const deps = makeDeps(new Pool(), recordingEmbedding(), createCapturingLogger(), provider);

        const result = await generateStepFileMetadata(deps, makePostCtx(analysisId, { withMetadataTool: true }), [manifestEntry("work/logs/run.log", "log")]);

        expect(result).toEqual({ entries: [], messages: [] });
        expect(calls).toHaveLength(0);
    });
});
