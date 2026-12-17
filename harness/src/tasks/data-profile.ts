/**
 * Data-profile DBOS workflow — scans the already-staged input tree, runs the
 * data-profiler sandbox agent over the scan, and indexes the profile's groups,
 * dimensions, and annotated members into the file index of the project. Inputs are staged under `data/inputs/` by the embedder before the
 * run (see the data-profile-init spec); the body assumes a populated tree and never
 * downloads.
 *
 * Recoverable: a crashed Cortex pod resumes the workflow from the DBOS step
 * cache. The run authorization is minted at the async edge (`triggerDataProfile`)
 * and rides in `input.runSession`; the body never mints. The body revokes the
 * authorization on every terminal path.
 *
 * The `cortex_analysis_state.data_profile_status` ledger (claimed via
 * `tryStartDataProfile` / `tryRerunDataProfile` / `tryRetryDataProfile`)
 * still drives the UI status and the trigger's return value. Concurrent
 * triggers dedup via the ledger CAS (only one `tryStart/tryRerun/tryRetry`
 * UPDATE wins); each winning attempt starts a workflow under a per-attempt id.
 */

import { runOutside } from "../background/promote.js";
import { putItem } from "../inbox/items.js";
import { describeDbError, type Connectable, type DbError } from "../lib/db-result.js";
import type { KindRegistry } from "../inbox/kinds.js";
import type { ScriptRuntime } from "../tools/script/run-script.js";
import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { randomUUID } from "node:crypto";
import { ResultAsync, err, ok, type Result } from "neverthrow";

import { forStep, forSubAgent, type AuthContext, type RunSession } from "../auth/types.js";
import { presentAt, presentFirst } from "../lib/present.js";
import { collapseWhitespace } from "../lib/text.js";
import type { EnvironmentStorePaths } from "../config/environment-stores.js";
import type { ExtendAnalysisFarm } from "../sandbox/types.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import type { RunLauncher } from "../execution/run-launcher.js";
import type { StagedInputSummary } from "../execution/staged-input.js";
import { buildProfilerAgent } from "../agents/sandbox/index.js";
import { catalogOf, type CatalogServices } from "../catalog/equip.js";
import { ownerOf } from "../catalog/owner.js";
import { blockerOf, createReportBlockerToolFor, REPORT_TOOL_ID } from "../tools/sandbox/report-blocker.js";
import type { SandboxAgentDeps } from "../agents/sandbox/shared.js";
import { runWithSalvage, type LoopStep } from "../loop/run-loop.js";
import { recordedInputOf } from "../loop/tool-adapter.js";
import type { ToolOutputStore } from "../loop/tool-output.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Querier } from "../state/db.js";
import { deliverNotice, passGate, type GateRefusal, type NoticeFailure } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { unwrapOrThrow } from "../lib/result.js";
import { defineTool, type Tool, type ToolError } from "../tools/define-tool.js";
import type { ChatProvider, EmbeddingProvider } from "../providers/types.js";
import type { ResourceSpec } from "../config/resource-limits.js";
import { renderIndexRootWorkspace, renderResources, renderSandbox, renderTurnBudget, renderWorkspace } from "../prompts/briefing.js";
import type { BoundLease, SandboxLeases } from "../sandbox/leases.js";
import { buildPausing, workPause } from "../workflows/pause.js";
import { clearPausesOfWork, type PauseOwner } from "../state/paused-work.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { STAGED_INPUT_ROOT, toSandboxPath, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import { PROJECT_ROOT } from "../workspace/read-access.js";

import { DATA_PROFILE_RESOURCES } from "../sandbox/estimate-data-profile-resources.js";
import { generateExecutionId } from "../sandbox/execution-id.js";
import { replaceFileIndexProfile, type FileIndexOwner, type FileIndexProfileRow } from "../state/file-index.js";
import { analysisIndexOwner, fileIndexText, isTableFile, tableColumnsOfHandle, type FileIndexProfileFacts } from "../workspace/file-index-writes.js";
import type { ReadAccess } from "../workspace/read-access.js";
import { z } from "zod";

import { ProfileSubmissionSchema, type ProfileSubmission } from "../schemas/data-profile-schemas.js";
import { decodedInSandboxFirst, decodesInSandbox, readHeaders, type ReadoutTargetSpec } from "../input-scan/enrich.js";
import { detectSets } from "../input-scan/detect-sets.js";
import { buildSetMenu, renderSetMenu, type SetMenu } from "../input-scan/menu.js";
import { readoutTargets, type ReadoutTarget } from "../input-scan/readout-budget.js";
import type { DetectedSets } from "../input-scan/set-types.js";
import { scanInputTree } from "../input-scan/scan.js";
import type { HeaderReadout, InputScan } from "../input-scan/types.js";
import type { DataProfileDimension, DataProfileGroup, DataProfileProbeReport } from "../contracts/data-profile.js";
import { buildProfileIndexRows } from "./data-profile-index.js";
import { absorbRecipe, renderAbsorbDelta, type AbsorbKind, type AbsorbOutcome } from "./data-profile-absorb.js";
import { formatResolutionErrors, resolveProfileSubmission, type ProfileResolution, type ResolvedGroup } from "./data-profile-resolve.js";
import {
    completeDataProfile,
    completeEmptyDataProfile,
    failDataProfile,
    loadDataProfileStatus,
    loadSeedInputCount,
    recordDataProfileUser,
    recordDataProfileWorkflowId,
    tryRerunDataProfile,
    tryStartDataProfile,
    type DataProfileInputSignature,
    type DataProfileResult,
    type DataProfileTerminalWrite,
} from "../state/index.js";
import { elapsedSinceIso, recordRunCompleted } from "../lib/metrics.js";
import { createProfileActivityEmitter, type ProfileActivityEmitter } from "./data-profile-activity.js";
// The run literal is declared in `contracts/` — a consumer reads it back off recorded usage, and this
// module is unimportable to one that only wants the string (see the constant's own doc).
import { DATA_PROFILE_RUN_LITERAL } from "../contracts/data-profile.js";

export const DATA_PROFILE_STEP_LITERAL = "profile" as const;
export const DATA_PROFILE_AGENT_ID = "data-profiler" as const;

/** Index rows embedded per round trip: one page of the replace of the profile rows. */
const INDEX_BATCH_SIZE = 256;

const SUBMIT_PROFILE_TOOL_ID = "submit_profile";

/** The honest exit of the profiler: the profile fails with the reason, and no profile is recorded. */
const PROFILE_REPORT_TOOL = createReportBlockerToolFor({
    blockedWhen:
        "Ends the data profile with no profile, and the profile fails with your reason. Call it when no profile can describe the data: " +
        "the inputs are corrupt or unreadable, or the sandbox cannot read them. Do not submit a profile that you do not believe.",
});

/** What one call of `submit_profile` tells the agent. */
const SubmitOutcomeSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("needs_repair"), detail: z.string() }),
    z.object({
        status: z.literal("accepted"),
        groups: z.number(),
        keptFiles: z.number(),
        unclassifiedFiles: z.number(),
        unresolvedOperations: z.number(),
    }),
]);

type SubmitOutcome = z.infer<typeof SubmitOutcomeSchema>;

/** What a profile covers: the staged inputs of an analysis, or the staged files of a source. */
export type ProfilerSeedFrame = { readonly analysisId: string } | { readonly indexRootId: string };

/**
 * The first message of the profiler. No scheduler composes a briefing for it, thus this message is its briefing: the
 * system prompt names no paths, because it is static for each agent type. The workspace frame and the resource budget
 * use the same words as the step briefing.
 */
export function composeProfilerSeed(
    args: ProfilerSeedFrame & {
        /** The in-sandbox working directory of the profiler. */
        readonly workingDir: string;
        /** The size of the sandbox that the body leased. Absent: the profile holds no sandbox. */
        readonly resources: ResourceSpec | undefined;
        /** The request cap of the loop of the profiler. */
        readonly maxRequests: number;
        readonly menu: SetMenu;
        readonly absorb: AbsorbOutcome;
    },
): string {
    const frame =
        "analysisId" in args
            ? {
                  task: `Profile the input data for this analysis: say what the dataset is, so planning can proceed.`,
                  workspace: renderWorkspace({ analysisId: args.analysisId, workingDir: args.workingDir }),
                  root: STAGED_INPUT_ROOT,
              }
            : {
                  task: `Profile the staged files of this source: say what the dataset is, so planning can proceed.`,
                  workspace: renderIndexRootWorkspace({ indexRootId: args.indexRootId, workingDir: args.workingDir }),
                  root: `${PROJECT_ROOT}/${args.indexRootId}`,
              };
    return [
        frame.task,
        ``,
        frame.workspace,
        ``,
        args.resources === undefined ? renderSandbox({ of: "profile", size: DATA_PROFILE_RESOURCES }) : renderResources(args.resources),
        ``,
        renderTurnBudget(args.maxRequests),
        ``,
        renderSetMenu(args.menu, frame.root),
        ``,
        ...(args.absorb.kind === "partial"
            ? [renderAbsorbDelta(args.absorb), ``]
            : [
                  `Author the dataset's groups as operations on this menu: \`use\` a set, \`split\` one by a slot or by a`,
                  `value mapping, \`merge\` several, or \`group\` explicit paths the scan left over. Membership and counts`,
                  `are computed from your operations — you do not state them. Inspect one example file per group where a`,
                  `description needs content the scan did not capture, then deliver the groups with \`submit_profile\`.`,
              ]),
    ].join("\n");
}

/** The terminal tool of the profiler: it resolves the operations of a submission against the scan and the menu. */
export function createSubmitProfileTool(detected: DetectedSets, menu: SetMenu): Tool<ProfileSubmission, SubmitOutcome> {
    return defineTool({
        id: SUBMIT_PROFILE_TOOL_ID,
        description:
            "Submit the profiling results. Call this tool after completing all profiling work — it resolves your " +
            "operations against the scan, computes every group's membership and counts, and checks the profile. " +
            "A submission whose operations do not resolve, or that leaves kept files unclaimed, comes back with " +
            "the errors; the repair is a FULL resubmit of the whole operation list. The last accepted submission is the profile.",
        inputSchema: ProfileSubmissionSchema,
        view: "none",
        describeCall: "none",
        execute: (input): Promise<Result<SubmitOutcome, ToolError>> => {
            const resolution = resolveProfileSubmission(input, detected, menu, { finalRound: false });
            if (resolution.errors.length > 0 || resolution.unclaimed.length > 0) {
                return Promise.resolve(ok({ status: "needs_repair", detail: formatResolutionErrors(resolution) }));
            }
            return Promise.resolve(
                ok({
                    status: "accepted",
                    groups: resolution.groups.length,
                    keptFiles: resolution.partition.keptFiles,
                    unclassifiedFiles: resolution.partition.unclassifiedFiles,
                    unresolvedOperations: resolution.errors.length,
                }),
            );
        },
    });
}

/** The submissions of a run, in call order, with the outcome that the tool gave each one. */
function profileSubmissions(steps: readonly LoopStep[]): { readonly submission: ProfileSubmission; readonly accepted: boolean }[] {
    const submissions: { submission: ProfileSubmission; accepted: boolean }[] = [];
    for (const step of steps) {
        for (const call of step.calls) {
            if (call.toolName !== SUBMIT_PROFILE_TOOL_ID || call.output?.outcome !== "ok") continue;
            const submission = recordedInputOf(ProfileSubmissionSchema, call.input);
            const outcome = SubmitOutcomeSchema.safeParse(call.output.value);
            if (submission === undefined || !outcome.success) continue;
            submissions.push({ submission, accepted: outcome.data.status === "accepted" });
        }
    }
    return submissions;
}

/**
 * The submission that the profile records: the last accepted one, else the last one. A repair is a FULL
 * resubmit — nothing merges into the prior attempt. The last submission of a run with no accepted one
 * resolves as final: an operation that still does not resolve produces no group, and its members land in
 * the visible `unclassified` group rather than blocking a profile that gates planning.
 */
function selectedSubmission(
    steps: readonly LoopStep[],
): { readonly submission: ProfileSubmission; readonly accepted: boolean; readonly count: number } | undefined {
    const submissions = profileSubmissions(steps);
    const chosen = submissions.filter((entry) => entry.accepted).at(-1) ?? submissions.at(-1);
    return chosen === undefined ? undefined : { ...chosen, count: submissions.length };
}

/** The settle of one profile claim: the ledger row left `running`, and the terminal write stamped it. */
export type DataProfileSettlement = {
    readonly analysisId: string;
    readonly status: "completed" | "failed";
    /** The `data_profile_completed_at` that the terminal write stamped, as an ISO 8601 string. */
    readonly completedAt: string;
};

/** The notice of a profile settle. The workflow body calls it one time for each settled claim. */
export type NotifyDataProfileSettled = (settlement: DataProfileSettlement) => ResultAsync<void, NoticeFailure>;

/** The body's construction-time deps — closed over at registration. */
export type DataProfileDeps = EnvironmentStorePaths & {
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    readonly provider: ChatProvider;
    /** The store. The replace of the rows of a profile in the file index runs in one transaction of it. */
    readonly pool: Querier & Connectable;
    /** The sandbox module. The profile acquires its lease from it, and its agent runs commands on that lease. */
    readonly leases: SandboxLeases;
    readonly workspaceFs: WorkspaceFilesystem;
    /** Workspace-root resolution seam (see workspace/paths.ts). */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** Model id — provenance / metric label; the provider owns the wire model. */
    readonly model: string;
    readonly runAuthorizer: RunAuthorizer;
    /** The agent catalog: the profiler takes its attachments from it. */
    readonly services: CatalogServices;
    /**
     * Write-side embedder for the file index. An instance, not endpoint
     * config: the host composes its own realization (cloud endpoint, local
     * in-process model, …) — matching every other write-side workflow dep.
     */
    readonly embedding: EmbeddingProvider;
    /** LLM usage-accounting seam for the profiler agent loop; omitted falls back to the no-op recorder. */
    readonly usageRecorder?: UsageRecorder;
    /** The store of the profiler loop and of its read tool. */
    readonly toolOutputStore?: ToolOutputStore;
    /**
     * The farm-extension seam of the embedder. Bound, it rides into the
     * profiler agent deps, and the substrate attaches `link_packages`. Thus
     * the profiler links a reader by need before the first plan exists.
     * Unbound keeps the current shape: no link tool, and no error.
     */
    readonly extendAnalysisFarm?: ExtendAnalysisFarm;
    /**
     * Notice of each profile settle, for the records of the embedder. Unbound, the
     * body calls nothing. It is not a provenance hook.
     */
    readonly notifyDataProfileSettled?: NotifyDataProfileSettled;
    /** The inbox of the thread that started a profile. Absent: the profile puts no item. */
    readonly profileItems?: { readonly pool: Connectable; readonly kinds: KindRegistry; readonly wake: (threadId: string) => Promise<void> };
    /** The delays of the timer of an outage. Absent: the default of the pause. */
    readonly pauseRetryDelaysMs?: readonly number[];
    /** Where the VM of `run_script` comes from, for the lookups of the profiler. */
    readonly scriptRuntime?: ScriptRuntime;
};

/**
 * Workflow input. JSON-serialisable — DBOS persists it as the workflow's
 * input row. The `RunSession` carries the run authorization; the body reads it
 * and never mints.
 */
export type DataProfileWorkflowInput = {
    readonly analysisId: string;
    readonly runSession: RunSession;
    /**
     * The summary of the input files staged under `data/inputs/` before the run started (see the
     * data-profile-init spec). The body assumes the tree is populated and scans it — it never downloads.
     * Fixed-width, thus the DBOS workflow input does not grow with the file count.
     */
    readonly inputSummary: StagedInputSummary;
    /** The thread that started the profile. Present: the end of the profile is an item of its inbox. */
    readonly threadId?: string;
};

/**
 * Project the profiler's structured output plus the input signature into the record
 * persisted on `cortex_analysis_state`.
 *
 * That row is the profile's ONLY durable home — the profiler's `runs/data-profile/`
 * scratch tree is deleted on completion, so nothing here is recoverable from a file
 * later. The projection is therefore total: every field the profiler reported is
 * carried through verbatim. A field this drops is not "summarized away", it is
 * destroyed, and the next agent that needs it can only get it back by re-reading the
 * raw inputs.
 *
 * `undefined` members are dropped by `JSON.stringify` on the way into the jsonb
 * column, so an optional the profiler left unset simply does not appear in the row —
 * indistinguishable from a legacy snapshot that predates the field, which is exactly
 * the reading a consumer must already tolerate.
 */
export function buildDataProfileResult(
    submission: ProfileSubmission,
    resolution: ProfileResolution,
    inputSignature: DataProfileInputSignature,
    profiledAt: string,
): DataProfileResult {
    return {
        summary: submission.analysisSummary,
        groups: withoutMembers(resolution.groups),
        dimensions: [...resolution.dimensions],
        probes: [...resolution.probes],
        partition: resolution.partition,
        recipe: [...resolution.recipe],
        caveats: submission.caveats,
        inputSignature,
        profiledAt,
        domain: submission.domain,
        subtype: submission.subtype,
        organism: submission.organism,
        tissue: submission.tissue,
        cellType: submission.cellType,
        condition: submission.condition,
        accessions: submission.accessions,
        experimentalDesign: submission.experimentalDesign,
    };
}

/**
 * Read one header per set.
 *
 * The walk and the set detection run before any sandbox — a profile that absorbs a prior
 * recipe never provisions one. Each readout but the HDF5 family runs in this process; an
 * HDF5-family container reaches into the sandbox of the lease, and only once per set. A readout that fails is logged and dropped: it is enrichment,
 * and a menu without it still carries every structural observation the agent's grouping
 * rests on, so failing the profile over it would trade the whole capability for a nicety.
 */
async function readSetHeaders(args: {
    readonly session: RunSession;
    readonly deps: DataProfileDeps;
    /** The id that the sandbox mounts the own tree at. */
    readonly ownId: string;
    readonly targets: readonly ReadoutTarget[];
    readonly inSandbox: (target: ReadoutTargetSpec) => boolean;
    readonly skipHostParquet: boolean;
    readonly lease: BoundLease;
    readonly logger: Logger;
}): Promise<ReadonlyMap<string, HeaderReadout>> {
    const { session, deps, ownId, targets, inSandbox, skipHostParquet, lease, logger } = args;
    try {
        return await readHeaders({
            targets,
            inSandbox,
            skipHostParquet,
            session,
            fs: deps.workspaceFs,
            lease,
            mountRoot: `/${ownId}`,
            emit: async () => {},
        });
    } catch (err) {
        if (isWorkflowCancellation(err)) throw err;
        logger.warn("input-scan header readout failed (non-fatal)", logger.errorFields(err));
        return new Map();
    }
}

/**
 * The submission a tree with nothing to group would have produced.
 *
 * Authored here rather than by a model: with no kept file there is no judgement to make,
 * and the fields below say exactly that. Resolution turns it into the census — zero
 * groups against a full quarantine accounting — which is the honest record of such a tree
 * and is what keeps `inspect_data_profile` from reporting the analysis unprofiled.
 */
function emptySubmission(): ProfileSubmission {
    return {
        operations: [],
        analysisSummary:
            "The input scan kept no files: every staged file was quarantined as OS junk, an editor temp, or a partial download. " +
            "There is no dataset structure to describe. See the quarantine accounting for what was set aside and why.",
        domain: "",
        organism: null,
    };
}

/** The membership the persisted record deliberately does not carry. */
function withoutMembers(groups: readonly ResolvedGroup[]): DataProfileGroup[] {
    return groups.map(({ memberPaths, ...group }) => {
        void memberPaths;
        return group;
    });
}

/**
 * The prior profile re-stamped over a deterministic absorb.
 *
 * Membership, counts, the partition, the recipe, and the signature come from the replay;
 * everything the agent authored — the summary, the identity fields, the dimensions, the
 * probes, the caveats — is the profile's existing finding and is carried verbatim. An
 * absorb re-derives arithmetic, and re-deciding judgement without a model is not something
 * this path is entitled to do.
 */
export function buildAbsorbedResult(
    prior: DataProfileResult,
    resolution: ProfileResolution,
    inputSignature: DataProfileInputSignature,
    profiledAt: string,
): DataProfileResult {
    return {
        ...prior,
        groups: withoutMembers(resolution.groups),
        // Re-resolved, not carried: a slot observation's cardinality and values are computed
        // from the scan, and the scan just changed. The labels and the reasoning are the
        // profile's existing finding; the numbers under them are this replay's.
        dimensions: [...resolution.dimensions],
        partition: resolution.partition,
        recipe: [...resolution.recipe],
        inputSignature,
        profiledAt,
    };
}

/**
 * The rows of a profile with their embeddings, one page for each batch: one round trip for each row made indexing 12 of
 * the 39 minutes of the motivating profile. A failed embedding throws, thus the replace stops before it deletes a row.
 */
async function* embeddedProfilePages(
    rows: readonly FileIndexProfileFacts[],
    embedding: EmbeddingProvider,
    session: RunSession,
): AsyncGenerator<FileIndexProfileRow[]> {
    for (let start = 0; start < rows.length; start += INDEX_BATCH_SIZE) {
        const batch = rows.slice(start, start + INDEX_BATCH_SIZE);
        const vectors = unwrapOrThrow(await embedding.embed(batch.map(fileIndexText), session));
        if (vectors.length !== batch.length) throw new Error(`data-profile: embedding returned ${vectors.length} vectors for ${batch.length} entries`);
        yield batch.map((row, index) => ({ ...row, embedding: presentAt(vectors, index, "the vector of a row") }));
    }
}

/**
 * Replace the rows of a profile in the file index of the project, under its owner — one row per group, one per
 * dimension, one per annotated member, none per unannotated file.
 *
 * A pure projection of the persisted profile crossed with the scan, so an absorb rebuilds
 * it from the same two things the agent path does. Embedding is not a model judgement:
 * leaving the index behind after an absorb would make the newly absorbed members
 * unsearchable while the record said they were profiled.
 *
 * Replace, don't merge: the rows are a projection of THIS profile, and an upsert keyed by entry
 * leaves a renamed group, a dropped dimension, and a de-annotated member behind — searchable, and
 * describing a profile that no longer exists. Best-effort: a failure keeps the rows of the earlier
 * profile next to the rows that landed, goes to the log, and never fails the profile. The next
 * profile of the owner deletes those earlier rows.
 */
/** The file rows of a profile with the column names of each table, from a bounded read of its header under one view of the session. */
async function withTableColumns(
    readAccess: ReadAccess,
    session: RunSession,
    root: string,
    rows: readonly FileIndexProfileFacts[],
): Promise<FileIndexProfileFacts[]> {
    const tables = rows.flatMap((row, index) => (row.details === undefined && isTableFile(row.entry) ? [index] : []));
    const out = [...rows];
    if (tables.length === 0) return out;
    const paths = tables.map((index) => {
        const { entry } = presentAt(rows, index, "a file row of the profile");
        return root === "" ? entry : `${root}/${entry}`;
    });
    const read = await readAccess.openEach(session, paths, { kind: "file" }, (opened) => tableColumnsOfHandle(opened.target.relative, opened));
    // A failed read gives the rows no column names, the same as a file that is no table.
    if (read.isErr()) return out;
    for (const [position, outcome] of read.value.entries()) {
        if (outcome.kind !== "ok" || outcome.value === undefined) continue;
        const index = presentAt(tables, position, "a table row of the profile");
        out[index] = { ...presentAt(out, index, "a file row of the profile"), columns: outcome.value };
    }
    return out;
}

/** The profile that the index projects: a record with its scan, or `"empty"` for an empty input set, which has no row. */
export type IndexedProfile = { readonly record: DataProfileResult; readonly scan: InputScan } | "empty";

export async function indexProfile(args: {
    readonly deps: Pick<DataProfileDeps, "pool" | "embedding" | "workspaceFs">;
    readonly owner: FileIndexOwner;
    /** The root of the owner that each path of the profile starts with (see `buildProfileIndexRows`). */
    readonly root: string;
    readonly session: RunSession;
    readonly profile: IndexedProfile;
    readonly logger: Logger;
}): Promise<void> {
    const { deps, owner, root, session, profile, logger } = args;
    const rows =
        profile === "empty"
            ? []
            : await withTableColumns(deps.workspaceFs.readAccess, session, root, buildProfileIndexRows({ result: profile.record, scan: profile.scan, root }));
    try {
        const replaced = await replaceFileIndexProfile(deps.pool, owner, embeddedProfilePages(rows, deps.embedding, session));
        if (replaced.isErr()) {
            logger.warn("the file index of the profile did not land", { reason: describeDbError(replaced.error), ...logger.errorFields(replaced.error.cause) });
            return;
        }
        logger.info("indexed profile", { entries: replaced.value.written, refused: replaced.value.refused, deleted: replaced.value.deleted });
    } catch (cause) {
        if (isWorkflowCancellation(cause)) throw cause;
        logger.warn("the file index of the profile did not land", logger.errorFields(cause));
    }
}

/**
 * The counters the catalogue's fit against real use is measured from — one structured
 * event per completed profile, emitted whether or not anything went wrong.
 */
function logProfileMonitoring(
    logger: Logger,
    args: {
        /** Absent on a profile that completed without resolving anything — an empty or wholly quarantined tree. */
        readonly resolution?: ProfileResolution;
        readonly dimensions: readonly DataProfileDimension[];
        readonly probes: readonly DataProfileProbeReport[];
        readonly repairRounds: number;
        readonly absorb: AbsorbKind;
    },
): void {
    const { resolution, dimensions, probes, repairRounds, absorb } = args;
    logger.info("profile monitoring", {
        absorb,
        repairRounds,
        unresolvedOperations: resolution?.errors.length ?? 0,
        contestedFiles: resolution?.contested.length ?? 0,
        unclassifiedFiles: resolution?.partition.unclassifiedFiles ?? 0,
        keptFiles: resolution?.partition.keptFiles ?? 0,
        scanTruncated: resolution?.partition.scanTruncated ?? false,
        otherGroupCategories: (resolution?.groups ?? []).filter((group) => group.category === "other" && !group.unclassified).length,
        otherDimensionCategories: dimensions.filter((dimension) => dimension.category === "other").length,
        probeNotFound: probes.filter((probe) => probe.outcome === "not-found").length,
    });
}

/**
 * Register the data-profile workflow with DBOS. Returns the registered
 * callable so `triggerDataProfile` can dispatch it through the run launcher.
 */
/**
 * Project the workflow deps onto the profiler agent bag. The farm-extension
 * seam rides only when the embedder bound one, and the substrate then gates
 * `link_packages` on its presence (the data-profile-init spec).
 */
export function profilerSandboxAgentDeps(deps: DataProfileDeps, step: SandboxAgentDeps["step"]): SandboxAgentDeps {
    return {
        provider: deps.provider,
        pool: deps.pool,
        toolchainSource: deps.leases.toolchainSource,
        workspaceFs: deps.workspaceFs,
        embedding: deps.embedding,
        model: deps.model,
        farmLockFile: deps.farmLockFile,
        imagePackagesFile: deps.imagePackagesFile,
        refStorePath: deps.refStorePath,
        resolveRefStores: deps.resolveRefStores,
        extendAnalysisFarm: deps.extendAnalysisFarm,
        toolOutputStore: deps.toolOutputStore,
        scriptRuntime: deps.scriptRuntime,
        step,
    };
}

export function registerDataProfileWorkflow(deps: DataProfileDeps): (input: DataProfileWorkflowInput) => Promise<void> {
    return DBOS.registerWorkflow((input: DataProfileWorkflowInput) => runDataProfileBody(input, deps), { name: "data-profile" });
}

/**
 * Body extracted so tests can drive it without registering a workflow.
 * Updates `cortex_analysis_state` status to 'completed' on success or
 * 'failed' on error, and revokes the run authorization on every terminal path.
 */
export async function runDataProfileBody(input: DataProfileWorkflowInput, deps: DataProfileDeps): Promise<void> {
    const logger = (deps.logger ?? createNoopLogger()).named("data-profile").with({ analysisId: input.analysisId });
    const subject = await analysisSubject(input, deps, logger);
    await runProfileBody(subject, input, deps, logger);
}

/** How a profile ends: completed with its record (none for an empty input set), or failed with its reason. */
export type ProfileEnd =
    | { readonly status: "completed"; readonly record?: DataProfileResult; readonly summary: string }
    | { readonly status: "failed"; readonly reason: string };

/**
 * What one profile covers, and each part of the body that differs by it: the staged inputs of an analysis, or the
 * staged files of a source. The scan, the absorb, the readouts, the profiler agent, and the resolution are one path.
 */
export type ProfileSubject = {
    /** The id of the own tree: the sandbox mounts the tree at `/{ownId}`, and the scratch of the profile is below it. */
    readonly ownId: string;
    readonly seedFrame: ProfilerSeedFrame;
    /** The directory that the scan walks, and that each member path of the profile starts with. */
    readonly scanRoot: string;
    readonly pauseOwner: PauseOwner;
    /** False when no person can resume the profile: a cause that needs a person fails it, and only an outage waits. */
    readonly resumable: boolean;
    /** The summary of a profile of an empty input set. */
    readonly emptySummary: string;
    /** The host root of the own tree. */
    readonly workspaceRoot: () => Promise<string>;
    /** The root that a lease of the profile records. Absent: the lease resolves the root of its analysis. */
    readonly leaseRoot?: (workspaceRoot: string) => string;
    /** The first work of the body, inside its failure path. */
    readonly begin?: () => Promise<void>;
    /** The result of the earlier profile, which the absorb replays. */
    readonly prior: () => Promise<DataProfileResult | null>;
    readonly index: (profile: IndexedProfile) => Promise<void>;
    /** Settle the row of the profile, and give up its run session. */
    readonly settle: (end: ProfileEnd) => Promise<void>;
};

/** The revoke of the run authorization of a profile. */
export function profileRevoke(deps: Pick<DataProfileDeps, "runAuthorizer">, runSession: RunSession, logger: Logger): (reason: string) => Promise<boolean> {
    return (reason) => deliverNotice(logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(runSession, reason));
}

/** The analysis profile: the inputs under `data/inputs/`, the ledger on `cortex_analysis_state`, and the inbox of its thread. */
async function analysisSubject(input: DataProfileWorkflowInput, deps: DataProfileDeps, logger: Logger): Promise<ProfileSubject> {
    const { analysisId, runSession } = input;
    const revoke = profileRevoke(deps, runSession, logger);
    // A body outside a workflow has no replay, thus it takes the new path.
    const itemsOn =
        input.threadId === undefined || deps.profileItems === undefined ? false : DBOS.isInWorkflow() ? await DBOS.patch(PROFILE_ITEMS_PATCH) : true;
    const ended = (end: { readonly state: "ready"; readonly summary: string } | { readonly state: "failed"; readonly error: string }): Promise<void> =>
        itemsOn ? putProfileEnded(deps, input, end, logger) : Promise.resolve();

    return {
        ownId: analysisId,
        seedFrame: { analysisId },
        scanRoot: STAGED_INPUT_ROOT,
        pauseOwner: { analysisId },
        resumable: true,
        emptySummary: "The analysis has no input files.",
        // A resolver rejection fails the workflow loudly (workspace-root-resolution
        // contract) — profiling an analysis whose root cannot be resolved is
        // meaningless, so no softer handling is warranted.
        workspaceRoot: () => deps.resolveWorkspaceRoot(analysisId),
        begin: async () => {
            // Record which workflow owns this profile before anything else, so a consumer that resolves
            // the id from the ledger can subscribe from the earliest possible moment. Guarded on a real
            // ambient id: this body is also driven directly (outside a workflow), where the synthetic
            // fallback used further down names no workflow at all and must never reach the ledger.
            const ownWorkflowId = DBOS.workflowID;
            if (ownWorkflowId === undefined) return;
            await DBOS.runStep(
                async () => {
                    // A refused CAS is a normal in-band outcome, not a failure: the row left
                    // `running` underneath us (cleared, or stale-expired and re-claimed), which is
                    // the ledger correctly moving on. There is nothing to repair, and the profile's
                    // own work is unaffected — only its observability is.
                    if (!unwrapOrThrow(await recordDataProfileWorkflowId(deps.pool, analysisId, ownWorkflowId))) {
                        logger.warn("workflow-id record skipped: ledger row not running (cleared or re-claimed concurrently)");
                    }
                },
                { name: "record-workflow-id" },
            );
        },
        prior: async () => unwrapOrThrow(await loadDataProfileStatus(deps.pool, analysisId))?.result ?? null,
        index: (profile) => indexProfile({ deps, owner: analysisIndexOwner(runSession.scope), root: "", session: runSession, profile, logger }),
        settle: async (end) => {
            const write =
                end.status === "completed"
                    ? unwrapOrThrow(await completeDataProfile(deps.pool, analysisId, end.record))
                    : unwrapOrThrow(await failDataProfile(deps.pool, analysisId, end.reason));
            await settleTerminalWrite(logger, analysisId, write, end.status, deps.notifyDataProfileSettled, () =>
                ended(end.status === "completed" ? { state: "ready", summary: end.summary } : { state: "failed", error: end.reason }),
            );
            await revoke(end.status === "completed" ? "data-profile-completed" : "data-profile-failed");
        },
    };
}

/**
 * The body of a profile, for each subject: scan the staged files, absorb a prior recipe when it covers them, and run
 * the profiler agent over the files that no template absorbs. The subject settles each terminal path.
 */
export async function runProfileBody(
    subject: ProfileSubject,
    run: { readonly runSession: RunSession; readonly inputSummary: StagedInputSummary },
    deps: DataProfileDeps,
    logger: Logger,
): Promise<void> {
    const { runSession, inputSummary } = run;
    const { ownId } = subject;

    // The profile's activity channel. The write to the stream is bound here, while every phase and
    // phrase lives in the emitter — the phrases are the observable contract of
    // this capability, and a body that composed its own strings is a body they can drift from.
    // The frame is the workflow's synthetic one: both values are constants shared by every analysis,
    // so they identify nothing and consumers are required not to key on them.
    const activity: ProfileActivityEmitter = createProfileActivityEmitter(
        (part) => DBOS.writeStream("events", part),
        { runId: DATA_PROFILE_RUN_LITERAL, stepId: DATA_PROFILE_STEP_LITERAL },
        logger,
        () => DBOS.now(),
    );

    try {
        await subject.begin?.();

        // 1. Input files are already staged (see the data-profile-init spec); the
        // embedder populated the tree and handed us its summary in the workflow
        // input. The body never downloads.
        logger.info("staged inputs", { count: inputSummary.count, totalBytes: inputSummary.totalBytes });
        if (inputSummary.count === 0) {
            logger.warn("no input files staged");
            // One event per completed profile, this one included: the counters are how the
            // catalogue's fit is measured, and a completion that emitted none would make the
            // empty-set path invisible to the same monitoring that watches every other.
            logProfileMonitoring(logger, { dimensions: [], probes: [], repairRounds: 0, absorb: "none" });
            await subject.index("empty");
            await subject.settle({ status: "completed", summary: subject.emptySummary });
            // This is a terminal completion like any other, so it reports one — a consumer watching
            // an empty-set profile sees it settle rather than seeing the stream simply stop.
            await activity.complete();
            return;
        }

        const executionId = generateExecutionId(DATA_PROFILE_AGENT_ID);
        const workflowId = DBOS.workflowID ?? `${DATA_PROFILE_RUN_LITERAL}:${executionId}`;
        // The profile waits in place, with its row `running`: the profile pauses, and it does not fail.
        const pause = workPause({
            pool: deps.pool,
            workId: workflowId,
            workKind: "profile",
            waiter: { kind: "profile" },
            ...subject.pauseOwner,
            resumable: subject.resumable,
            userId: runSession.identity.user,
            emit: (part) => DBOS.writeStream("events", part),
            retryDelaysMs: deps.pauseRetryDelaysMs,
            run: { session: runSession, authorizer: deps.runAuthorizer },
            logger,
        });
        const childSession = forSubAgent(runSession, DATA_PROFILE_AGENT_ID);
        const workspaceRoot = await subject.workspaceRoot();
        const profileWritePrefix = `${workspaceRoot}/runs/${DATA_PROFILE_RUN_LITERAL}/${DATA_PROFILE_STEP_LITERAL}`;

        // 3. The deterministic scan, before any container and before the agent's first turn.
        // It is always needed and its result does not depend on agent judgement, so spending
        // an agent turn to request it would be waste — and a briefing carrying one line per
        // input file consumes context that carries no structure. It runs BEFORE the sandbox
        // because the absorb below may complete the profile without ever needing one.
        await activity.scanning();
        const scan = await scanInputTree({ session: childSession, fs: deps.workspaceFs, root: subject.scanRoot });
        const detected = detectSets(scan.files);
        const menu = buildSetMenu(detected, { truncated: scan.manifest.truncated });
        logger.info("input scan complete", {
            files: detected.fileCount,
            kept: detected.keptFileCount,
            sets: detected.sets.length,
            listedSets: menu.sets.length,
            leftovers: detected.leftovers.memberCount,
            quarantined: detected.quarantine.count,
            truncated: scan.manifest.truncated,
        });

        // 3a. A tree the scan kept nothing of. There is no menu to author against and no file
        // to describe, so a sandbox and a model pass would produce an empty submission at the
        // cost of a container. The quarantine accounting is the whole finding, and it is a
        // real one: it names every file and why each was set aside.
        if (detected.keptFileCount === 0) {
            logger.warn("every scanned file was quarantined", { scanned: detected.fileCount, quarantined: detected.quarantine.count });
            const resolution = resolveProfileSubmission(emptySubmission(), detected, menu, { finalRound: true });
            const record = buildDataProfileResult(emptySubmission(), resolution, inputSummary.signature, new Date().toISOString());
            await activity.indexing();
            await subject.index({ record, scan });
            logProfileMonitoring(logger, { resolution, dimensions: [], probes: [], repairRounds: 0, absorb: "none" });
            await subject.settle({ status: "completed", record, summary: record.summary });
            await activity.complete();
            return;
        }

        // 3b. Absorption — replay a prior profile's recipe against the fresh scan. A recipe
        // covering every kept file completes the profile here: an added directory of files
        // that instantiate templates the profile already describes is arithmetic, and paying
        // a container and a model pass for it is what this pre-step exists to remove.
        const prior = await subject.prior();
        const absorb = absorbRecipe(prior, detected, menu);
        if (absorb.kind === "stranded") {
            logger.warn("prior recipe stranded — re-profiling from scratch", { reason: absorb.reason });
        }
        if (absorb.kind === "full" && prior) {
            logger.info("absorbed the prior recipe", { groups: absorb.resolution.groups.length, keptFiles: absorb.resolution.partition.keptFiles });
            await activity.indexing();
            const absorbed = buildAbsorbedResult(prior, absorb.resolution, inputSummary.signature, new Date().toISOString());
            await subject.index({ record: absorbed, scan });
            logProfileMonitoring(logger, {
                resolution: absorb.resolution,
                dimensions: absorbed.dimensions ?? [],
                probes: absorbed.probes ?? [],
                repairRounds: 0,
                absorb: absorb.kind,
            });
            await subject.settle({ status: "completed", record: absorbed, summary: absorbed.summary });
            await activity.complete();
            return;
        }

        // 4. Run the data-profiler agent. The lease of the profile: the body acquires it only when an
        // HDF5-family readout needs the sandbox, and the agent acquires it for a command. Both use the
        // key of this workflow, thus one lease. A refused spawn with the suspend flag pauses the lease
        // workflow under the profile, and the acquire waits through the pause.
        const leaseRoot = subject.leaseRoot?.(workspaceRoot);
        const lease = deps.leases.bind({
            leaseKey: workflowId,
            session: forStep(runSession, DATA_PROFILE_STEP_LITERAL),
            indexRootPath: leaseRoot,
            work: { kind: "profile", id: workflowId },
            emit: (part) => DBOS.writeStream("events", part),
        });
        const targets = readoutTargets(detected);
        // A workflow that started before the patch acquired before its readouts and decoded each container in the
        // sandbox, and its replay does the same, thus each step of its first run comes again in its place.
        const onDemand = DBOS.isInWorkflow() ? await DBOS.patch(PROFILE_LEASE_ON_DEMAND_PATCH) : true;
        const inSandbox = onDemand ? decodesInSandbox : decodedInSandboxFirst;
        let resources: ResourceSpec | undefined;
        if (!onDemand || targets.some(inSandbox)) {
            logger.info("starting sandbox", { executionId });
            // Reported BEFORE the container exists, deliberately: provisioning is the longest single
            // operation in a profile that needs it, so a body that reported only from the agent loop
            // would leave the longest wait of all unreported.
            await activity.sandboxInit();
            const acquired = await lease.acquire(DATA_PROFILE_RESOURCES);
            if (acquired.kind === "refused") throw new Error(acquired.reason);
            if (acquired.kind === "failed") throw new Error(`the profiler sandbox did not start: ${acquired.detail}`);
            resources = acquired.size;
        }

        // The readouts run in the body, not in a step, and a step records their result. A recovery that replays the
        // step before them comes after a stop during or after them, thus it skips the host decode that can stop the
        // process. A recovery after their end gets the recorded result, thus the seed of the agent stays the same.
        const recorded = onDemand && DBOS.isInWorkflow();
        let firstReadout = !recorded;
        if (recorded) {
            await DBOS.runStep(
                () => {
                    firstReadout = true;
                    return Promise.resolve();
                },
                { name: PROFILE_HEADER_READOUT_STEP },
            );
        }
        if (!firstReadout) logger.warn("profile recovered after it reached its readouts: the host Parquet readout does not run again");

        try {
            const read = await readSetHeaders({
                session: childSession,
                deps,
                ownId,
                targets,
                inSandbox,
                skipHostParquet: !firstReadout,
                lease,
                logger,
            });
            const headers = recorded ? new Map(await DBOS.runStep(() => Promise.resolve([...read]), { name: PROFILE_HEADER_RESULT_STEP })) : read;
            const briefingMenu: SetMenu = { ...menu, headers };

            const sandboxAgentDeps: SandboxAgentDeps = profilerSandboxAgentDeps(deps, {
                lease,
                workspaceRoot,
                analysisId: ownId,
                // The profiler writes Python scripts and intermediate artifacts under
                // the synthetic step path; the post-agent `rm -rf runs/data-profile/`
                // cleanup wipes them.
                allowedWritePrefix: profileWritePrefix,
            });

            const submitProfileTool = createSubmitProfileTool(detected, briefingMenu);

            const owned = catalogOf(deps.services, ownerOf("profiler", runSession), runSession);
            const signal = new AbortController().signal;
            const baseAgent = await buildPausing({
                pause: pause.afterFailure,
                signal,
                build: () => buildProfilerAgent(deps.services, owned, sandboxAgentDeps),
            });
            const agentDef = { ...baseAgent, tools: [...baseAgent.tools, submitProfileTool, PROFILE_REPORT_TOOL] };

            // The profiler runs outside `executeAnalysis`, so no scheduler composes a
            // briefing for it — this prompt IS its briefing, and the sandbox system
            // prompt names no paths (it is static per agent type, for the prompt cache).
            // Its workspace frame and its resource budget therefore have to be stated here,
            // in the same words the step briefing uses.
            const prompt = composeProfilerSeed({
                ...subject.seedFrame,
                workingDir: toSandboxPath(workspaceRoot, ownId, profileWritePrefix),
                resources,
                maxRequests: agentDef.maxIterations,
                menu: briefingMenu,
                absorb,
            });

            // Covers the gap between a ready sandbox and the agent's first tool call, which would
            // otherwise still read as `Starting sandbox` long after the container was up. The run
            // path's `Running ${agentId}` serves the same purpose at the same point.
            await activity.agentStarting();

            const run = await runWithSalvage(
                agentDef,
                [{ role: "user", content: prompt }],
                childSession,
                {
                    provider: deps.provider,
                    signal,
                    // Every tool call the profiler makes becomes live activity. Only `tool-started`
                    // is forwarded: the loop's other events (iteration boundaries, model deltas,
                    // tool completions) describe machinery rather than work, and the panel this
                    // feeds carries a single line whose value is that it always names what is
                    // happening now. The events of a tool call arrive from inside its step.
                    emit: async (event) => {
                        if (event.type === "tool-started") await activity.forTool(event.toolUseId, event.name, event.detail);
                    },
                    invocationId: workflowId,
                    usageRecorder: deps.usageRecorder,
                    toolOutputStore: deps.toolOutputStore,
                    pause: pause.afterFailure,
                    stopWhen: (done) => blockerOf(done) !== null,
                },
                {
                    tools: [SUBMIT_PROFILE_TOOL_ID, REPORT_TOOL_ID],
                    nudge:
                        "You stopped without an accepted submit_profile, so no profile was " +
                        "recorded. Call submit_profile now with your operations on the menu, " +
                        "what each resulting group means, and the dimensions you saw with " +
                        "their observations — base it on the scan and the work you already did. " +
                        "If no profile can describe the data, call report with the reason.",
                    hasOutcome: (steps) => profileSubmissions(steps).some((entry) => entry.accepted) || blockerOf(steps) !== null,
                    stopWhen: (done) => blockerOf(done) !== null,
                },
            );

            const selected = selectedSubmission(run.steps);
            const blocker = blockerOf(run.steps);
            if (blocker !== null && selected?.accepted !== true) {
                throw new Error(`The profiler reported a problem: ${blocker.reason}`);
            }
            if (selected === undefined) {
                throw new Error("Data profiling failed: agent did not call submit_profile");
            }
            const { submission } = selected;
            // A submission that no call accepted resolves as final: nothing that follows can repair an
            // overlap, so a contested file sweeps rather than being awarded to whichever operation the
            // agent happened to write first. The resolution is pure, thus it gives the answer of the call.
            const resolution: ProfileResolution = resolveProfileSubmission(submission, detected, briefingMenu, { finalRound: !selected.accepted });

            // 5. Index into the file index of the project — one row per group, one per dimension, one per annotated member.
            //
            // Reported as `indexing`, not `persisting`: the contract defines `persisting` as step
            // bytes uploading to an artifact store, and a profile uploads nothing — its durable
            // products are its rows in the file index and the ledger row.
            await activity.indexing();

            const profileRecord = buildDataProfileResult(submission, resolution, inputSummary.signature, new Date().toISOString());
            await subject.index({ record: profileRecord, scan });
            logProfileMonitoring(logger, {
                resolution,
                dimensions: resolution.dimensions,
                probes: resolution.probes,
                repairRounds: selected.count - 1,
                absorb: absorb.kind,
            });

            // 6. Complete — store the FULL profiler finding plus the input signature for
            // staleness detection. The scratch tree is gone; this row is all that survives.
            await subject.settle({ status: "completed", record: profileRecord, summary: profileRecord.summary });
            // LAST statement of the success path, and that placement is the guarantee that exactly
            // one terminal activity is ever emitted. Everything that could still throw — the ledger
            // write above, the revoke — is already behind us, so any failure on the way here reaches
            // the catch having emitted no terminal at all and reports `failed` alone. Emitted any
            // earlier, a failing write would produce BOTH terminals and leave the fold's winner
            // decided by arrival order. The release below emits nothing for the same reason.
            await activity.complete();
        } finally {
            try {
                await lease.release();
            } catch (releaseErr) {
                // The owner test of the lease workflow releases a lease that this release missed.
                logger.warn("release failed (non-fatal)", { executionId, ...logger.errorFields(releaseErr) });
            }
        }
    } catch (err) {
        if (isWorkflowCancellation(err)) {
            // `stopDataProfile` writes the row, but only the body holds the run session.
            await profileRevoke(deps, runSession, logger)("data-profile-stopped");
            throw err;
        }
        // A failure with a cause of a pause waited in the loop, thus this one fails the profile.
        logger.error("profile failed", logger.errorFields(err));
        const reason = profileFailureReason(err);
        await subject.settle({ status: "failed", reason });
        // The same bounded, user-safe line the ledger receives — never the raw error, whose paths and
        // stack frames stay in the log record above. This is the only other terminal emission, so
        // reaching it means the success path did not emit one.
        await activity.failed(reason);
    }
}

/** The patch of the body that puts the end of the profile into the inbox of the thread that started it. */
const PROFILE_ITEMS_PATCH = "profile-items";

/** The patch of the body that acquires the lease only when a readout needs the sandbox. */
const PROFILE_LEASE_ON_DEMAND_PATCH = "profile-lease-on-demand";

/** The step that a run of the body records before its header readouts. */
const PROFILE_HEADER_READOUT_STEP = "profile-header-readout";

/** The step that records the result of the header readouts. */
const PROFILE_HEADER_RESULT_STEP = "profile-header-result";

/**
 * Put the `profile.ended` item into the inbox of the thread of the profile, as a step, and wake the thread after the
 * commit. The id of the item derives from the workflow, thus a step that runs again puts no second item.
 */
async function putProfileEnded(
    deps: DataProfileDeps,
    input: DataProfileWorkflowInput,
    end: { readonly state: "ready"; readonly summary: string } | { readonly state: "failed"; readonly error: string },
    logger: Logger,
): Promise<void> {
    const items = deps.profileItems;
    const threadId = input.threadId;
    if (items === undefined || threadId === undefined) return;
    // Only a body outside a workflow, which a test drives, has no workflow id: its profiles of one analysis share the id.
    const profileId = DBOS.workflowID ?? DATA_PROFILE_RUN_LITERAL;
    const item = items.kinds.itemOf("profile.ended", {
        threadId,
        source: `profile:${profileId}`,
        payload: { analysisId: input.analysisId, profileId, ...end },
    });
    const put = async (): Promise<boolean> =>
        await putItem(items.pool, item).match(
            (outcome) => outcome !== "duplicate" && item.wake,
            (error) => {
                logger.warn("the end of the profile did not reach the inbox of its thread", { threadId, op: error.op });
                return false;
            },
        );
    const wakes = DBOS.isInWorkflow() ? await DBOS.runStep(put, { name: "profile-item" }) : await put();
    if (wakes)
        await runOutside(() => items.wake(threadId)).catch((error: unknown) =>
            logger.warn("the wake of the thread of a profile failed", { threadId, ...logger.errorFields(error) }),
        );
}

/**
 * Log a terminal ledger write the running-CAS refused: the row was cleared
 * (emptied inputs) or expired (stale-timeout) out from under a live workflow, so
 * there is no `running` row to stamp. Not an error — the ledger correctly moved
 * on; the workflow still revokes its own authorization on the same terminal path.
 */
function logTerminalNoop(logger: Logger, analysisId: string, write: string): void {
    logger.warn("terminal write skipped: ledger row not running (cleared or expired concurrently)", { analysisId, write });
}

/**
 * Settle one terminal write of the profile ledger. A refused stamp is logged
 * (see `logTerminalNoop`) and sends no notice. An accepted stamp records the
 * profile's run outcome and then delivers the settle notice when the deps bind
 * one: the CAS admits one write per `running` claim, so this is the exactly-once
 * point of the transition — a recovery replay of the body finds the row no
 * longer `running`, and does neither again. The duration runs from the
 * `data_profile_started_at` the claim stamped, never from a body-local clock.
 * A crash between the stamp and the notice loses that one notice.
 */
async function settleTerminalWrite(
    logger: Logger,
    analysisId: string,
    write: DataProfileTerminalWrite,
    status: "completed" | "failed",
    notify: NotifyDataProfileSettled | undefined,
    ended?: () => Promise<void>,
): Promise<void> {
    if (!write.stamped) {
        logTerminalNoop(logger, analysisId, status === "completed" ? "completion" : "failure");
        return;
    }
    recordRunCompleted({ workflow: "data_profile", status, durationMs: elapsedSinceIso(write.startedAt) });
    // The item of the thread shares the gate of the notice: a profile whose row left `running` tells nobody.
    await ended?.();
    if (notify === undefined) return;
    await deliverNotice(logger, "notifyDataProfileSettled", notify({ analysisId, status, completedAt: write.completedAt }));
}

/**
 * What the trigger did:
 * - `"started"`: a first profile claimed the row and a workflow runs.
 * - `"restarted"`: a re-profile claimed a `completed` row and a workflow runs.
 * - `"already_running"`: a workflow already owns the row, and nothing new ran.
 * - `"completed"`: the analysis has no input files, so the row is `completed` at once
 *   with no result. No workflow ran (see {@link completeEmptyDataProfile}).
 * - `"failed"`: the trigger refused the call, and the row is unchanged.
 */
export type DataProfileTriggerResult = "started" | "restarted" | "already_running" | "completed" | "failed";

/**
 * Why the dispatch of a claimed profile started no workflow. The dispatch writes `failed` to the claimed
 * row before a caller reads the `err`:
 * - `refused`: `RunAuthorizer.authorize` gave an `err`. `reason` and `suspend` are the values of the host.
 * - `start_failed`: DBOS did not start the workflow. `cause` is the throw of DBOS.
 */
export type DataProfileStartError =
    | { readonly type: "refused"; readonly reason: string; readonly suspend: boolean }
    | { readonly type: "start_failed"; readonly cause: unknown };

/** A one-line, user-facing description of a `DataProfileStartError`. */
export function describeDataProfileStartError(e: DataProfileStartError): string {
    switch (e.type) {
        case "refused":
            return `the profile run was not authorized: ${e.reason}`;
        case "start_failed":
            return `the profile workflow did not start: ${profileFailureReason(e.cause)}`;
    }
}

/**
 * Route-side deps for triggering the data-profile workflow: the ledger pool,
 * the run authorizer, and the registered workflow callable. The body's
 * construction-time deps are closed over at registration
 * (`registerDataProfileWorkflow`); the route never holds them.
 */
export type DataProfileTriggerDeps = {
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    readonly pool: Querier;
    readonly runAuthorizer: RunAuthorizer;
    /**
     * Starts the profile workflow. A tool call of a chat turn runs in a step, and DBOS refuses a workflow start
     * inside a step, thus the start goes through the launcher, which enqueues there.
     */
    readonly runLauncher: RunLauncher;
    readonly workflow: (input: DataProfileWorkflowInput) => Promise<void>;
};

/**
 * Identity + staged inputs for a profile run. The caller (the managed route /
 * the CLI) stages `data/inputs/` BEFORE triggering (see the data-profile-init spec) and passes the
 * summary of the resulting manifest here; this trigger never stages — it forwards the summary
 * into the workflow input.
 */
export type DataProfileTriggerParams = {
    readonly auth: AuthContext;
    readonly analysisId: string;
    readonly projectId: string;
    readonly inputSummary: StagedInputSummary;
    /** The thread that starts the profile. Present: the end of the profile is an item of its inbox. */
    readonly threadId?: string;
};

/**
 * Resolve the `RunSession` the workflow runs under. Whether the authorization
 * is freshly minted or reused is decided by the `RunAuthorizer` seam from the
 * opaque auth; this passes that auth straight through and never inspects it.
 */
export function authorizeDataProfile(deps: DataProfileTriggerDeps, params: DataProfileTriggerParams): ResultAsync<RunSession, GateRefusal> {
    const { auth, analysisId, projectId } = params;
    return passGate(
        "RunAuthorizer.authorize",
        deps.runAuthorizer.authorize({
            auth,
            scope: { kind: "analysis", analysisId, projectId },
            provenance: { agentId: DATA_PROFILE_AGENT_ID, callPath: [DATA_PROFILE_AGENT_ID] },
            frame: { runId: DATA_PROFILE_RUN_LITERAL, stepId: DATA_PROFILE_STEP_LITERAL },
        }),
    );
}

/**
 * Per-attempt DBOS workflow id. The `nonce` is fresh per attempt (a bare
 * `randomUUID()` minted at the trigger), so each (re-)profile of the same
 * analysis gets a distinct id. DBOS workflow ids are permanent idempotency
 * keys: a stable `dataprofile:{analysisId}` would make every attempt after the
 * first a no-op — a re-profile/retry would dedup against the first (terminal)
 * run, the body would never re-execute, and the ledger would sit at 'running'
 * until it timed out. Concurrent double-starts are already prevented by the
 * ledger CAS in tryStart/tryRerun/tryRetry, so the id does not need to dedup
 * them. (`runId` is the constant `DATA_PROFILE_RUN_LITERAL`, so it can't key
 * the id; an explicit nonce is what distinguishes attempts.)
 */
export function dataProfileWorkflowId(analysisId: string, nonce: string): string {
    return `dataprofile:${analysisId}:${nonce}`;
}

/**
 * Start the data-profile workflow under the authorization and a per-attempt id
 * `dataprofile:{analysisId}:{nonce}` — concurrent triggers are already
 * serialized by the ledger CAS. The caller has already staged the inputs and
 * supplied their summary in `params.inputSummary`; this forwards it into the
 * workflow input. The handle result is not awaited.
 */
async function startDataProfileWorkflow(deps: DataProfileTriggerDeps, params: DataProfileTriggerParams, runSession: RunSession): Promise<void> {
    const attemptNonce = randomUUID();
    await deps.runLauncher.launch(
        deps.workflow,
        { workflowId: dataProfileWorkflowId(params.analysisId, attemptNonce) },
        {
            analysisId: params.analysisId,
            runSession,
            inputSummary: params.inputSummary,
            threadId: params.threadId,
        },
    );
}

/**
 * Authorize and start a claimed profile. The claim already flipped the row to
 * `running`, thus a refused authorization and a failed start each settle the
 * row as `failed` before the `err`, and the row never wedges at `running`. A
 * rejected `authorize` promise is a defect of the host: the row is settled the
 * same way, and the rejection passes through.
 */
async function dispatchClaimedProfile(
    deps: DataProfileTriggerDeps,
    params: DataProfileTriggerParams,
    phase: string,
): Promise<Result<void, DataProfileStartError>> {
    const authorized = await Promise.resolve(authorizeDataProfile(deps, params)).catch(async (defect: unknown) => {
        await compensateStartFailure(deps, params.analysisId, phase, defect);
        throw defect;
    });
    if (authorized.isErr()) {
        await refuseClaimedProfile(deps, params.analysisId, phase, authorized.error);
        return err({ type: "refused", reason: authorized.error.reason, suspend: authorized.error.kind === "suspended" });
    }
    const recorded = await recordDataProfileUser(deps.pool, params.analysisId, authorized.value.identity.user);
    if (recorded.isErr()) {
        const logger = (deps.logger ?? createNoopLogger()).named("data-profile").with({ analysisId: params.analysisId });
        logger.warn("the person of the profile was not recorded", { phase, op: recorded.error.op });
    }
    const started = await ResultAsync.fromPromise(startDataProfileWorkflow(deps, params, authorized.value), (cause) => cause);
    if (started.isErr()) {
        await compensateStartFailure(deps, params.analysisId, phase, started.error);
        return err({ type: "start_failed", cause: started.error });
    }
    return ok(undefined);
}

/**
 * Attempt to claim and run data profiling for an analysis, then start the workflow
 * fire-and-forget for whichever claim won. Safe to call from multiple sites
 * concurrently: the claims are CAS UPDATEs, so at most one caller dispatches.
 *
 * Every claim requires a non-zero `seed_input_count` — a profile must always name
 * the input set it covers. The startable claim takes `'pending'` or a NULL status (NULL is
 * the cleared-then-reseeded state); the rerun claim takes `'completed'`. A `'failed'`
 * row is claimed by neither: retrying a failure is a deliberate act the caller drives
 * through `tryRetryDataProfile` + `runDataProfile`.
 *
 * An analysis with no input files takes none of the claims. An empty input set against
 * a seed that names no file stamps the row `completed` at once, with no result and no
 * workflow (see {@link completeEmptyDataProfile}), and the trigger returns
 * `"completed"`. An empty input set against a seed that names files is a divergence
 * between the caller and the ledger, and the trigger refuses it.
 *
 * Returns what happened, so the caller can surface it (e.g. in the seed response). A
 * failed ledger read or claim is the `err`. The dispatch settles its own row, thus a
 * refusal or a failed start after a claim shows on the ledger only.
 */
export function triggerDataProfile(deps: DataProfileTriggerDeps, params: DataProfileTriggerParams): ResultAsync<DataProfileTriggerResult, DbError> {
    return new ResultAsync(claimAndDispatchProfile(deps, params));
}

async function claimAndDispatchProfile(deps: DataProfileTriggerDeps, params: DataProfileTriggerParams): Promise<Result<DataProfileTriggerResult, DbError>> {
    const logger = (deps.logger ?? createNoopLogger()).named("data-profile").with({ analysisId: params.analysisId });
    const { analysisId } = params;
    // ADVISORY pre-check, not the enforcement — the claim CAS carries the same seed
    // conjunct (see `SEEDED` in state/data-profile.ts) and is what actually makes a
    // seedless `running` row impossible. This read exists only to name the cause: on
    // the ordinary non-racing path it turns an opaque "no claim matched" into a
    // precise reason. A seed of zero files is not a seed. Reads via
    // `loadSeedInputCount`, which returns null for BOTH a missing analysis row and
    // a NULL-seed row (`loadDataProfileStatus` would hide the seed of a cleared row).
    const seedRead = await loadSeedInputCount(deps.pool, analysisId);
    if (seedRead.isErr()) return err(seedRead.error);
    const seeded = seedRead.value;

    if (params.inputSummary.count === 0) {
        // The trigger validates the input set it is about to dispatch against the ledger
        // seed. A seeded row profiled against an EMPTY set would claim `running` and
        // then hit the body's empty-set path, and complete with a NULL result while
        // the seed still names files. Refuse the divergence before any claim.
        if (seeded !== null && seeded > 0) {
            logger.error("trigger rejected: empty input set dispatched against a non-empty seed", { seededCount: seeded });
            return ok("failed");
        }

        // The analysis has no input files, so there is nothing to profile. The row is
        // `completed` at once, with no workflow. The CAS carries the same seed
        // predicate as this pre-read, so a seed upsert that lands in between cannot be
        // hidden behind a finished profile: the stamp refuses, and the status read
        // below names the cause.
        const completed = await completeEmptyDataProfile(deps.pool, analysisId);
        if (completed.isErr()) return err(completed.error);
        if (completed.value) return ok("completed");
        const current = await loadDataProfileStatus(deps.pool, analysisId);
        if (current.isErr()) return err(current.error);
        if (current.value?.status === "running") return ok("already_running");
        logger.error("trigger rejected: empty-set completion refused (no analysis row, or the seed now names files)");
        return ok("failed");
    }

    // A non-empty input set against a seed that names no file: the caller skipped the
    // seed, or the analysis row is missing. Name the cause before any claim.
    if (seeded === null || seeded === 0) {
        logger.error("trigger rejected: no seeded input set (missing analysis row or caller skipped seeding)");
        return ok("failed");
    }

    const started = await tryStartDataProfile(deps.pool, analysisId);
    if (started.isErr()) return err(started.error);
    if (started.value) {
        dispatchInBackground(deps, params, "Run");
        return ok("started");
    }
    const restarted = await tryRerunDataProfile(deps.pool, analysisId);
    if (restarted.isErr()) return err(restarted.error);
    if (restarted.value) {
        dispatchInBackground(deps, params, "Re-run");
        return ok("restarted");
    }
    const status = await loadDataProfileStatus(deps.pool, analysisId);
    if (status.isErr()) return err(status.error);
    return ok(status.value?.status === "running" ? "already_running" : "failed");
}

/** The dispatch settles the row on each arm and logs a defect, thus the trigger keeps no outcome of it. */
function dispatchInBackground(deps: DataProfileTriggerDeps, params: DataProfileTriggerParams, phase: string): void {
    void dispatchClaimedProfile(deps, params, phase).catch(() => undefined);
}

/**
 * Compensate a start that failed after the claim. The ledger CAS in
 * `tryStart`/`tryRerun`/`tryRetry` already flipped the row to `running`; if the
 * dispatch never landed a workflow, DBOS has nothing to recover, so without
 * this the row would sit at `running` forever and every later trigger would
 * report `already_running`. Failing the ledger lets the retry path recover.
 * Best-effort — a compensation write that itself fails is only logged, since
 * there is no further channel to report it on.
 */
async function compensateStartFailure(deps: DataProfileTriggerDeps, analysisId: string, phase: string, cause: unknown): Promise<void> {
    const logger = (deps.logger ?? createNoopLogger()).named("data-profile").with({ analysisId });
    logger.error("start failed", { phase, ...logger.errorFields(cause) });
    await failClaimedProfile(deps, analysisId, phase, profileFailureReason(cause));
}

async function refuseClaimedProfile(deps: DataProfileTriggerDeps, analysisId: string, phase: string, refusal: GateRefusal): Promise<void> {
    const logger = (deps.logger ?? createNoopLogger()).named("data-profile").with({ analysisId });
    logger.error("the profile was not authorized", { phase, reason: refusal.reason, suspend: refusal.kind === "suspended" });
    // No work exists yet, thus a refusal with the suspend flag fails the row the same as each other refusal.
    await failClaimedProfile(deps, analysisId, phase, refusal.reason);
}

async function failClaimedProfile(deps: DataProfileTriggerDeps, analysisId: string, phase: string, reason: string): Promise<void> {
    const logger = (deps.logger ?? createNoopLogger()).named("data-profile").with({ analysisId });
    const failed = await failDataProfile(deps.pool, analysisId, reason);
    if (failed.isErr()) {
        logger.error("failed to mark failed after a start error", { phase, err: failed.error });
    } else if (!failed.value.stamped) {
        // The row this compensation was written to fail is no longer `running` — a
        // concurrent clear/expire already moved it on, so the running-CAS refused the
        // stamp. Nothing wedged at `running`, which is the outcome compensation exists
        // to guarantee; just record the no-op.
        logTerminalNoop(logger, analysisId, "compensation");
    } else {
        // A profile that failed at start is a failed profile: its claim opened a run the ledger now closes.
        recordRunCompleted({ workflow: "data_profile", status: "failed", durationMs: elapsedSinceIso(failed.value.startedAt) });
    }
}

/**
 * Start the data-profile workflow for an already-claimed analysis (the retry
 * route claims via `tryRetryDataProfile`, then calls this). The caller does not
 * wait for the completion of the workflow. A refused authorization and a failed
 * start each settle the row as `failed` before the `err` (see
 * {@link dispatchClaimedProfile}), thus a caller that minted an authorization
 * can revoke it.
 */
export function runDataProfile(deps: DataProfileTriggerDeps, params: DataProfileTriggerParams): ResultAsync<void, DataProfileStartError> {
    return new ResultAsync(dispatchClaimedProfile(deps, params, "Retry"));
}

/** The ledger error of a profile that a stop ended. A client shows it, and a retry can follow it. */
export const DATA_PROFILE_STOPPED = "Data profiling was stopped";

/** What the stop of a data profile reaches: the ledger pool, and the notice of a settled profile. */
export type DataProfileStopDeps = {
    readonly pool: Querier;
    readonly logger?: Logger;
    readonly notifyDataProfileSettled?: NotifyDataProfileSettled;
};

/**
 * Stop the profile workflow of an analysis, and fail its row. The body passes a cancel through its failure path,
 * thus the row, the rows of its pauses, and the settled notice converge here. The revoke of the mandate and the
 * teardown of the sandbox stay in the body, which runs them on its way out. The `running` guard of the row write keeps a profile that settled first.
 */
export async function stopDataProfile(deps: DataProfileStopDeps, analysisId: string, workflowId: string): Promise<void> {
    const logger = (deps.logger ?? createNoopLogger()).named("data-profile").with({ analysisId });
    await DBOS.cancelWorkflow(workflowId);
    const cleared = await clearPausesOfWork(deps.pool, workflowId);
    if (cleared.isErr()) logger.warn("the pauses of a stopped profile did not clear", { op: cleared.error.op });
    const failed = await failDataProfile(deps.pool, analysisId, DATA_PROFILE_STOPPED);
    if (failed.isErr()) {
        logger.error("the row of a stopped profile did not fail", { op: failed.error.op });
        return;
    }
    await settleTerminalWrite(logger, analysisId, failed.value, "failed", deps.notifyDataProfileSettled);
}

/**
 * Concise, UI-safe failure reason. `data_profile_error` is surfaced verbatim
 * to the frontend, so raw errors — K8s API response bodies, multi-line stack
 * traces — must never reach it. The full error is preserved in the logs; this
 * collapses to a single bounded line for display.
 */
const PROFILE_ERROR_MAX_LEN = 200;
export function profileFailureReason(err: unknown): string {
    const raw = errorMessageOf(err) ?? textOf(err);
    const firstLine = collapseWhitespace(presentFirst(raw.split("\n", 1), "the first line of the error"));
    return firstLine.length > PROFILE_ERROR_MAX_LEN ? firstLine.slice(0, PROFILE_ERROR_MAX_LEN - 1) + "…" : firstLine || "Data profiling failed";
}
