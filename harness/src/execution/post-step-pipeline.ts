/**
 * The harness's post-step pipeline — the per-step bookkeeping that runs after a sandbox
 * agent loop finishes: describe the output files, write an interpretive
 * summary, reconcile + register the artifact manifest, and index the files
 * and the summary into the file index of the project. The description and the
 * summary are continuations of the conversation of the step agent.
 *
 * These leaf bodies are host-neutral: the only place an embedder differs is the
 * injected `ArtifactRegistry` (filesystem vs. external provenance) and the
 * write-side `EmbeddingProvider` (billing). The sandbox-step workflow body owns
 * the orchestration — which stage is `DBOS.runStep`-wrapped, which stage is
 * fail-fast vs. best-effort. This module owns only the stage bodies.
 */

import { join } from "node:path";
import { err, ok, type Result } from "neverthrow";
import type { Querier } from "../state/db.js";

import type { ToolOutputStore } from "../loop/tool-output.js";
import type { LoopMessage } from "../loop/types.js";
import type { ChatProvider, EmbeddingProvider } from "../providers/types.js";
import { STEP_SUMMARY_FILE, STEP_WORK_DIR, stepSummaryPaths, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import type { ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import type { StepSummary } from "../schemas/step-summary.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { describeDbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { writeFileWithinRoot } from "../lib/fs-helpers.js";

import type { ArtifactRegistry } from "./artifact-registry.js";
import { registerStepArtifacts, type ArtifactRegistrationFailure } from "./artifact-registration.js";
import { reconcileManifestWithDisk } from "./reconcile-manifest.js";
import { generateFileMetadata as coreGenerateFileMetadata, type ArtifactForMetadata, type FileMetadataEntry } from "./artifact-metadata.js";
import { generateStepSummary as coreGenerateStepSummary } from "./step-summary.js";
import {
    analysisIndexOwner,
    fileFormatOf,
    fileIndexTier,
    readTableColumns,
    writeFileIndexRows,
    FILE_INDEX_WRITE_BATCH,
    type FileIndexFacts,
} from "../workspace/file-index-writes.js";
import type { PostStepArtifacts, PostStepContext, StepFileEntry, StepOutputs } from "../workflows/sandbox-step.js";

/**
 * The subset of `SandboxStepDeps` the post-step stages consume. The sandbox-step
 * body passes its own `deps` straight through (it is a structural superset).
 */
export type PostStepPipelineDeps = {
    readonly pool: Querier;
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    /** LLM usage-accounting seam for the metadata + summary continuations; omitted falls back to the no-op recorder. */
    readonly usageRecorder?: UsageRecorder;
    /** The store of the task, thus a reference of the task stays readable in the metadata + summary continuations. */
    readonly toolOutputStore?: ToolOutputStore;
    /** The provider of the task, which the metadata and summary follow-up requests extend. */
    readonly provider: ChatProvider;
    /** Write-side embedder for the file index. */
    readonly embedding: EmbeddingProvider;
    readonly artifactRegistry: ArtifactRegistry;
    /** Workspace-root resolution seam (see workspace/paths.ts). */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** The read access of the step, which attests a read of a file of another analysis. */
    readonly workspaceFs: Pick<WorkspaceFilesystem, "readAccess">;
};

/** A manifest path is relative to the step directory, and the read tools of the step agent resolve a relative path against its working directory. */
function workingPath(stepPath: string): string {
    const prefix = `${STEP_WORK_DIR}/`;
    return stepPath.startsWith(prefix) ? stepPath.slice(prefix.length) : stepPath;
}

/** The product of the file-metadata stage, as its `DBOS.runStep` checkpoints it. */
export type StepFileMetadata = {
    /** One entry per manifest file, described or fallback. */
    readonly entries: readonly FileMetadataEntry[];
    /**
     * The file-metadata exchange's messages, empty if none ran. Checkpointed by
     * `DBOS.runStep`, so a replay must give the summary the same prefix.
     */
    readonly messages: readonly LoopMessage[];
};

/**
 * Describes each manifest file that is not raw; a file the model cannot describe gets a deterministic fallback, never a
 * dropped entry. A raw file gets no request: the file index holds its deterministic facts only.
 */
export async function generateStepFileMetadata(
    deps: PostStepPipelineDeps,
    postCtx: PostStepContext,
    manifest: readonly ArtifactManifestEntry[],
): Promise<StepFileMetadata> {
    const { input, session, transcript, agent, fileMetadata } = postCtx;
    const described = manifest.filter((a) => fileIndexTier(a.path) !== "raw");
    if (described.length === 0) return { entries: [], messages: [] };

    const dbPathPrefix = `runs/${input.runId}/${input.stepId}/`;
    const artifactsForMeta: ArtifactForMetadata[] = described.map((a) => ({
        dbPath: `${dbPathPrefix}${a.path}`,
        displayPath: workingPath(a.path),
    }));
    const result = await coreGenerateFileMetadata({
        logger: deps.logger,
        provider: deps.provider,
        usageRecorder: deps.usageRecorder,
        toolOutputStore: deps.toolOutputStore,
        session,
        agent,
        cell: fileMetadata,
        transcript,
        artifacts: artifactsForMeta,
        resourceId: input.analysisId,
        extraMetadata: {
            role: "step_output",
            producerStep: input.stepId,
            producerRun: input.runId,
            producerAgent: input.agentId,
        },
    });
    return { entries: result.entries, messages: result.messages };
}

/**
 * Generates the interpretive step summary, continuing after `metadataMessages`,
 * and writes it to `summary.md` of the step directory. A write failure is non-fatal.
 */
export async function generateStepSummaryAndWrite(
    deps: PostStepPipelineDeps,
    postCtx: PostStepContext,
    manifest: readonly ArtifactManifestEntry[],
    metadataMessages: readonly LoopMessage[],
): Promise<StepSummary | undefined> {
    const { input, session, transcript, agent, stepDir } = postCtx;

    const summary = await coreGenerateStepSummary({
        logger: deps.logger,
        provider: deps.provider,
        usageRecorder: deps.usageRecorder,
        toolOutputStore: deps.toolOutputStore,
        session,
        agent,
        conversation: [...transcript, ...metadataMessages],
        artifactPaths: manifest.map((a) => workingPath(a.path)),
        stepId: input.stepId,
        agentId: input.agentId,
        runId: input.runId,
    });
    if (summary && summary.markdown.trim().length > 0) {
        try {
            // Host-side write into the step's own RW subtree. Confine to the step
            // prefix (not the whole workspace) so a symlink a compromised agent
            // planted cannot redirect it onto a host file — and so this write can
            // never reach the hard-linked `data/` inputs, which are RO by design.
            await writeFileWithinRoot(stepDir, join(stepDir, STEP_SUMMARY_FILE), summary.markdown);
        } catch (err) {
            const logger = (deps.logger ?? createNoopLogger()).named("post-step").named("summary");
            logger.warn("writeFile summary.md failed", {
                runId: input.runId,
                stepId: input.stepId,
                ...logger.errorFields(err),
            });
        }
    }
    return summary;
}

export type StepRegistrationFailure = ArtifactRegistrationFailure | { readonly kind: "rejected"; readonly message: string };

export function describeStepRegistrationFailure(failure: StepRegistrationFailure): string {
    switch (failure.kind) {
        case "refused":
            return `the artifact registry refused the registration: ${failure.refusal.reason}`;
        case "ledger_failed":
            return `the artifact ledger write failed: ${describeDbError(failure.error)}`;
        case "rejected":
            return failure.message;
    }
}

/**
 * Reconcile the manifest against disk (drop phantoms, rehash) and register the
 * survivors with the local ledger + the injected `ArtifactRegistry`. Fail-fast
 * (see the artifact-manifest spec): `externalFailed` counts only the terminal
 * rejections — a rejected output whose bytes exist nowhere but the step tree,
 * plus anything rejected as a consequence of one — so a non-zero count means
 * real outputs went unregistered, and the `err` carries the per-file detail (the
 * OSS filesystem registry returns `externalFailed: 0`, so it never trips). A
 * refusal of the `register` gate and a failed ledger write are the other `err`s.
 * Returns the reconciled manifest.
 */
export async function reconcileAndRegisterStepArtifacts(
    deps: PostStepPipelineDeps,
    postCtx: PostStepContext,
    manifest: readonly ArtifactManifestEntry[],
): Promise<Result<readonly ArtifactManifestEntry[], StepRegistrationFailure>> {
    const { input, session, lineageCollector } = postCtx;

    const reconciled = await reconcileManifestWithDisk({
        workspaceRoot: await deps.resolveWorkspaceRoot(input.analysisId),
        resourceId: input.analysisId,
        runId: input.runId,
        stepId: input.stepId,
        agentId: input.agentId,
        manifest: [...manifest],
        collector: lineageCollector,
        beyond: { pool: deps.pool, readAccess: deps.workspaceFs.readAccess, session, startedAtFsMs: postCtx.startedAtFsMs },
        logger: deps.logger,
    });

    if (reconciled.manifest.length === 0) return ok(reconciled.manifest);

    const registered = await registerStepArtifacts(
        deps.pool,
        deps.artifactRegistry,
        {
            resourceId: input.analysisId,
            runId: input.runId,
            stepId: input.stepId,
            artifacts: reconciled.manifest,
            collector: lineageCollector,
        },
        session,
        deps.logger,
    );
    if (registered.isErr()) return err(registered.error);
    const reg = registered.value;
    if (reg.externalFailed > 0) {
        // The registry commits per leaf and per activity, so accepted and rejected
        // rows arriving together is ordinary and `externalRegistered` is what
        // genuinely landed. Zero of it means this batch registered nothing at all:
        // no row carries an `artifact_id`, so the byte-sync that follows selects
        // none of them and every output stays local-only. That reads as a payload-
        // or credential-shaped rejection rather than a per-file one, so it rides on
        // the message and as its own field.
        const noneRegistered = reg.externalRegistered === 0;
        const detail = reg.failureDetails.map((f) => `${f.path}: ${f.error}`).join("\n  ");
        const msg =
            `[post-step.reconcile] external registration failed for ${input.stepId}: ` +
            `${reg.externalFailed} terminal rejection(s), ${reg.externalRegistered}/${reg.localCount} local artifact(s) registered` +
            (noneRegistered ? " (nothing in this batch registered)" : "") +
            (detail ? `\n  ${detail}` : "");
        // Logged as fields as well as returned: the failure reaches `failStep` as one
        // opaque string, so the per-path rejections are only queryable from here.
        // This is what distinguishes a registry rejection from the attestation
        // throws in `reconcileManifestWithDisk` when a step dies.
        (deps.logger ?? createNoopLogger()).named("post-step").named("reconcile").error("external registration failed", {
            runId: input.runId,
            stepId: input.stepId,
            externalFailed: reg.externalFailed,
            externalRegistered: reg.externalRegistered,
            localCount: reg.localCount,
            noneRegistered,
            failures: reg.failureDetails,
        });
        return err({ kind: "rejected", message: msg });
    }

    return ok(reconciled.manifest);
}

function metadataText(metadata: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
    const value = metadata?.[key];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * The rows of the files of a step and of its summary. The facts of a file come from its metadata entry when the step
 * agent described it, and from its name otherwise. The column names of a table come from a bounded read of its header.
 */
async function stepFileRows(postCtx: PostStepContext, artifacts: PostStepArtifacts, logger: Logger): Promise<FileIndexFacts[]> {
    const { input, stepDir } = postCtx;
    const { metadataEntries, summary, reconciledManifest } = artifacts;
    const dbPathPrefix = `runs/${input.runId}/${input.stepId}/`;
    const entryByPath = new Map(metadataEntries.map((entry) => [entry.dbPath, entry]));
    const step: Pick<FileIndexFacts, "ownerKind" | "runId" | "stepId" | "stepTitle"> = {
        ownerKind: "run",
        runId: input.runId,
        stepId: input.stepId,
        stepTitle: input.title,
    };

    const fileRow = async (file: ArtifactManifestEntry): Promise<FileIndexFacts> => {
        const entry = `${dbPathPrefix}${file.path}`;
        const described = entryByPath.get(entry);
        const columns = await readTableColumns(stepDir, file.path).match(
            (names) => names,
            (error) => {
                logger.warn("the header of a table was not read", { path: file.path, error: error.type });
                return undefined;
            },
        );
        return {
            type: "output",
            entry,
            ...step,
            tier: fileIndexTier(file.path),
            description: described?.description,
            dataType: metadataText(described?.metadata, "dataType") ?? file.type,
            format: metadataText(described?.metadata, "format") ?? fileFormatOf(file.path),
            sizeBytes: file.size,
            columns,
        };
    };

    // The summary of the host rides as its own row, thus the file rows hold the files of the agent.
    const files = reconciledManifest.filter((file) => file.path !== STEP_SUMMARY_FILE);
    const rows: FileIndexFacts[] = [];
    for (let start = 0; start < files.length; start += FILE_INDEX_WRITE_BATCH) {
        rows.push(...(await Promise.all(files.slice(start, start + FILE_INDEX_WRITE_BATCH).map(fileRow))));
    }
    if (summary && summary.markdown.trim().length > 0) {
        const [entry] = stepSummaryPaths(input.runId, input.stepId);
        rows.push({
            type: "summary",
            entry,
            ...step,
            description: summary.markdown,
            format: fileFormatOf(entry),
            sizeBytes: Buffer.byteLength(summary.markdown),
        });
    }
    return rows;
}

/**
 * Index the files of a step and its summary into the file index of the project, under the analysis and the project of
 * the session. Best-effort (see the artifact-manifest spec): indexing degrades without failing the step. A row that
 * the embedding or the store refuses costs only itself, and the log carries the counts.
 */
export async function vectorIndexStepOutputs(deps: PostStepPipelineDeps, postCtx: PostStepContext, artifacts: PostStepArtifacts): Promise<void> {
    const { input, session } = postCtx;
    const logger = (deps.logger ?? createNoopLogger()).named("post-step").named("vector-index").with({ runId: input.runId, stepId: input.stepId });
    const rows = await stepFileRows(postCtx, artifacts, logger);
    await writeFileIndexRows({ pool: deps.pool, embedding: deps.embedding, logger }, analysisIndexOwner(session.scope), session, rows);
}

/**
 * Assemble the step-detail payload (file tree, summary markdown, output file
 * descriptions) from the threaded post-step products. Pure — returns
 * `undefined` when nothing was produced.
 */
export function collectStepOutputs(postCtx: PostStepContext, artifacts: PostStepArtifacts): StepOutputs | undefined {
    const { input } = postCtx;
    const { metadataEntries, summary, reconciledManifest } = artifacts;

    const dbPathPrefix = `runs/${input.runId}/${input.stepId}/`;
    const descByPath = new Map<string, string>();
    for (const e of metadataEntries) {
        const rel = e.dbPath.startsWith(dbPathPrefix) ? e.dbPath.slice(dbPathPrefix.length) : e.dbPath;
        descByPath.set(rel, e.description);
    }

    // The summary rides beside the files as its own part, thus the file list holds the files of the agent.
    const files: StepFileEntry[] = reconciledManifest
        .filter((a) => a.path !== STEP_SUMMARY_FILE)
        .map((a) => ({
            path: a.path,
            size: a.size,
            fileType: a.type,
            description: descByPath.get(a.path) ?? "",
        }));

    const summaryMarkdown = summary?.markdown ?? "";
    if (files.length === 0 && summaryMarkdown.trim().length === 0) {
        return undefined;
    }
    return { files, summaryMarkdown };
}
