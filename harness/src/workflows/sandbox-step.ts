/**
 * `sandbox-step` — the per-step DBOS child workflow that drives one
 * sandbox-agent execution and its post-step bookkeeping.
 *
 * Structure (each block runs as a `DBOS.runStep` so a crashed workflow
 * replays from the cache instead of re-issuing work):
 *
 *  1. `mark-running`        — update `cortex_step_executions` to running.
 *  2. the lease             — bind the lease of the step. The agent acquires
 *                             its sandbox with `acquire_sandbox`.
 *  3. `runLoop`             — the harness agent loop. Every model call and
 *                             tool call inside is its own durable step.
 *  4. `generateFileMetadata`— the file-metadata follow-up request of the step agent.
 *  5. `generateStepSummary` — the summary follow-up request of the step agent,
 *                             producing `summary.md` beside the work directory.
 *  6. `reconcile + register`— write the items of the files of the step.
 *  7. `syncArtifacts`       — register provenance + upload missing file_ids
 *                             via the managed root (scoped to this run+step).
 *  8. `post-step.notes`     — write the notes on the files and the summary, with their embeddings.
 *  9. `sandbox.release`     — release the lease, which removes its machine.
 * 10. `mark-terminal`       — write the final status, emit `data-step-activity`
 *                             onto the parent's DBOS stream.
 *
 * The parent owns sibling lifecycle. This child releases its own lease, and it
 * owns its own pause (work-pause spec): a failed model request of the agent loop
 * with a cause of a pause, or a refusal with the suspend flag of the register
 * gate. The child waits in place, and the run row stays `running`. The other
 * steps go on, and each one pauses at its own failure. A refused spawn pauses
 * the start of the machine under the run, not this child.
 */

import type { AnsweredBy } from "../provenance/answered-by.js";
import { join } from "node:path";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import type { StepPhase } from "@inflexa-ai/harness/contracts/chat-parts.js";
import type { TokenUsageRollup } from "@inflexa-ai/harness/contracts/usage.js";
import type { Connectable } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";

import { insertStepExecution, recordStepModels, updateStepExecution, type FileNotStored } from "../state/index.js";
import { recordStepCompleted } from "../lib/metrics.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { deliverNotice, passGate, type GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { buildStepAgent, type SandboxAgentDeps } from "../agents/sandbox/index.js";
import { catalogOf, type CatalogServices, type OwnedCatalog } from "../catalog/equip.js";
import { ownerOf } from "../catalog/owner.js";
import { AccessRefused, fatalHostFailureOf, HostOutage } from "../catalog/sign-in.js";
import type { StepSetupSnapshot } from "../catalog/snapshot.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { ProjectView } from "../workspace/project-view.js";
import type { AgentDefinition, EmitFn, LoopMessage } from "../loop/types.js";
import { maskExcept } from "../loop/call-policy.js";
import { runLoop, runWithSalvage, withRunScript, type LoopOptions, type LoopStep } from "../loop/run-loop.js";
import type { ToolOutputStore } from "../loop/tool-output.js";
import { withoutToolValues } from "../loop/tool-value.js";
import { lastExecOutcome } from "../sandbox/exec-outcome.js";
import {
    activityEmission,
    activityForTool,
    applyTreeDelta,
    buildFileTree,
    isChatDataPart,
    sandboxTreeDelta,
    stepPartId,
    toolActivityKey,
    toolProgressOf,
    type StepTreeFile,
} from "../sandbox/sandbox-step-translate.js";
import { sandboxWaitActivity } from "../tools/sandbox/lease-tools.js";
import { modelFailureClass } from "../providers/errors.js";
import { providerOfModel, type ChatProvider, type EmbeddingProvider } from "../providers/types.js";
import { forSubAgent, type RunSession, type SpawnSession } from "../auth/types.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import type { OutputNote } from "../execution/artifact-metadata.js";
import { readStepFiles, type StepFiles } from "../execution/artifact-registration.js";
import { inferArtifactType, type ArtifactManifestEntry } from "../schemas/artifact-manifest.js";
import type { StepSummary } from "../schemas/step-summary.js";
import type { SandboxLeases } from "../sandbox/leases.js";
import { createFileLooks } from "../workspace/file-looks.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { HARNESS_PRIVATE_DIR, STEP_SUMMARY_FILE, STEP_WORK_DIR, runStepDir, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import { isItemPath } from "../state/file-rows.js";
import { fileSystemNowMs } from "../lib/fs-helpers.js";
import { renderTurnBudget } from "../prompts/briefing.js";
import type { ArtifactRegistry, StepResult, StepResults } from "../execution/artifact-registry.js";
import {
    collectStepOutputs,
    describeStepRegistrationFailure,
    generateStepFileMetadata,
    generateStepSummaryAndWrite,
    registerResults,
    writeStepNotes,
    type StepFileMetadata,
} from "../execution/post-step-pipeline.js";
import { keepStepFacts } from "../execution/step-facts.js";
import { ProvenanceCollector } from "../provenance/collector.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import { blockerOf, createStepReportTool } from "../tools/sandbox/report-blocker.js";
import { createSubmitStepSummaryTool, SUBMIT_STEP_SUMMARY_TOOL_ID } from "../tools/sandbox/submit-step-summary.js";
import type { AgentInstances } from "../agents/instances.js";
import { readInstance } from "../state/agent-instances.js";
import { recordRunDecisionCounted, type Latitude } from "../state/run-decisions.js";
import type { Tool } from "../tools/define-tool.js";
import type { LoopInbox } from "../loop/run-loop.js";
import { createFileMetadataCell, SUBMIT_FILE_METADATA_TOOL_ID, type FileMetadataCell } from "../tools/sandbox/submit-file-metadata.js";
import { hasSuccessfulTemplateRun, RUN_TEMPLATE_TOOL_ID, type StepTemplate } from "../tools/knowledge/run-template.js";
import type { AskGateway } from "../tools/approval/gateway.js";
import { workflowApproval } from "../tools/approval/workflow-approval.js";
import { buildPausing, pauseAtGate, viewWhenHostAnswers, workPause } from "./pause.js";
import type { WaitTimes } from "./wait-in-place.js";

/** The catalog of the analysis of a step, read under the session of its run. */
function stepCatalogOf(deps: Pick<SandboxStepDeps, "services">, input: Pick<SandboxStepInput, "runSession">): OwnedCatalog {
    return catalogOf(deps.services, ownerOf("executor", input.runSession), input.runSession);
}

// ── Workflow input/output shapes ─────────────────────────────────────

/**
 * Input the parent hands the child. Must be JSON-serialisable — DBOS
 * persists this as the workflow's input row.
 */
export type SandboxStepInput = {
    readonly analysisId: string;
    readonly runId: string;
    readonly stepId: string;
    /** The name of the step in its plan. The items and the notes of its files carry it. */
    readonly title: string;
    readonly agentId: string;
    /**
     * The setup of the agent of the step in the snapshot of its run: the identity with the prompt, the attachments, the
     * skill versions, the model, and the template versions. A recovery builds the same agent again.
     */
    readonly setup: StepSetupSnapshot;
    /**
     * Step ids this step declared as dependencies. Load-bearing for lineage:
     * classification admits a same-run sibling edge only on declaration, so a
     * collector seeded without this refuses every same-run read — legitimate
     * declared dependencies included.
     *
     * Optional because this is durable DBOS workflow input: a workflow started
     * under an input shape predating the field recovers without it. Absence
     * reads as an empty declaration list, which under-captures sibling edges
     * rather than admitting unstable ones.
     */
    readonly dependsOn?: readonly string[];
    /**
     * The template of a template step, and the plan settings bound to its contract, composed by the parent at
     * dispatch beside the seed. The agent of the step gets `run_template` over it, and the step ends only after a
     * successful run of the template or a blocker. Absent for an open step.
     */
    readonly template?: StepTemplate;
    /** Topological level — persisted on `cortex_step_executions.wave`. */
    readonly level: number;
    /**
     * The step instance of the run agent: the thread of the step, the thread of the run agent, and the latitude of the
     * run. The workflow is the one turn of the instance. Absent in the input of a step that started before the run agent.
     */
    readonly instance?: { readonly threadId: string; readonly runThreadId: string; readonly latitude: Latitude };
    /** User-content prompt the agent receives as its initial message. */
    readonly prompt: string;
    /** Sandbox image override; falls back to the child's configured default. */
    readonly image?: string;
    /** Per-step env overrides forwarded to sandbox-server. */
    readonly extraEnv?: Record<string, string>;
    /**
     * Durable `RunSession` derived by the parent via `forStep`. Carries the
     * run-authorization credential, identity, scope, and `runFrame = { runId, stepId }`.
     * DBOS replay reconstructs it on resume — the body never reads the JWT
     * from `cortex_runs`.
     */
    readonly runSession: SpawnSession;
};

/**
 * Deterministic `blocked_reason` for a loop that spent every iteration and
 * persisted no output files (see the harness-sandbox-agents spec). Fixed prose,
 * never model output — the summarizer does not run on this path.
 */
export const CAPPED_OUT_EMPTY_REASON = "The step hit its iteration cap with no output files persisted.";

/** The blocked reason of a template step whose agent has no way to run the template. */
export const TEMPLATE_SOURCE_ABSENT_REASON = "The step runs a template, and the host binds no template source that renders it.";

/** The blocked reason of a template step that ended with no successful run of its template. */
export const TEMPLATE_NOT_RUN_REASON = "The step runs a template, and it ended with no run of the template that exited with code 0.";

/** The text of the one follow-up request of a template step that ended with no successful run and no blocker. */
const TEMPLATE_RUN_NUDGE =
    "The step is not done: no run of the template ended with exit code 0. Run the template with `run_template`, and correct the inputs or the slot values when a run fails. When the template cannot do the step, call `report` with the reason.";

/** The requests of that follow-up: room to correct an input and run the template again. */
const TEMPLATE_RUN_SALVAGE_REQUESTS = 8;

export type SandboxStepStatus = "complete" | "failed" | "canceled" | "blocked";

export type SandboxStepResult = {
    readonly status: SandboxStepStatus;
    readonly durationMs: number;
    readonly finishReason: string | null;
    readonly error: string | null;
    /**
     * What this step's agent loop reported spending. Absent when it reported
     * nothing — never an all-zero figure.
     *
     * Durable by virtue of being the child's workflow result: the parent folds
     * the run's aggregate from these, and a recovered parent reads back the same
     * values, so the aggregate needs no side channel to survive replay. Optional
     * because this is a durable shape — a child that settled under an older
     * result shape recovers without it.
     */
    readonly usage?: TokenUsageRollup;
    /** True when the step submitted a summary. Absent in the result of a step that settled before the field. */
    readonly summarized?: boolean;
    /** The files that the host does not hold. Absent when it holds each file. */
    readonly filesNotStored?: readonly FileNotStored[];
};

// ── Step detail emit shapes ───────────────────────────────────────────

/** One file or one dataset in the step's terminal output listing. */
export type StepFileEntry = {
    readonly path: string;
    readonly size: number;
    /** Schema-conformant `StepOutputFile.fileType`. */
    readonly fileType: "script" | "output" | "figure" | "log" | "notebook" | "summary";
    readonly description: string;
    /** The file of the same step that a link leads to. */
    readonly target?: string;
};

/**
 * Post-step detail the body emits to the run stream once the bookkeeping
 * helpers have run. Derived from the metadata entries, the generated step
 * summary, and the reconciled artifact manifest. `collectStepOutputs`
 * assembles it from what the notes of the step come from.
 */
export type StepOutputs = {
    /** Reconciled artifact entries with category + description + size. */
    readonly files: readonly StepFileEntry[];
    /** Each file on the disk, the members of a dataset too, because the tree is the step directory. */
    readonly tree: readonly StepTreeFile[];
    /** Absent when the step has no summary. */
    readonly summary: StepSummary | undefined;
};

/**
 * The typed post-step products threaded through the workflow body: file
 * descriptions, the interpretive summary, and the entries of the reconciled
 * (phantom-dropped) artifact manifest with the columns of their tables. Each value is produced by one post-step dep and consumed
 * by `collectStepOutputs` and the writer of the notes — the body is the explicit
 * composition, so the producer→consumer ordering is a type constraint rather
 * than an implicit contract over shared mutable state.
 */
export type PostStepArtifacts = {
    readonly notes: readonly OutputNote[];
    readonly summary: StepSummary | undefined;
} & StepFiles;

/** A question to the registry that waits, as its step records it. It holds no reason of an outage: that text is for the log only. */
type RegistryWait = { readonly kind: "suspended"; readonly reason: string } | { readonly kind: "outage"; readonly code: string };

/** The results of the step, as `list-results` records them. */
type ResultsRecord = { readonly kind: "results"; readonly results: StepResults };

/** The end of the registration, as `register-artifacts` records it. `dropped`: the paths of the results that it did not register, absent in a record from before that field. */
type RegistrationRecord = { readonly kind: "registered"; readonly notStored: readonly FileNotStored[]; readonly dropped?: readonly string[] };

/** The record of a refusal that a person or time repairs. Each other one gives `undefined`. */
function waitingRecordOf(refusal: GateRefusal, logger: Logger): RegistryWait | undefined {
    if (refusal.kind === "suspended") return { kind: "suspended", reason: refusal.reason };
    if (refusal.kind !== "failed" || !refusal.transient) return undefined;
    const { gate, code, reason } = refusal;
    logger.warn("a question to the registry of the host meets an outage", { gate, outageCode: code, reason });
    return { kind: "outage", code };
}

/** The answer of the host with each file whose path or target no item can hold among the files that are not stored. `stepPath` is below the analysis. */
function possibleResults({ files, notStored }: StepResults, stepPath: string): StepResults {
    const isPossible = ({ path, target }: StepResult): boolean =>
        isItemPath(`${stepPath}/${path}`) && (target === undefined || isItemPath(`${stepPath}/${target}`));
    const refused = files
        .filter((file) => !isPossible(file))
        .map(({ path }) => ({ path: `${stepPath}/${path}`, error: "The name of the file is not possible." }));
    return { files: files.filter(isPossible), notStored: [...notStored, ...refused] };
}

/** A step that ended its agent before this patch releases its machine at its end, and it asks for its results outside of a step. */
const MACHINE_GOES_FIRST_PATCH = "sandbox-step-machine-goes-first";

// ── Dep injection ─────────────────────────────────────────────────────

/**
 * The parts of the step agent deps that do not change from step to step. The body adds the lease, the coordinates,
 * the lineage collector, and the output cells of the step.
 */
export type StepAgentDeps = Omit<SandboxAgentDeps, "step" | "lineageCollector" | "stepTools" | "fileMetadata" | "toolOutputStore">;

/**
 * Inversion of control: the parent supplies the live agent, the parent's
 * stream emitter, and the post-step helpers. Keeping the workflow body
 * free of per-agent imports means it can drive every agent in the catalog
 * without becoming a switch on agentId.
 */
export type SandboxStepDeps = {
    readonly pool: Querier & Connectable;
    /**
     * Operational logging seam. Omit it and the body falls back to a no-op —
     * but a failed step's cause is written here and NOWHERE else (`failStep`
     * scrubs the error before it reaches the DB row, the run panel, or the
     * parent's re-raise), so an embedder that wires nothing gives up its only
     * account of why a step died.
     */
    readonly logger?: Logger;
    /**
     * LLM usage-accounting seam. Covers this step's agent loop and the
     * post-step continuations alike; omitted falls back to the no-op recorder.
     */
    readonly usageRecorder?: UsageRecorder;
    /** The store of the task, of the two post-step continuations, and of the read tool of the step agent. */
    readonly toolOutputStore?: ToolOutputStore;
    /** Drives the agent loop and the post-step follow-up requests. */
    readonly provider: ChatProvider;
    /** Write-side embedder for the notes of the step. */
    readonly embedding: EmbeddingProvider;
    /** The sandbox module. The step binds its lease, and releases it at the end. */
    readonly leases: SandboxLeases;
    /**
     * External artifact registration + sync seam. The harness's post-step pipeline
     * registers each step's outputs through it (filesystem index in the
     * cloud-free build, external provenance ledger in the managed build).
     */
    readonly artifactRegistry: ArtifactRegistry;
    /** The delays of the timer of an outage. Absent: the default of the pause. */
    readonly pauseRetryDelaysMs?: readonly number[];
    readonly waitTimes?: WaitTimes;
    /** The run authorizer of the runtime. A pause of the step for a person suspends the run credential through it. */
    readonly runAuthorizer: RunAuthorizer;
    /** The ask ledger. A call of the step agent that needs an approval waits for the answer of the user. Absent: each such call is denied. */
    readonly askGateway?: AskGateway;
    /** The read access of the step: the step body resolves the read view of the step at its start with it. */
    readonly workspaceFs: WorkspaceFilesystem;
    /** Workspace-root resolution seam (see workspace/paths.ts). */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** No longer read by the step body, kept for the same reason as `workspaceFs`. */
    readonly model: string;
    /** The agent catalog: the step agent takes its tools from it when the step builds the agent. */
    readonly services: CatalogServices;
    /** The deps of the step agent that do not change from step to step. */
    readonly agentDeps: StepAgentDeps;
    /** Keeps what the step made. Absent: the host has no log. */
    readonly provRecorder?: ProvFactKeeper;
    /** The agent instances: a step is an instance under the run agent of its run. Absent: the step has no `ask` and no `progress`. */
    readonly instances?: AgentInstances;
    /**
     * Resolve the absolute directory of this step. The agent writes its work
     * directory under it, and the workspace mutate tools confine each write to
     * that work directory. The host writes the summary of the step beside it.
     */
    resolveStepDir(input: SandboxStepInput): Promise<string>;
};

/**
 * Per-step context passed to every post-step dep. Carries the durable input
 * (analysisId/runId/stepId/agentId), the durable `RunSession`, the in-memory
 * agent transcript, and the on-disk step directory. The step directory is the
 * absolute path each post-step dep walks to discover artifacts;
 * `lineageCollector` carries the runtime-observed input/script edges the
 * step loop accumulated, which registration translates into managed-root parents.
 */
export type PostStepContext = {
    readonly input: SandboxStepInput;
    readonly session: RunSession;
    readonly transcript: readonly LoopMessage[];
    /** The step agent of the task: the continuations send its system prompt and its declared tools. */
    readonly agent: AgentDefinition;
    /** The cell that the `submit_file_metadata` tool of `agent` records into. */
    readonly fileMetadata: FileMetadataCell;
    /** Absolute path to the step directory: the work directory of the agent, and the summary of the host. */
    readonly stepDir: string;
    /** Same step-scoped collector the agent loop fed each exec frame into. */
    readonly lineageCollector: ProvenanceCollector;
    /** The start of the step on the clock of the file system of the analysis trees, in epoch milliseconds. */
    readonly startedAtFsMs: number;
    /** The read view of the step at its start, which bounds the reads beyond the own tree that keep their edge. */
    readonly startView: ProjectView;
    /** The provider that the task ended on, and the model that it asked first. A follow-up request continues with them. */
    readonly provider: ChatProvider;
    readonly askedModel: string | undefined;
    /** See `LoopOptions.recordModels`: a follow-up request counts as a reply of the step. */
    readonly recordModels: LoopOptions["recordModels"];
};

// ── Helpers ───────────────────────────────────────────────────────────

const NO_STEP_FILE_METADATA: StepFileMetadata = { notes: [], messages: [] };

/** The checkpoint of the metadata step. One that an earlier release recorded holds no notes, and its step still completes. */
function readStepFileMetadata(checkpoint: Partial<StepFileMetadata>): StepFileMetadata {
    return { notes: checkpoint.notes ?? [], messages: checkpoint.messages ?? [] };
}

/**
 * Map an internal step failure to a user-safe string. Internal detail (file
 * paths, content hashes, managed-root rejection reasons, stack traces) stays in the pod
 * logs and in `lastErrorClass`; the surfaces a user sees — the live run panel
 * (`data-step-activity`), `cortex_step_executions.error`, and the parent's DAG
 * snapshot / `cortex_runs.error` —
 * carry only this phrase. A failed model call adds its class from the fixed set of
 * `modelFailureClass`, never the text of the provider.
 */
function userFacingStepFailure(errorClass: "agent_loop" | "lineage_attestation", err: unknown): string {
    if (errorClass === "lineage_attestation") return "Step results could not be finalized.";
    if (fatalHostFailureOf(err) instanceof AccessRefused) return "Step failed: the host refused the access of a command.";
    const model = modelFailureClass(err);
    return model === undefined ? "Step failed during execution." : `Step failed: ${model}.`;
}

/**
 * Build the step's lineage collector from its durable input. The agent loop
 * feeds each exec's provenance frame and each file-tool write into it;
 * post-step registration reads the resulting input/script edges.
 * Reconstructed deterministically on replay — the loop folds the call record
 * of each cached tool call into it again, in call order (see the
 * harness-durable-runtime spec).
 *
 * Split out of the body, and taking only the fields it reads, so the seeding is
 * exercisable without a live workflow: `dependsOn` is what makes a same-run edge
 * admissible at all, so a collector built without it silently erases every
 * legitimate declared-dependency edge while leaving each layer's own tests green.
 */
export function createLineageCollector(input: Pick<SandboxStepInput, "stepId" | "runId" | "dependsOn">): ProvenanceCollector {
    return new ProvenanceCollector({
        stepId: input.stepId,
        runId: input.runId,
        dependsOn: [...(input.dependsOn ?? [])],
    });
}

// ── The child workflow body ───────────────────────────────────────────

/**
 * Register the sandbox-step child workflow with DBOS. Returns the
 * registered callable so callers can dispatch via `DBOS.startWorkflow`.
 *
 * Workflow version stamping is handled globally via `DBOS.setConfig({
 * applicationVersion })` in `launchDbos` — DBOS records the running
 * version on every workflow row automatically, so blue/green drains read
 * `dbos.application_versions` without per-workflow config.
 */
export function registerSandboxStep(deps: SandboxStepDeps): (input: SandboxStepInput) => Promise<SandboxStepResult> {
    return DBOS.registerWorkflow(
        async (input: SandboxStepInput): Promise<SandboxStepResult> => {
            return runSandboxStepBody(input, deps);
        },
        { name: "sandbox-step" },
    );
}

/**
 * Body extracted so tests can drive it without registering a workflow
 * (the DBOS calls inside still rely on a workflow context being present).
 */
export async function runSandboxStepBody(input: SandboxStepInput, deps: SandboxStepDeps): Promise<SandboxStepResult> {
    // Step coordinates bind once — every record below carries them without each
    // call site restating them. REPLAY: a recovered workflow re-executes this body
    // and re-emits its records, so a reader dedups by (runId, stepId), not by count.
    const logger = (deps.logger ?? createNoopLogger()).named("sandbox-step").with({
        runId: input.runId,
        stepId: input.stepId,
        agentId: input.agentId,
    });
    const childWorkflowId = DBOS.workflowID ?? `${input.runId}-${input.stepId}`;
    // Checkpointed so the value (and every `durationMs` derived from it) replays
    // identically — a raw `Date.now()` in the workflow body drifts on recovery.
    const startedAt = await DBOS.now();

    // (1) mark-running — also persists the level (cortex_step_executions.wave)
    // and child_workflow_id (cortex_step_executions.child_workflow_id). Its output is the start of the step on the clock
    // of the file system of the analysis trees, which the reconcile compares with the change time of a file of another
    // analysis. The step output holds it, thus no agent can move it.
    const startedAtFsMs = await DBOS.runStep(
        async () => {
            const { identity } = input.setup;
            unwrapOrThrow(
                await insertStepExecution(deps.pool, {
                    runId: input.runId,
                    stepId: input.stepId,
                    analysisId: input.analysisId,
                    wave: input.level,
                    agentId: input.agentId,
                    childWorkflowId,
                    agentName: identity.name,
                    promptHash: identity.promptHash,
                }),
            );
            return fileSystemNowMs(join(await deps.resolveWorkspaceRoot(input.analysisId), HARNESS_PRIVATE_DIR));
        },
        { name: "mark-running" },
    );

    // Each step part goes to the CHILD's own `"events"` stream. `DBOS.writeStream`
    // writes only to the stream of its own workflow, so the SSE route reads the
    // parent's stream plus every active child's, addressed by
    // `cortex_step_executions.child_workflow_id`. A failed write is non-fatal.
    const emitToParentStream = (part: unknown): Promise<void> => DBOS.writeStream("events", part);
    const safeEmit = async (part: unknown): Promise<void> => {
        try {
            await emitToParentStream(part);
        } catch (err) {
            logger.warn("emitToParentStream failed (non-fatal)", logger.errorFields(err));
        }
    };

    // The step waits in place. The lease stays, and its machine and its grant go when the pause outlasts the idle period.
    const pause = workPause({
        pool: deps.pool,
        workId: input.runId,
        workKind: "run",
        waiter: { kind: "step", stepId: input.stepId },
        analysisId: input.analysisId,
        userId: input.runSession.identity.user,
        emit: safeEmit,
        retryDelaysMs: deps.pauseRetryDelaysMs,
        waitTimes: deps.waitTimes,
        run: { session: input.runSession, authorizer: deps.runAuthorizer },
        logger,
    });

    const startView = await DBOS.runStep(() => viewWhenHostAnswers(pause, () => deps.workspaceFs.readAccess.view(input.runSession)), {
        name: "read-view",
    });

    // The workflow is the one turn of the step instance: it claims the thread of the step, and it releases it at its end.
    const stepInstance = await beginStepInstance(deps, input, childWorkflowId);
    const releaseInstance = async (): Promise<void> => {
        const instances = deps.instances;
        if (stepInstance === undefined || instances === undefined) return;
        await DBOS.runStep(() => instances.releaseTurn(stepInstance.threadId, childWorkflowId), { name: "step-instance.release" });
    };

    // Stamp the sandbox agent's id into provenance so loop events carry
    // `source.agentId === input.agentId` (the parent's RunSession still reads
    // "conversation-agent"). `run-loop.ts` builds source from
    // `session.provenance.agentId`, and billing tags ride the same provenance.
    const session = forSubAgent(input.runSession, input.agentId);
    const stepDir = await deps.resolveStepDir(input);
    const writePrefix = join(stepDir, STEP_WORK_DIR);

    const lineageCollector = createLineageCollector(input);

    /** The activity of each tool call, by its id. An exec that waited for a machine shows the activity of its call again. */
    const toolActivities = new Map<string, string>();

    // (2) The lease of the step. The agent acquires its sandbox with `acquire_sandbox` when it needs one, and the
    // sandbox module owns the machine: the admission, the spawn, a new machine after a pause or a death, and the
    // pause of a refused spawn. The lease key is the id of this workflow.
    const lease = deps.leases.bind({
        leaseKey: childWorkflowId,
        session: input.runSession,
        work: { kind: "run", id: input.runId },
        pause,
        spawn: { image: input.image, extraEnv: input.extraEnv },
        emit: safeEmit,
        // An exec that waits for a new machine shows the activity of the first acquire, and then its own call again.
        // The wait runs inside the step of the call, and a replayed call emits nothing, thus the wall clock dates it.
        onSandboxWait: async (wait) => {
            const call = wait.invocationId ?? "exec";
            const own = wait.invocationId === undefined ? undefined : toolActivities.get(wait.invocationId);
            const parts =
                wait.state === "waiting"
                    ? activityEmission(input, `wait-${call}`, "sandbox-init", sandboxWaitActivity(wait.size), new Date().toISOString())
                    : activityEmission(input, `ready-${call}`, "executing", own ?? `Running ${input.agentId}`, new Date().toISOString());
            await safeEmit(parts.activity);
            await safeEmit(parts.entry);
        },
    });

    // (3) runLoop — the harness loop, each call a durable step.
    const fileMetadata = createFileMetadataCell();
    const workspaceRoot = await deps.resolveWorkspaceRoot(input.analysisId);
    const lookAtFiles = deps.provRecorder === undefined ? undefined : createFileLooks({ root: workspaceRoot, folder: runStepDir(input.runId, input.stepId) });
    const stepAgentDeps: SandboxAgentDeps = {
        ...deps.agentDeps,
        lineageCollector,
        stepTools: await stepToolsOf(deps, input, stepInstance, childWorkflowId),
        fileMetadata,
        toolOutputStore: deps.toolOutputStore,
        step: {
            lease,
            workspaceRoot,
            analysisId: input.analysisId,
            allowedWritePrefix: writePrefix,
            template: input.template,
            lookAtFiles,
        },
    };
    // A step has no person: an attached credential that needs a sign-in pauses the step, and a resume builds again.
    // A cancel of the workflow aborts an open model request through the cancel signal of the DBOS step, which
    // `durableCalls` gives to the provider. Thus the loop needs no signal here.
    const neverAbort = new AbortController().signal;
    const agent = await buildPausing({
        pause,
        signal: neverAbort,
        build: () => buildStepAgent(deps.services, stepCatalogOf(deps, input), stepAgentDeps, input.setup),
    });

    const declared = withRunScript(agent).tools;

    // Forward every loop event onto the child's own DBOS `"events"` stream
    // (the route fans-in parent + every active child stream — Pattern A).
    // Pre-shaped chat data parts (e.g. `data-sandbox-event` from `run-exec.ts`)
    // pass through verbatim; orchestration events (`iteration`, `tool-started`,
    // `tool-finished`) and model-output deltas are wrapped under the
    // `data-loop-event` envelope so the SSE consumer can route them.
    //
    // Every emit is `await`ed in order. A body-path `DBOS.writeStream` lands
    // at a deterministic function-ID on replay (see the harness-durable-runtime
    // spec) — no fire-and-forget tail racing the next real op for the counter.
    // The events of a tool call arrive from inside the step of the call; a write
    // from a step takes no function-ID, and a recovered step writes its events again.
    // `safeEmit` swallows a stream-write failure: a dropped UI frame is
    // non-fatal and must not fail the step.
    // Schema-conformant step-activity emitter. `data-step-activity` has a stable id per (runId, stepId),
    // so the run-stream fold collapses every phase transition latest-wins. Each emission also leaves one
    // `data-activity-entry` that the fold keeps, thus a late subscriber gets each line with its time. The
    // two parts share one checkpointed clock read. `activitySeq` advances before the clock read and the
    // writes, and each write fails alone through `safeEmit`.
    let activitySeq = 0;
    const emitActivity = async (phase: StepPhase, activity: string, toolUseId?: string): Promise<void> => {
        if (toolUseId !== undefined) toolActivities.set(toolUseId, activity);
        const key = toolUseId === undefined ? activitySeq++ : toolActivityKey(toolUseId);
        const at = new Date(await DBOS.now()).toISOString();
        const parts = activityEmission(input, key, phase, activity, at);
        await safeEmit(parts.activity);
        await safeEmit(parts.entry);
    };

    // Single exit for the two terminal failure paths (agent loop, lineage
    // attestation). Tears the sandbox down, logs the internal detail for
    // operators, then persists + emits only a generic phrase and re-raises a
    // scrubbed error — so the child DB row, the run panel, and the parent's
    // re-thrown `settled.err.message` (DAG snapshot + `cortex_runs.error`) all
    // stay free of internal paths/hashes/managed-root jargon. A DBOS cancellation is
    // control-flow, not a failure — re-raise it verbatim.
    const failStep = async (errorClass: "agent_loop" | "lineage_attestation", err: unknown): Promise<never> => {
        if (isWorkflowCancellation(err)) throw err;
        await tryRelease(logger, deps, childWorkflowId);
        await releaseInstance();
        const durationMs = (await DBOS.now()) - startedAt;
        // The scrub below is deliberate and load-bearing, which makes this record
        // the ONLY account of why the step died — the thrown error carries just the
        // generic phrase, so nothing downstream can reconstruct the cause.
        // `durationMs`, the iteration cap, and the last exec of the sandbox are
        // what separate a step that died in the model from one that died in the
        // machine. `lastExec` holds no stream text (see `exec-outcome.ts`).
        const lastExec = lastExecOutcome(childWorkflowId);
        logger.error("step failure", {
            errorClass,
            durationMs,
            hitMaxSteps,
            lastExec,
            ...logger.errorFields(err),
        });
        const safe = userFacingStepFailure(errorClass, err);
        await DBOS.runStep(
            async () => {
                const ended = unwrapOrThrow(
                    await updateStepExecution(deps.pool, input.runId, input.stepId, {
                        status: "failed",
                        durationMs,
                        error: safe,
                        attempts: 1,
                        lastErrorClass: errorClass,
                    }),
                );
                if (ended) recordStepCompleted({ agentId: input.agentId, status: "failed", durationMs });
            },
            {
                name: errorClass === "lineage_attestation" ? "mark-failed-attestation" : "mark-failed",
            },
        );
        await emitActivity("failed", safe);
        throw new Error(safe);
    };

    // Live per-step file tree. The sandbox executor posts on-change deltas per
    // exec; the body folds them into one cumulative path set (across every exec
    // of the step) and emits the FULL tree under a stable per-step reconciling
    // id — the terminal `walkArtifacts` tree reconciles onto the same id at step
    // end. Full-tree + reconciling means an observer reconnecting from offset 0
    // still converges (raw deltas alone would not). The fold is live view only:
    // a replayed tool call returns its cached result and folds no delta, thus
    // after a recovery the live tree holds the deltas of the later execs until
    // the terminal tree reconciles it.
    const treeFileId = stepPartId("step-file-tree", input.runId, input.stepId);
    const treeFiles = new Set<string>();
    const emitFileTree = (): Promise<void> =>
        safeEmit({
            type: "data-step-file-tree",
            id: treeFileId,
            runId: input.runId,
            stepId: input.stepId,
            files: buildFileTree([...treeFiles].map((path) => ({ path }))),
        });

    // One translator from sandbox/loop events to the typed per-step parts
    // consumers render. Add a new sandbox event kind as one case here. `data-step-activity`
    // / `data-step-file-tree` are what the run side panel reads — raw loop events
    // and per-exec deltas are not, so the fold is what makes the live activity and
    // file tree visible during a step.
    const emit: EmitFn = async (event) => {
        if (isChatDataPart(event)) {
            const delta = sandboxTreeDelta(event);
            if (delta) {
                applyTreeDelta(treeFiles, delta);
                await emitFileTree();
                return;
            }
            // The progress of a tool call becomes the current activity of the step, with no entry in the history.
            // It comes from inside the step of the call, thus the wall clock dates it.
            const progress = toolProgressOf(event);
            if (progress !== null) {
                await safeEmit(activityEmission(input, toolActivityKey(progress.toolUseId), "executing", progress.text, new Date().toISOString()).activity);
                return;
            }
            await safeEmit(event);
            return;
        }
        // Forward the raw orchestration / model-delta event under the loop-event
        // envelope, and surface each tool call as live step activity.
        await safeEmit({ type: "data-loop-event" as const, data: { stepId: input.stepId, event: withoutToolValues(event) } });
        if (event.type === "tool-started") {
            await emitActivity("executing", activityForTool(event.name, event.detail), event.toolUseId);
        }
    };

    // The row and not the result of this workflow, because a step that failed or was canceled has no result.
    const recordModels = async (models: readonly AnsweredBy[]): Promise<void> => {
        const recorded = await recordStepModels(deps.pool, { runId: input.runId, stepId: input.stepId, models });
        if (recorded.isErr()) logger.error("the models of a reply were not recorded", logger.errorFields(recorded.error));
    };

    const initial: LoopMessage[] = [{ role: "user", content: `${input.prompt}\n\n${renderTurnBudget(agent.maxIterations)}` }, ...(stepInstance?.waiting ?? [])];

    await emitActivity("executing", `Running ${input.agentId}`);

    // A template step runs its template, thus an agent with no `run_template` cannot do the step, and it runs no loop.
    const templateUnrunnable = input.template !== undefined && !agent.tools.some((tool) => tool.id === RUN_TEMPLATE_TOOL_ID);

    let transcript: LoopMessage[] = initial;
    let steps: readonly LoopStep[] = [];
    let finishReason = "blocked";
    // `false` until the loop reports otherwise: a loop that throws never reached its cap.
    let hitMaxSteps = false;
    let stepUsage: TokenUsageRollup | undefined;
    // The model of the launch: a recovery after a change of the model of the host keeps the model of the run.
    let endedOn: { readonly provider: ChatProvider; readonly askedModel?: string } = { provider: providerOfModel(deps.provider, input.setup.model) };
    if (!templateUnrunnable) {
        const loopOptions = {
            recordModels,
            provider: endedOn.provider,
            signal: neverAbort,
            emit,
            usageRecorder: deps.usageRecorder,
            toolOutputStore: deps.toolOutputStore,
            // The agent declares the output tool of the file-metadata follow-up
            // request from its first request, and the task must not use it.
            policy: {
                mask: maskExcept(
                    declared.map((tool) => tool.id),
                    [SUBMIT_FILE_METADATA_TOOL_ID, SUBMIT_STEP_SUMMARY_TOOL_ID],
                ),
            },
            // A message of the run agent reaches the step at its next request.
            inbox: stepInboxOf(deps, stepInstance, childWorkflowId),
            // A blocker ends the step: the agent declared that it cannot do the work.
            stopWhen: (done: readonly LoopStep[]) => blockerOf(done) !== null,
            pause: pause.afterFailure,
            // The ask goes to the stream of the run, and the host answers it by its id.
            approve:
                deps.askGateway === undefined
                    ? undefined
                    : workflowApproval({
                          gateway: deps.askGateway,
                          workflowId: childWorkflowId,
                          scopeNow: () => ({
                              analysisId: input.analysisId,
                              orgId: input.runSession.identity.org,
                              userId: input.runSession.identity.user,
                              runId: input.runId,
                              stepId: input.stepId,
                          }),
                          stepPrefix: "sandbox-step",
                          emitPart: safeEmit,
                          waitSeconds: "until-answered",
                      }),
            // A denied call leaves the step agent its other sources, or a blocker.
            continuesAfterDenial: true,
        };
        try {
            // A template step that ends with no successful run of its template and no blocker gets one follow-up
            // request that asks for the run. An open step runs the loop alone.
            const agentResult =
                input.template === undefined
                    ? await runLoop(agent, initial, session, loopOptions)
                    : await runWithSalvage(agent, initial, session, loopOptions, {
                          tools: agent.tools.map((tool) => tool.id).filter((id) => id !== SUBMIT_FILE_METADATA_TOOL_ID && id !== SUBMIT_STEP_SUMMARY_TOOL_ID),
                          nudge: TEMPLATE_RUN_NUDGE,
                          maxRequests: TEMPLATE_RUN_SALVAGE_REQUESTS,
                          stopWhen: (done) => blockerOf(done) !== null,
                          hasOutcome: (done) => hasSuccessfulTemplateRun(done) || blockerOf(done) !== null,
                      });
            transcript = agentResult.messages;
            steps = agentResult.steps;
            finishReason = agentResult.finish.reason;
            hitMaxSteps = agentResult.finish.cappedOut;
            stepUsage = agentResult.finish.usage;
            endedOn = agentResult;
        } catch (err) {
            // A failure with a cause of a pause waited in the loop, thus this one fails the step: tear down, mark failed (scrubbed), re-raise so
            // the parent's `getResult` sees ERROR and the fail-fast cascade fires.
            // `failStep` always throws; the outer `throw` is for control-flow analysis.
            // oxlint-disable-next-line typescript/only-throw-error -- `failStep` always throws inside; the outer `throw` only ends the code path, and a wrapper would erase the scrubbed cause the parent reads.
            throw await failStep("agent_loop", err);
        }
    }

    // What the step's loop spent, emitted the moment the loop is done and before
    // any branch that can end the step — so a step that later blocks or fails its
    // post-step pipeline has still reported what it cost.
    //
    // No rollup means NO PART: the part's contract is to carry a step's rollup,
    // and a loop that reported nothing has none to carry. A part naming the step
    // with an absent usage field would be a claim about a figure nobody made.
    //
    // Stable id per (runId, stepId), like every other step part here, so a
    // DBOS-replayed body's re-emission folds latest-wins onto the one part
    // instead of appearing twice on the run's stream.
    if (stepUsage) {
        await safeEmit({
            type: "data-step-usage",
            id: stepPartId("step-usage", input.runId, input.stepId),
            runId: input.runId,
            stepId: input.stepId,
            agentId: input.agentId,
            modelId: agent.model,
            usage: stepUsage,
        });
    }

    /** Run a question to the registry until it is done. A person repairs a refusal with the suspend flag, and time an outage. */
    const throughWaits = async <T extends ResultsRecord | RegistrationRecord>(ask: () => Promise<T | RegistryWait>): Promise<T> => {
        for (let attempt = 0; ;) {
            const record = await ask();
            if (record.kind === "suspended") {
                await pauseAtGate(pause, record.reason);
                attempt = 0;
            } else if (record.kind === "outage") {
                const outage = new HostOutage(undefined, { code: record.code });
                const end = await pause.afterFailure(outage, attempt);
                if (end === undefined) throw outage;
                attempt = end === "retry" ? attempt + 1 : 0;
            } else return record;
        }
    };

    // A program that a command left in the background writes until the machine goes.
    const machineGoesFirst = !DBOS.isInWorkflow() || (await DBOS.patch(MACHINE_GOES_FIRST_PATCH));
    if (machineGoesFirst) await tryRelease(logger, deps, childWorkflowId);
    const askResults = async (): Promise<ResultsRecord | RegistryWait> => {
        const coordinates = { resourceId: input.analysisId, runId: input.runId, stepId: input.stepId };
        const asked = await passGate("ArtifactRegistry.resultsOf", deps.artifactRegistry.resultsOf(coordinates, session));
        if (asked.isOk()) return { kind: "results", results: asked.value };
        const waiting = waitingRecordOf(asked.error, logger);
        if (waiting === undefined) throw new Error(`the registry gave no results of the step: ${asked.error.reason}`);
        return waiting;
    };
    let results: StepResults;
    try {
        const listed = await throughWaits(machineGoesFirst ? () => DBOS.runStep(askResults, { name: "list-results" }) : askResults);
        results = possibleResults(listed.results, runStepDir(input.runId, input.stepId));
    } catch (failure) {
        // oxlint-disable-next-line typescript/only-throw-error -- `failStep` always throws inside; the outer `throw` only ends the code path, and a wrapper would erase the scrubbed cause the parent reads.
        throw await failStep("lineage_attestation", failure);
    }
    const manifest = results.files
        .filter(({ path }) => path !== STEP_SUMMARY_FILE)
        .map((file): ArtifactManifestEntry => ({ ...file, stepId: input.stepId, runId: input.runId, type: inferArtifactType(file.path) }));

    // Blocker (see the harness-sandbox-agents spec): the agent declared it cannot fulfil the step. A
    // blocked step has no deliverables — skip the artifact post-step pipeline,
    // mark `blocked` (carrying the reason), emit the blocked part, and return a
    // terminal-failure status so the parent's fail-fast cascade fires.
    //
    // The capped-out empty case routes into the same branch: a loop that spent
    // every iteration and persisted nothing has no deliverables, and a green
    // status would attest an empty step. A blocker outcome keeps its own
    // reason. A capped-out step WITH artifacts stays on the completed path,
    // because partial output is real output.
    //
    // A template step is done only after a successful run of its template: a step that ended without one, or
    // that had no way to run it, is blocked with that reason.
    //
    // The recorded calls give the blocker on the first run and on each replay alike.
    const blockerOutcome = blockerOf(steps);
    const cappedOutEmpty = hitMaxSteps && manifest.length === 0;
    const templateReason =
        input.template === undefined || blockerOutcome
            ? undefined
            : templateUnrunnable
              ? TEMPLATE_SOURCE_ABSENT_REASON
              : hasSuccessfulTemplateRun(steps)
                ? undefined
                : TEMPLATE_NOT_RUN_REASON;
    if (blockerOutcome || cappedOutEmpty || templateReason !== undefined) {
        const blockedReason = blockerOutcome?.reason ?? templateReason ?? CAPPED_OUT_EMPTY_REASON;
        if (!machineGoesFirst) await tryRelease(logger, deps, childWorkflowId);
        await releaseInstance();
        const durationMs = (await DBOS.now()) - startedAt;
        await DBOS.runStep(
            async () => {
                const ended = unwrapOrThrow(
                    await updateStepExecution(deps.pool, input.runId, input.stepId, {
                        status: "blocked",
                        durationMs,
                        error: blockedReason,
                        blockedReason,
                        attempts: 1,
                        lastErrorClass: "blocked",
                        finishReason,
                        hitMaxSteps,
                        usage: stepUsage ?? null,
                    }),
                );
                if (ended) recordStepCompleted({ agentId: input.agentId, status: "failed", durationMs });
            },
            { name: "mark-blocked" },
        );
        await safeEmit({
            type: "data-step-blocked",
            id: stepPartId("step-blocked", input.runId, input.stepId),
            runId: input.runId,
            stepId: input.stepId,
            agentId: input.agentId,
            reason: blockedReason,
        });
        await emitActivity("failed", "Step blocked");
        return {
            status: "blocked",
            durationMs,
            finishReason,
            error: blockedReason,
            usage: stepUsage,
        };
    }

    // (4-8) post-step — the body is the explicit composition: the manifest from
    // the single walk above threads each stage's typed output into the next.
    // Helpers run inline (not `DBOS.runStep`-wrapped), so a replay re-executes
    // this section. Each helper is best-effort (`safeRun*` logs + degrades) so a
    // single failure never fails the step.
    const postCtx: PostStepContext = {
        input,
        session,
        transcript,
        agent,
        fileMetadata,
        stepDir,
        lineageCollector,
        startedAtFsMs,
        startView,
        provider: endedOn.provider,
        askedModel: endedOn.askedModel,
        recordModels,
    };

    await emitActivity("generating-metadata", "Describing output files");
    // The two post-step LLM producers are wrapped in `DBOS.runStep` so their
    // outputs are checkpointed (see the harness-durable-runtime spec): the conditional terminal emits they
    // gate (`data-step-summary`, file-tree) stay replay-stable and the billed
    // LLM calls are not re-issued on recovery. The remaining stages (walk /
    // reconcile / sync / index) stay inline — a separate follow-up. The
    // checkpoint keeps the exchange's messages so a replay's prefix matches.
    const { notes, messages: metadataMessages } = readStepFileMetadata(
        await safeRunValue(
            logger,
            () =>
                DBOS.runStep(() => generateStepFileMetadata(deps, postCtx, manifest), {
                    name: "post-step.generate-file-metadata",
                }),
            "post-step.metadata",
            NO_STEP_FILE_METADATA,
        ),
    );
    await emitActivity("generating-summary", "Summarizing step results");
    const summary = await safeRunValue(
        logger,
        () =>
            DBOS.runStep(() => generateStepSummaryAndWrite(deps, postCtx, manifest, metadataMessages), {
                name: "post-step.generate-step-summary",
            }),
        "post-step.summary",
        undefined,
    );
    // The summary of the host registers beside the files of the agent, under its own role. The registration hashes
    // it from the disk, and it drops the entry when the write of the summary failed.
    const registrationManifest: readonly ArtifactManifestEntry[] =
        summary && summary.markdown.trim().length > 0
            ? [...manifest, { stepId: input.stepId, runId: input.runId, path: STEP_SUMMARY_FILE, size: 0, type: "output" }]
            : manifest;
    // Lineage attestation (registration) is fail-fast (see the artifact-manifest spec): unlike
    // the best-effort enrichment stages, a failure here orphans the step's real
    // outputs, so it fails the step loudly instead of finishing green. Transient
    // managed-root errors are already retried in the client, so a failure here is
    // persistent — tear down, mark failed, and re-raise so the parent's fail-fast
    // cascade fires (mirrors the agent-loop failure path). The byte-sync is
    // attempted after the registration on every arm, so a rejected registration
    // still uploads the bytes of whatever DID register: the rows that registered
    // carry `artifact_id` with `file_id` still NULL, which is exactly what
    // `queryUnsyncedStepArtifacts` selects, and a row that never registered is not
    // selected, so the sync stays idempotent under re-execution.
    await emitActivity("persisting", "Registering artifacts");
    let registeredFiles: StepFiles | undefined;
    // The step records how the registration ended, and the body branches on that record only. Thus a replay takes the same
    // way and calls no host, also when the host gives a different answer now. A final failure is the error of the step.
    const register = async (): Promise<RegistrationRecord | RegistryWait> =>
        await DBOS.runStep(
            async () => {
                let registration: Awaited<ReturnType<typeof registerResults>>;
                try {
                    registration = await registerResults(deps, postCtx, registrationManifest, results.notStored);
                } finally {
                    // A notice: it never displaces a registration failure as the cause of one.
                    await deliverNotice(
                        logger.named("post-step.sync"),
                        "ArtifactRegistry.sync",
                        deps.artifactRegistry.sync({ resourceId: input.analysisId, runId: input.runId, stepId: input.stepId }, session),
                    );
                }
                if (registration.isOk()) {
                    const { notStored, ...files } = registration.value;
                    registeredFiles = files;
                    const keptFiles = files.entries.flatMap((entry) => (entry.kind === "file" ? [entry.file] : entry.members));
                    const { analysisId: resourceId, runId, stepId } = input;
                    const { pool, provRecorder: recorder, artifactRegistry: registry, workspaceFs, leases } = deps;
                    await keepStepFacts(
                        { recorder, lookAtFiles, registry, readAccess: workspaceFs.readAccess, leases, pool, logger },
                        {
                            step: { resourceId, runId, stepId, startedAtFsMs },
                            session,
                            view: startView,
                            acts: lineageCollector.getActs(),
                            leaseKey: childWorkflowId,
                            results: keptFiles,
                        },
                    );
                    const kept = new Set(keptFiles.map(({ path }) => path));
                    return { kind: "registered", notStored, dropped: registrationManifest.flatMap(({ path }) => (kept.has(path) ? [] : [path])) };
                }
                const failure = registration.error;
                const waiting = failure.kind === "refused" ? waitingRecordOf(failure.refusal, logger) : undefined;
                if (waiting !== undefined) return waiting;
                throw new Error(describeStepRegistrationFailure(failure));
            },
            { name: "register-artifacts" },
        );
    let notStored: readonly FileNotStored[];
    let stepFiles: StepFiles;
    try {
        const registration = await throughWaits(register);
        notStored = registration.notStored;
        const dropped = new Set(registration.dropped);
        stepFiles =
            registeredFiles ??
            (await readStepFiles(
                stepDir,
                registrationManifest.filter(({ path }) => !dropped.has(path)),
                logger,
            ));
    } catch (attestationErr) {
        if (isWorkflowCancellation(attestationErr)) throw attestationErr;
        // oxlint-disable-next-line typescript/only-throw-error -- `failStep` always throws inside; the outer `throw` only ends the code path, and a wrapper would erase the scrubbed cause the parent reads.
        throw await failStep("lineage_attestation", attestationErr);
    }

    const postArtifacts: PostStepArtifacts = { notes, summary, ...stepFiles };

    const stepOutputs = collectStepOutputs(postArtifacts);

    await emitActivity("indexing", "Indexing outputs for search");
    await safeRun(logger, () => writeStepNotes(deps, postCtx, postArtifacts), "post-step.notes");

    // (9) release — the step instance ends its turn.
    if (!machineGoesFirst) await deps.leases.release(childWorkflowId);
    await releaseInstance();

    // (10) mark-terminal + emit. The outcome metric is recorded inside the same
    // step as the ledger row: a replayed body reads the cached step and records
    // nothing again. A cancel that ended the row first counted the step.
    const durationMs = (await DBOS.now()) - startedAt;
    await DBOS.runStep(
        async () => {
            const ended = unwrapOrThrow(
                await updateStepExecution(deps.pool, input.runId, input.stepId, {
                    status: "completed",
                    durationMs,
                    attempts: 1,
                    lastErrorClass: null,
                    finishReason,
                    hitMaxSteps,
                    usage: stepUsage ?? null,
                    filesNotStored: notStored,
                }),
            );
            if (ended) recordStepCompleted({ agentId: input.agentId, status: "completed", durationMs });
        },
        { name: "mark-complete" },
    );
    // Terminal step-detail parts. file-tree + summary + output each get a
    // stable id per step so the run-stream fold + client both treat them as
    // one-per-step (file-tree reconciles; summary/output are emitted once).
    if (stepOutputs) {
        if (stepOutputs.files.length > 0) {
            await safeEmit({
                type: "data-step-file-tree",
                id: stepPartId("step-file-tree", input.runId, input.stepId),
                runId: input.runId,
                stepId: input.stepId,
                files: buildFileTree(stepOutputs.tree),
            });
        }
        if (stepOutputs.summary !== undefined) {
            await safeEmit({
                type: "data-step-summary",
                id: stepPartId("step-summary", input.runId, input.stepId),
                runId: input.runId,
                stepId: input.stepId,
                agentId: input.agentId,
                markdown: stepOutputs.summary.markdown,
                resultLine: stepOutputs.summary.resultLine,
            });
        }
        if (stepOutputs.files.length > 0) {
            await safeEmit({
                type: "data-step-output",
                id: stepPartId("step-output", input.runId, input.stepId),
                runId: input.runId,
                stepId: input.stepId,
                agentId: input.agentId,
                files: stepOutputs.files.map((f) => ({
                    path: f.path,
                    size: f.size,
                    fileType: f.fileType,
                    description: f.description,
                    target: f.target,
                })),
                artifactCount: stepOutputs.files.length,
                durationMs,
                finishReason,
                hitMaxSteps,
            });
        }
    }

    await emitActivity("complete", "Step complete");

    return {
        status: "complete",
        durationMs,
        finishReason,
        error: null,
        usage: stepUsage,
        summarized: summary !== undefined && summary.markdown.trim().length > 0,
        filesNotStored: notStored.length > 0 ? notStored : undefined,
    };
}

/**
 * Claim the thread of the step instance for the workflow of the step, in a step. The claim takes the messages that the
 * run agent sent before the start, and the step gets them after its seed. `undefined` for a step with no instance.
 */
async function beginStepInstance(
    deps: SandboxStepDeps,
    input: SandboxStepInput,
    turnId: string,
): Promise<{ readonly threadId: string; readonly waiting: readonly LoopMessage[] } | undefined> {
    const instances = deps.instances;
    const instance = input.instance;
    if (instances === undefined || instance === undefined) return undefined;
    const waiting = await DBOS.runStep(async (): Promise<LoopMessage[]> => [...(await instances.beginTurn(instance.threadId, turnId)).items], {
        name: "step-instance.begin",
    });
    return { threadId: instance.threadId, waiting };
}

/** The inbox of the step instance: the messages of the run agent, taken at each step boundary. */
function stepInboxOf(deps: SandboxStepDeps, stepInstance: { readonly threadId: string } | undefined, turnId: string): LoopInbox | undefined {
    return stepInstance === undefined || deps.instances === undefined ? undefined : deps.instances.inboxOf(stepInstance.threadId, turnId, 0);
}

/**
 * The instance tools of the step: `ask` and `progress` to the run agent, `report`, and `submit`. The report and the ask
 * record the decisions of the run. A step with no instance gets `report` and `submit` only.
 */
async function stepToolsOf(
    deps: SandboxStepDeps,
    input: SandboxStepInput,
    stepInstance: { readonly threadId: string } | undefined,
    turnId: string,
): Promise<Tool[]> {
    const instance = input.instance;
    const report = createStepReportTool(
        instance === undefined
            ? undefined
            : async (reason, invocationId) => {
                  unwrapOrThrow(
                      await recordRunDecisionCounted(deps.pool, {
                          runId: input.runId,
                          callKey: `${instance.threadId}:${invocationId}`,
                          kind: "step_report",
                          stepId: input.stepId,
                          actor: "step",
                          latitude: instance.latitude,
                          detail: { reason },
                      }),
                  );
              },
    );
    const submit = createSubmitStepSummaryTool();
    const instances = deps.instances;
    if (instances === undefined || instance === undefined || stepInstance === undefined) return [report, submit];
    const row = unwrapOrThrow(await readInstance(deps.pool, stepInstance.threadId));
    if (row === null) return [report, submit];
    const sendTools = instances.toolsFor(row, { turnId, generation: 1, step: { runId: input.runId, stepId: input.stepId, latitude: instance.latitude } });
    return [...sendTools, report, submit];
}

/**
 * Best-effort wrapper for non-load-bearing post-step calls. Logs and
 * swallows non-fatal failures — these are reflected in the step summary
 * but do not fail the step itself (synthesis/sync/index can be retried).
 */
async function safeRun(logger: Logger, fn: () => Promise<void>, label: string): Promise<void> {
    try {
        await fn();
    } catch (err) {
        if (isWorkflowCancellation(err)) throw err;
        // The stage rides as a namespace, not interpolated prose: `label` is what
        // says WHICH post-step stage degraded, and a reader must be able to filter
        // on it without parsing the message.
        logger.named(label).warn("failed (non-fatal)", logger.errorFields(err));
    }
}

/**
 * `safeRun` for a value-returning post-step stage: on a non-fatal failure it
 * logs and yields `fallback` so the body can thread a safe default downstream
 * instead of aborting the post-step pipeline.
 */
async function safeRunValue<T>(logger: Logger, fn: () => Promise<T>, label: string, fallback: T): Promise<T> {
    try {
        return await fn();
    } catch (err) {
        if (isWorkflowCancellation(err)) throw err;
        // The stage rides as a namespace, not interpolated prose: `label` is what
        // says WHICH post-step stage degraded, and a reader must be able to filter
        // on it without parsing the message.
        logger.named(label).warn("failed (non-fatal)", logger.errorFields(err));
        return fallback;
    }
}

/** Release the lease of a step that failed or blocked. The sweep of the leases covers a failed release. */
async function tryRelease(logger: Logger, deps: SandboxStepDeps, leaseKey: string): Promise<void> {
    try {
        await deps.leases.release(leaseKey);
    } catch (err) {
        if (isWorkflowCancellation(err)) throw err;
        logger.warn("release failed (non-fatal)", logger.errorFields(err));
    }
}
