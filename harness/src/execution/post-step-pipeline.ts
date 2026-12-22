/**
 * The harness's post-step pipeline — the per-step bookkeeping that runs after a sandbox
 * agent loop finishes: describe the output files, write an interpretive
 * summary, reconcile + register the artifact manifest, and write the notes on
 * the files and the summary, which the search of the project reads. The
 * description and the summary are continuations of the conversation of the
 * step agent.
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
import { describeDbError, type DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { writeFileWithinRoot } from "../lib/fs-helpers.js";

import type { ArtifactRegistry } from "./artifact-registry.js";
import { registerStepArtifacts, type ArtifactRegistrationFailure } from "./artifact-registration.js";
import { reconcileManifestWithDisk } from "./reconcile-manifest.js";
import { generateFileMetadata as coreGenerateFileMetadata, type FileMetadataResult, type OutputNote } from "./artifact-metadata.js";
import { generateStepSummary as coreGenerateStepSummary } from "./step-summary.js";
import { embeddedText, embedNotes, noteText, type NoteToEmbed } from "../notes/embed-notes.js";
import { setItemGroups, upsertNotes } from "../state/file-notes.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { analysisOwnerOf } from "../workspace/item-owner.js";
import { fileFormatOf, isTableFile, readTableColumns } from "../workspace/table-columns.js";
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
    /** Write-side embedder for the notes. */
    readonly embedding: EmbeddingProvider;
    readonly artifactRegistry: ArtifactRegistry;
    /** Workspace-root resolution seam (see workspace/paths.ts). */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly workspaceFs: Pick<WorkspaceFilesystem, "readAccess">;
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
            return `the write of the items of the step failed: ${describeDbError(failure.error)}`;
        case "rejected":
            return failure.message;
    }
}

/**
 * Reconcile the manifest against disk (drop phantoms, rehash) and register the
 * survivors: their items, then the injected `ArtifactRegistry`. Fail-fast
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
    const { input, session, lineageCollector, stepDir } = postCtx;

    const reconciled = await reconcileManifestWithDisk({
        workspaceRoot: await deps.resolveWorkspaceRoot(input.analysisId),
        resourceId: input.analysisId,
        runId: input.runId,
        stepId: input.stepId,
        agentId: input.agentId,
        manifest: [...manifest],
        collector: lineageCollector,
        beyond: {
            pool: deps.pool,
            view: postCtx.startView,
            readAccess: deps.workspaceFs.readAccess,
            session,
            resolveWorkspaceRoot: deps.resolveWorkspaceRoot,
            startedAtFsMs: postCtx.startedAtFsMs,
        },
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
        { title: input.title, dir: stepDir },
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
 * The notes of a step: the words of the agent on each file, dataset, and group, and the summary of the step. A group
 * and a dataset have one note, thus equal files give one hit. `groups` names the group of each file.
 */
async function stepNotes(
    postCtx: PostStepContext,
    artifacts: PostStepArtifacts,
    logger: Logger,
): Promise<{ readonly notes: NoteToEmbed[]; readonly groups: { readonly path: string; readonly key: string }[] }> {
    const { input, stepDir } = postCtx;
    const { summary, reconciledManifest } = artifacts;
    const { runId, stepId, title: stepTitle } = input;
    const below = (stepPath: string): string => `runs/${runId}/${stepId}/${stepPath}`;
    // The notes come before the reconcile, which drops a file that is gone from the disk.
    const registered = new Map(reconciledManifest.map((file) => [workingPath(file.path), file.path] as const));
    const columnsOf = (stepPath: string): Promise<string[] | null> =>
        readTableColumns(stepDir, stepPath).match(
            (names) => names,
            (error) => {
                logger.warn("the header of a table was not read", { path: stepPath, error: error.type });
                return null;
            },
        );

    const notes: NoteToEmbed[] = [];
    const groups: { path: string; key: string }[] = [];
    for (const { target, paths, note } of artifacts.notes) {
        const files = paths.flatMap((path) => registered.get(path) ?? []);
        const [first] = files;
        if (first === undefined) continue;
        if (target.kind === "file") {
            // The other paths of the target are its companions, for example the index of an alignment.
            const path = below(first);
            const columns = await columnsOf(first);
            notes.push({
                note: { target: "item", path, note },
                text: embeddedText([path, note.kind, fileFormatOf(first), stepTitle, noteText(note), columns?.join(", ")]),
            });
            continue;
        }
        const key = below(target.id);
        const [name, inWorkDir] = target.kind === "group" ? [target.name, target.pattern] : [target.path, `${target.path}/`];
        const pattern = below(`${STEP_WORK_DIR}/${inWorkDir}`);
        const table = files.find(isTableFile);
        const columns = table === undefined ? null : await columnsOf(table);
        const header = table === undefined || columns === null ? null : { path: below(table), columns };
        notes.push({
            note: { target: "group", key, name, pattern, files: files.length, note, header },
            step: { runId, stepId, stepTitle },
            text: embeddedText([name, pattern, note.kind, stepTitle, noteText(note), columns?.join(", ")]),
        });
        groups.push(...files.map((file) => ({ path: below(file), key })));
    }
    if (summary && summary.markdown.trim().length > 0) {
        const [path] = stepSummaryPaths(runId, stepId);
        notes.push({
            note: { target: "text", path, words: summary.markdown },
            text: embeddedText([path, fileFormatOf(path), stepTitle, summary.markdown]),
        });
    }
    return { notes, groups };
}

/**
 * Write the notes of a step on the items that its registration wrote. Best-effort (see the project-file-index spec): a
 * failure goes to the log and never fails the step, and a note whose embedding failed lands with none.
 */
export async function writeStepNotes(deps: PostStepPipelineDeps, postCtx: PostStepContext, artifacts: PostStepArtifacts): Promise<void> {
    const { input, session } = postCtx;
    const logger = (deps.logger ?? createNoopLogger()).named("post-step").named("notes").with({ runId: input.runId, stepId: input.stepId });
    const failed = (part: string) => (error: DbError) => {
        logger.warn("a part of the notes of the step did not land", { part, reason: describeDbError(error), ...logger.errorFields(error.cause) });
    };
    const owner = analysisOwnerOf(session.scope);
    const { notes, groups } = await stepNotes(postCtx, artifacts, logger);
    for await (const page of embedNotes({ embedding: deps.embedding, logger }, session, notes)) {
        (await upsertNotes(deps.pool, owner, page)).match(({ refused }) => {
            if (refused > 0) logger.warn("notes with no item", { refused });
        }, failed("notes"));
    }
    (await setItemGroups(deps.pool, owner, groups, { kind: "step", runId: input.runId, stepId: input.stepId })).match(() => undefined, failed("groups"));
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
