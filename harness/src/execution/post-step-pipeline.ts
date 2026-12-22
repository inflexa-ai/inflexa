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
import type { StepSummary } from "../schemas/step-summary.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { describeDbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { writeFileWithinRoot } from "../lib/fs-helpers.js";

import type { ArtifactRegistry } from "./artifact-registry.js";
import { registerStepArtifacts, type ArtifactRegistrationFailure } from "./artifact-registration.js";
import { reconcileManifestWithDisk } from "./reconcile-manifest.js";
import { generateFileMetadata as coreGenerateFileMetadata, type FileMetadataResult, type OutputNote } from "./artifact-metadata.js";
import { generateStepSummary as coreGenerateStepSummary } from "./step-summary.js";
import {
    analysisIndexOwner,
    fileFormatOf,
    fileIndexTier,
    noteText,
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
};

/** A manifest path is relative to the step directory, and the read tools of the step agent resolve a relative path against its working directory. */
function workingPath(stepPath: string): string {
    const prefix = `${STEP_WORK_DIR}/`;
    return stepPath.startsWith(prefix) ? stepPath.slice(prefix.length) : stepPath;
}

/** The product of the file-metadata stage, as its `DBOS.runStep` checkpoints it. The messages let a replay give the summary the same prefix. */
export type StepFileMetadata = FileMetadataResult;

/** Asks the step agent for its notes on the output files. The paths of a note are relative to the working directory of the agent. */
export async function generateStepFileMetadata(
    deps: PostStepPipelineDeps,
    postCtx: PostStepContext,
    manifest: readonly ArtifactManifestEntry[],
): Promise<StepFileMetadata> {
    const { input, session, transcript, agent, fileMetadata } = postCtx;
    return coreGenerateFileMetadata({
        logger: deps.logger,
        provider: deps.provider,
        usageRecorder: deps.usageRecorder,
        toolOutputStore: deps.toolOutputStore,
        session,
        agent,
        cell: fileMetadata,
        transcript,
        files: manifest.map((file) => ({ path: workingPath(file.path), size: file.size })),
        resourceId: input.analysisId,
    });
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
        beyond: { pool: deps.pool, view: postCtx.startView, resolveWorkspaceRoot: deps.resolveWorkspaceRoot, startedAtFsMs: postCtx.startedAtFsMs },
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

/** The note of each file by its working path: its own note first, then the note of its dataset or its group. */
function notesByPath(notes: readonly OutputNote[]): Map<string, OutputNote> {
    const byPath = new Map<string, OutputNote>();
    for (const own of [false, true]) {
        for (const entry of notes) {
            if ((entry.target.kind === "file") !== own) continue;
            for (const path of entry.paths) byPath.set(path, entry);
        }
    }
    return byPath;
}

/**
 * The rows of the files of a step and of its summary. Each file has a row with its facts, and the words of its own note.
 * A group of files has one row with the note of the group, and the row of each file names it, thus equal files give one
 * semantic hit. The column names of a table come from a bounded read of its header.
 */
async function stepFileRows(postCtx: PostStepContext, artifacts: PostStepArtifacts, logger: Logger): Promise<FileIndexFacts[]> {
    const { input, stepDir } = postCtx;
    const { notes, summary, reconciledManifest } = artifacts;
    const dbPathPrefix = `runs/${input.runId}/${input.stepId}/`;
    const byPath = notesByPath(notes);
    // The summary of the host rides as its own row, thus the file rows hold the files of the agent.
    const files = reconciledManifest.filter((file) => file.path !== STEP_SUMMARY_FILE);
    const written = new Set(files.map((file) => workingPath(file.path)));
    const step: Pick<FileIndexFacts, "ownerKind" | "runId" | "stepId" | "stepTitle"> = {
        ownerKind: "run",
        runId: input.runId,
        stepId: input.stepId,
        stepTitle: input.title,
    };

    const fileRow = async (file: ArtifactManifestEntry): Promise<FileIndexFacts> => {
        const found = byPath.get(workingPath(file.path));
        const note = found?.target.kind === "file" ? found.note : undefined;
        const columns = await readTableColumns(stepDir, file.path).match(
            (names) => names,
            (error) => {
                logger.warn("the header of a table was not read", { path: file.path, error: error.type });
                return undefined;
            },
        );
        return {
            type: "output",
            entry: `${dbPathPrefix}${file.path}`,
            ...step,
            tier: fileIndexTier(file.path, found !== undefined),
            description: note === undefined ? undefined : noteText(note),
            dataType: found?.note.kind ?? file.type,
            format: fileFormatOf(file.path),
            sizeBytes: file.size,
            columns,
            details: found === undefined || found.target.kind === "file" ? undefined : { memberOf: `${dbPathPrefix}${found.target.id}` },
        };
    };

    /** A dataset is one thing, thus its row has the shape of the row of a group. */
    const groupRow = ({ target, paths, note }: OutputNote): FileIndexFacts[] => {
        if (target.kind === "file") return [];
        // The note comes before the reconcile, which drops a file that is gone from the disk.
        const count = paths.filter((path) => written.has(path)).length;
        if (count === 0) return [];
        const [name, pattern] = target.kind === "group" ? [target.name, target.pattern] : [target.path, `${target.path}/`];
        const pathPattern = `${dbPathPrefix}${STEP_WORK_DIR}/${pattern}`;
        return [
            {
                type: "output-group",
                entry: `${dbPathPrefix}${target.id}`,
                ...step,
                description: `${name}: ${noteText(note)} (${count} files, ${pathPattern})`,
                dataType: note.kind,
                details: { name, pathPattern, count },
            },
        ];
    };

    const rows: FileIndexFacts[] = notes.flatMap(groupRow);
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
export function collectStepOutputs(artifacts: PostStepArtifacts): StepOutputs | undefined {
    const { notes, summary, reconciledManifest } = artifacts;

    const byPath = notesByPath(notes);

    // The summary rides beside the files as its own part, thus the file list holds the files of the agent.
    const files: StepFileEntry[] = reconciledManifest
        .filter((a) => a.path !== STEP_SUMMARY_FILE)
        .map((a) => ({
            path: a.path,
            size: a.size,
            fileType: a.type,
            description: byPath.get(workingPath(a.path))?.note.description ?? "",
        }));

    const summaryMarkdown = summary?.markdown ?? "";
    if (files.length === 0 && summaryMarkdown.trim().length === 0) {
        return undefined;
    }
    return { files, summaryMarkdown };
}
