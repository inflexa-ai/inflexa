/**
 * `executeAnalysis` — the parent DBOS workflow.
 *
 * Shape (every external interaction is a `DBOS.runStep` so a crashed parent
 * replays from the cache instead of repeating side effects):
 *
 *  1. `validateAndInit`
 *     - validate the plan DAG (cycle / missing-dep / dup-id)
 *     - create the run dir
 *     - open the running charge
 *     - emit `data-run-started`
 *     Inputs are NOT materialized here: the workspace tree's `data/` inputs must
 *     already be populated by the embedder before the run is triggered — the
 *     workflow neither downloads nor stages input data.
 *     The launch authorized the run, and the session rides in `input.runSession` — the
 *     workflow body never mints, never reads the JWT back from `cortex_runs`.
 *  2. Scheduler loop
 *     - maintain `completedSet` + `inFlightHandles`
 *     - dispatch every `scheduleReady(plan, completedSet, startedSet)` via
 *       `DBOS.startWorkflow` with deterministic child id
 *       `"${parent.workflowID}-${N}"` (N is the step's stable index)
 *     - compose each child's seed prompt HERE, at dispatch (`composeStepSeed`,
 *       inside a durable step): the moment a step is dispatched is the first
 *       moment its dependencies' results exist, so this is the only place the
 *       seed can name them
 *     - each child input is `forStep(input.runSession, stepId)` for the
 *       session field
 *     - emit `data-dag-state` (reconciling by id) on every dispatch +
 *       completion
 *     - await child results via `getResult` (these are themselves cached
 *       in DBOS, so parent recovery does NOT re-run completed children)
 *  3. Failure isolation
 *     - a child settling `failed`/`blocked` (or throwing for a cause that is
 *       not a suspension) dooms only its transitive dependents: they can never
 *       become dependency-satisfied, are marked `skipped` on the dag-state
 *       part, and are never dispatched. In-flight siblings and independent
 *       ready steps continue; the loop drains and the run finalises (typically
 *       `partial`).
 *  4. Pause (work-pause spec)
 *     - a step pauses in its own workflow, and the parent waits for its result as
 *       for a step that runs. The other steps go on, and the run row stays
 *       `running`
 *     - a refusal of the `RunCharge.open` gate with the suspend flag pauses the
 *       run before any step starts, and the charge opens again after the resume
 *  5. The run agent
 *    - each dispatched step is an agent instance under the run agent of the run,
 *      and the scheduler puts the events of the steps into the inbox of the run
 *      agent: a submitted summary, a reported blocker, and a failed step
 *    - when no step runs and none can start, the body puts `run.steps.ended`, and
 *      it waits for the outcome of the run agent with no deadline: a synthesis, a
 *      report with no synthesis, or a failure of the run agent
 *  6. `collectAndComplete` (terminal — runs on ALL paths)
 *     - determine final status from completed/cancelled/failed counts
 *     - update `cortex_runs.status` + `error`. When the write changes the row,
 *       the same step emits `run_completed` before the commit, records the run
 *       outcome metric plus the outcome of every settled step whose child never
 *       wrote its own terminal row (a cancelled child, or one that died before
 *       `failStep`), closes the running charge with the matching outcome, and
 *       revokes the run authorization through the injected `runAuthorizer`
 *     - the write retries with backoff on a failed transaction. When the write is
 *       refused, or fails on each attempt, the body closes the charge in its own
 *       step. Then the revoke step emits `run_completed` and revokes. After a
 *       failed write the row stays `running`, so the body records its run end as a
 *       workflow event for the run canceler
 *     - emit terminal stream part
 *    - puts the report of the run agent, or `run.failed`, into the inbox of each subscribed thread. It
 *      writes no message of a thread: a turn of the thread takes the item.
 */

import type { AnsweredBy } from "../provenance/answered-by.js";
import { hostFailureOf } from "../catalog/sign-in.js";
import { describeFsError } from "../lib/fs-result.js";
import { runOutside } from "../background/promote.js";
import { putItem, type ItemPayload } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { putRunItem, putStepWatched, type RunItemKind, type StepEndStatus } from "../inbox/run-items.js";
import { putToSubscribers, RUN_AGENT_ID, runAgentHandleOf, runOutcomeOf } from "../agents/run-agent.js";
import { cancelStepsOf, RUN_AGENT_OUTCOME_TOPIC, RunAgentOutcomeSchema, type RunAgentOutcome } from "../agents/run-agent-turn.js";
import type { RunAgentReportPayload } from "../inbox/run-agent-kinds.js";
import { stripNulCharacters } from "../input-sanitization.js";
import { dropUnstartedStepMessages, runAgentOfRun, startStepInstance, waitingStepMessages } from "../state/agent-instances.js";
import { clearPausesOfWork } from "../state/paused-work.js";
import { abortPendingAsksOfRun } from "../tools/approval/queries.js";
import { watchesStep, type StepWatchEvent } from "../state/run-subscriptions.js";
import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { DBOS, type StepConfig, type WorkflowHandle } from "@dbos-inc/dbos-sdk";
import { DEFAULT_EXECUTOR_ID } from "../catalog/builtins.js";
import { ownerOf } from "../catalog/owner.js";
import { agentSnapshotOf, pinnedTemplatesOf, type RunSetupSnapshot, type StepSetupSnapshot } from "../catalog/snapshot.js";
import type { AgentCatalogs } from "../catalog/types.js";
import { createTemplateRouter } from "../tools/knowledge/template-router.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { err, ok, okAsync, type Result, type ResultAsync } from "neverthrow";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Querier } from "../state/db.js";

import { forStep } from "../auth/types.js";
import type { RunSession } from "../auth/types.js";
import { MAX_FILES_NOT_STORED } from "../execution/artifact-registry.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { countEndedSteps, endRunAgent } from "../execution/run-canceler.js";
import { finishRunEnd, sourceFoldersOf } from "../execution/run-facts.js";
import { runEndIdOf } from "../execution/run-launcher.js";
import { RUN_END_EVENT_KEY, type RecordedRunEnd } from "../execution/run-end-record.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { deliverNotice, passGate, type GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { ATTR_INFLEXA_STEP_ID, stableSpan } from "../lib/otel-spans.js";
import { recordRunCompleted, recordStepCompleted, stepOutcomeOf } from "../lib/metrics.js";
import { canPassLater, describeDbError, tryMutation, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import { ResultError, unwrapOrThrow } from "../lib/result.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { RunSynthesisSchema } from "../schemas/run-synthesis.js";
import {
    countArtifactsByRuns,
    endOpenStepsOfRun,
    type EndedStep,
    lockRun,
    insertStepExecution,
    queryFilesNotStored,
    queryStepArtifactPaths,
    queryStepModels,
    seedStepExecutions,
    setRunSynthesisOutcome,
    type SynthesisOutcome,
    updateRunStatus,
    updateStepExecution,
} from "../state/index.js";
import type { SynthesisStatus, UpdateStepExecutionInput } from "../state/index.js";
import { addChatUsage, hasReportedUsage, type AgentRunUsage } from "../loop/metrics.js";
import type { PauseWaiter, RunCompletedPart, RunSynthesisPart } from "../contracts/chat-parts.js";
import type { StepExecutionStatus } from "../contracts/schemas/chat-parts.js";
import type { TokenUsageRollup } from "../contracts/usage.js";
import { loadStepSummaries, methodSourcesBlock, readRunSynthesis, type LoadedStepSummaries, type LoadStepSummariesInput } from "../execution/run-synthesis.js";
import { readRunMethods } from "../execution/run-methods.js";
import { shortLineOf } from "../execution/short-line.js";
import { claimViewsOfGrounding } from "../execution/step-methods.js";
import { MAX_UPSTREAM_ARTIFACTS, composeStepBriefing, emptyStepMemory, type StepBriefing, type UpstreamHandoff } from "../prompts/briefing.js";
import { stepMemoryFromEntries } from "../memory/derive.js";
import type { MemoryPort } from "../memory/port.js";
import { isTemplateStep, stepTemplateOf, type AnalysisStep, type ClaimView, type RunnerBrief } from "../schemas/workflow-state.js";
import type { ChatProvider, EmbeddingProvider } from "../providers/types.js";
import type { TemplateSource } from "../tools/knowledge/client.js";
import type { StepTemplate } from "../tools/knowledge/run-template.js";
import { resolveTemplateContract } from "../tools/knowledge/template-binding.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import { emitApproval, type ProvenanceSeam, type RunProvenanceEvent } from "../provenance/seam.js";
import type { RunCharge, RunChargeOutcome } from "../billing/run-charge.js";
import {
    SYNTHESIS_STEP_ID,
    runDir,
    runStepDir,
    STEP_WORK_DIR,
    stepRunId,
    stepSummaryPaths,
    stepWritePrefix,
    toSandboxPath,
    type ResolveWorkspaceRoot,
} from "../workspace/paths.js";
import { renderProjectMap } from "../workspace/project-map.js";
import { resolveProjectViewOf, type ResolveProjectView } from "../workspace/project-view.js";
import type { ReadAccess } from "../workspace/read-access.js";
import { MAX_PROJECTED_INDEX_ROOTS } from "../app/data-profile-orientation.js";
import { readSessionProfiles } from "../app/session-profiles.js";
import { type PlanStep, computeTopologicalLevels, scheduleReady, validatePlanDag } from "./execute-analysis-scheduler.js";
import { pauseAtGate, readWhenHostAnswers, viewWhenHostAnswers, workPause, type InPlacePause, type WorkPause } from "./pause.js";
import type { WaitTimes } from "./wait-in-place.js";
import type { SandboxStepInput, SandboxStepResult } from "./sandbox-step.js";
import { presentGet } from "../lib/present.js";

/** Registered child sandbox-step callable the parent's child-dispatch closes over. */
type SandboxStepCallable = (input: SandboxStepInput) => Promise<SandboxStepResult>;

// ── Workflow input/output shapes ─────────────────────────────────────

/** Quick-display finding on the run-completed card. Mirrors the wire schema's RunCompletedFinding. */
export type RunFinding = {
    readonly title: string;
    readonly confidence: "high" | "medium" | "low";
};

export type ExecuteAnalysisInput = {
    readonly analysisId: string;
    /** Plan id — the dedup key for the partial-unique index on cortex_runs. */
    readonly planId: string;
    /** Human-readable plan summary for the run-started card (title or narrative). */
    readonly planSummary: string;
    /** Plan steps with `id` and `depends_on`. Validated before any side effect. */
    readonly steps: readonly PlanStep[];
    /** Optional thread id for cortex_runs.thread_id (UI breadcrumb only). */
    readonly threadId?: string | null;
    /**
     * The plan's steps, keyed by id — the instruction DATA each step's seed is
     * composed FROM, not a pre-rendered prompt string. The seed itself is
     * composed per step at dispatch (`composeStepSeed`), because that is the
     * first moment a step's dependencies have produced anything to tell it
     * about. Snapshotted here at the async edge so the body never re-reads the
     * plan row (a mid-run plan edit cannot change a running run's instructions).
     */
    readonly planStepById: Readonly<Record<string, AnalysisStep>>;
    /** The request that the plan answers, which the seed of each step renders. Absent when the plan stores none. */
    readonly request?: string;
    /**
     * The view of each claim that a step of the plan cites, as the plan saved it. The seed of a step renders
     * the title of each of its claims. Absent on a plan with no claim view, and on a run started before the
     * field existed: the seed then renders the claim ids only.
     */
    readonly claims?: readonly ClaimView[];
    /** Per-step agent id: an executor of the setup of the run. */
    readonly agentByStepId: Readonly<Record<string, string>>;
    /**
     * The setup of the run at its launch: each executor and the run agent with its prompt, its attachments, its skill
     * versions, and its model, and the versions of the custom templates of the plan. Each step and the run agent build
     * from it.
     */
    readonly setup: RunSetupSnapshot;
    /**
     * Replay-stable run-level synthesis decision. Absent preserves the legacy
     * behavior for workflows persisted before this field existed.
     */
    readonly synthesisEnabled?: boolean;
    /** Whether the run launched from an approved plan or an ad hoc request. Absent defaults to `"plan"`. */
    readonly runMode?: "plan" | "adhoc";
    /**
     * The brief of the run agent of the run: the goal, what matters, the limits, and the latitude. Absent: the brief of a
     * plan with no brief, the request of the plan with the latitude `fixed`.
     */
    readonly runnerBrief?: RunnerBrief;
    /**
     * The completed steps of the source run of a retry, each mapped to the run that ran it. The run dispatches none of
     * them, and it reads their summaries, artifacts, and methods in the run of the map. Absent: the run runs each step.
     */
    readonly reusedStepRunById?: Readonly<Record<string, string>>;
    /** The paused run whose row the launch of this retry ended. The body waits for the end of its work before the first step. */
    readonly endsRunId?: string;
    /**
     * Durable `RunSession` that the launch authorized.
     * Carries the run-authorization credential, identity, scope, and `runFrame.runId`.
     * DBOS replay reconstructs it from the serialized workflow input on
     * resume — no DB read, no in-process cache.
     */
    readonly runSession: RunSession;
    /** The person of the run row. The session can name the user of a host with no accounts. Absent on a run started before the field existed. */
    readonly launchedBy?: string;
    /** The approval of the plan by a person. Absent when a tool call or a retry started the run. */
    readonly approval?: { readonly threadId: string; readonly atMs: number; readonly approvedBy: string };
};

/** The terminal status that the run reached. */
export type ExecuteAnalysisFinalStatus = "completed" | "partial" | "failed" | "canceled";

export type ExecuteAnalysisResult = {
    readonly runId: string;
    readonly workflowId: string;
    readonly status: ExecuteAnalysisFinalStatus;
    readonly completedSteps: readonly string[];
    readonly failedSteps: readonly string[];
    readonly canceledSteps: readonly string[];
};

// ── Dep injection ─────────────────────────────────────────────────────

/**
 * One step's state inside a {@link RunObservation}. `id` is the plan slug the ledger and the
 * dependency edges use; `name` is the human phrase the plan author wrote, which is the only field
 * that says what the step is FOR. `durationMs` and `error` appear only once the step has settled
 * in a way that produced them.
 */
export type RunStepObservation = {
    readonly id: string;
    readonly name: string;
    readonly agent: string;
    readonly status: StepExecutionStatus;
    readonly durationMs?: number;
    readonly error?: string;
};

/**
 * A whole-run snapshot handed to {@link ExecuteAnalysisDeps.observeRun}.
 *
 * Deliberately a SNAPSHOT rather than a transition event. The observer is invoked from the
 * workflow body, so DBOS re-execution on recovery re-fires the whole sequence; a re-fired snapshot
 * is idempotent for any consumer that renders from the newest one it has seen, whereas re-fired
 * granular events would force every consumer to rebuild ordering and dedupe by identity. A
 * consumer that misses an invocation loses nothing permanent — the next transition restates the
 * full truth.
 *
 * Derived aggregates (completion counts, run duration) are deliberately ABSENT. They are
 * computable from `steps` and recorded authoritatively on the run's ledger row; carrying them here
 * would mint a second source that can disagree with the ledger a host also reads.
 */
export type RunObservation = {
    readonly runId: string;
    readonly analysisId: string;
    /** `running` for every mid-flight snapshot; the derived terminal status on the last one. */
    readonly status: "running" | ExecuteAnalysisFinalStatus;
    /** Every plan step, including ones that have not started — never a delta. */
    readonly steps: readonly RunStepObservation[];
};

/**
 * Construction-time deps for the parent workflow. The order-of-operations is
 * the body's own: it brackets the run, dispatches children, and synthesizes
 * directly via `DBOS.*` + the harness's helpers. Only the genuinely host-specific seams
 * stay injected — the run-charge bracket, run-authorization revoke, and the
 * registered sandbox-step callable — plus the construction inputs (provider,
 * embedder, model, keys, roots) the in-body synthesis needs.
 */
export type ExecuteAnalysisDeps = {
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    /**
     * The inbox of the subscribed threads: the kinds of the items, and the wake of a free thread. Absent: the run puts
     * no item.
     */
    readonly runItems?: RunItemsDeps;
    readonly pool: Querier & Connectable;
    /** The chat provider of the run agent of each run. The body makes no model call. */
    readonly provider: ChatProvider;
    /** The write-side embedder of the run agent, which indexes the synthesis. */
    readonly embedding: EmbeddingProvider;
    /** Registered child sandbox-step callable the body dispatches per step. */
    readonly sandboxStepCallable: SandboxStepCallable;
    /** Workspace-root resolution seam, for the run directory and the paths of a step. */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** Gives the summaries of the steps and the synthesis from the place where the host keeps them. */
    readonly readAccess: ReadAccess;
    /** The read view of the session of a run, which gives the project map of each briefing. */
    readonly resolveProjectView: ResolveProjectView;
    /** The model of the run agent of each run. */
    readonly synthesisModel: string;
    /** Run-level billing-bracket seam (managed: external bracket; OSS: no-op). */
    readonly runCharge: RunCharge;
    /** The delays of the timer of an outage. Absent: the default of the pause. */
    readonly pauseRetryDelaysMs?: readonly number[];
    readonly waitTimes?: WaitTimes;
    /** Run-authorization seam — the terminal path revokes through `revoke`. */
    readonly runAuthorizer: RunAuthorizer;
    /**
     * The memory module of the harness. Each step seed reads active goals and constraints
     * from it at dispatch, and a completed synthesis folds into it automatically.
     */
    readonly memory: MemoryPort;
    /**
     * Where the templates come from, when the embedder binds a source. The seed
     * composition reads the contract of the template of a template step through
     * it, and binds the plan settings to that contract. Absent, the seed says the
     * contract was not retrieved.
     */
    readonly templateSource?: TemplateSource;
    /** The catalogs of the host. A step reads the custom templates of the catalog of its analysis, at the versions of the launch. */
    readonly catalogs: AgentCatalogs;

    /**
     * The provenance seam of the composition. The body emits the events of the run, and the approval of its plan.
     *
     * `run_started` and `step_completed` are emitted directly in the workflow body
     * (NOT wrapped in `DBOS.runStep`) so that body re-execution on DBOS recovery
     * re-fires them — a cached step would suppress the recovery re-emission.
     * `run_completed` is emitted by the won `persist-final-status` step, or by the
     * body after that step when the step did not emit in this execution (a refused
     * or failed write, or a won step served from the DBOS cache), so a recovery
     * replay still fires it. Idempotency is the consumer's job, achieved via the
     * deterministic identifiers the events carry, not via step caching. Every call
     * site is guarded so a throwing observer never fails the run.
     *
     * Events arrive with the run's `RunSession` from durable workflow input — a
     * persisting realization needs its credential, scope, and identity.
     * Implementations may ignore the parameter.
     */
    readonly provenance?: ProvenanceSeam;

    /** Keeps the facts of the run for the provenance log. Absent: the host has no log. */
    readonly provRecorder?: ProvFactKeeper;

    /**
     * Optional, fire-and-forget observation of the run's live shape, for a host driving a UI.
     *
     * Independent of the run emit of {@link provenance} in every direction: neither is implemented
     * in terms of the other, they share no payload, and supplying one does not imply the other.
     * They exist separately because provenance closes a signed, hash-chained record under a
     * single-writer lock, while this is a lossy-tolerant display channel — coupling them would put
     * a UI repaint behind the chain's write discipline and force provenance to carry step names and
     * agent ids it has no reason to record.
     *
     * Invoked directly in the workflow body (NOT wrapped in `DBOS.runStep`) for the same reason the
     * run emit is: body re-execution on recovery must re-fire it, and a cached step would
     * suppress that. Idempotency comes free for rendering because the payload is a whole-run
     * snapshot; a host taking a DURABLE side effect on one must key it by run id and status itself.
     *
     * Synchronous by signature (`void`, never a promise) so a host needing I/O has to dispatch it
     * rather than await it inside the body's critical path. Every call site is guarded, so a
     * throwing observer never fails the run.
     */
    readonly observeRun?: (observation: RunObservation) => void;
};

// ── In-body orchestration helpers ────────────────────────────────────

/** Emit a chat data part on the parent's DBOS stream. */
function emitStreamPart(part: unknown): Promise<void> {
    return DBOS.writeStream("events", part);
}

/**
 * A failed write rolls back no side effect that succeeded. The step body logs
 * its own failure and never throws. A DBOS exception passes through with no
 * change.
 */
async function ledgerStep(log: Logger, name: string, write: () => ResultAsync<unknown, DbError> | Promise<Result<unknown, DbError>>): Promise<void> {
    // typecheck-disable-next-line must-use-result -- a ledger miss must not fail the run
    await DBOS.runStep(
        async (): Promise<Result<void, string>> => {
            const written = await write();
            if (written.isOk()) return ok(undefined);
            log.named(name).error("ledger write failed", { error: describeDbError(written.error), ...log.errorFields(written.error.cause) });
            return err(describeDbError(written.error));
        },
        { name },
    );
}

/**
 * Fire the optional run-lifecycle provenance observer, isolating a throwing
 * host observer from the workflow. The harness is host-agnostic and cannot
 * assume the callback is total; a defect in it must log loudly and be
 * swallowed, never corrupt run state — integrity enforcement lives at the
 * host's own ledger, not here.
 */
function emitProvenanceGuarded(deps: ExecuteAnalysisDeps, event: RunProvenanceEvent, session: RunSession): void {
    const emit = deps.provenance?.emitRunEvent;
    if (!emit) return;
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis");
    try {
        emit(event, session);
    } catch (err) {
        logger.error("the run emit of the provenance seam threw", { runId: event.runId, event: event.type, ...logger.errorFields(err) });
    }
}

/** The models that answered in an ended step. A failed read gives the entry of a model that nobody recorded, because a run must not fail on it. */
async function modelsOfStep(deps: ExecuteAnalysisDeps, runId: string, stepId: string): Promise<readonly AnsweredBy[]> {
    const unknown: readonly AnsweredBy[] = [{ model: null }];
    return (await queryStepModels(deps.pool, runId, stepId)).match(
        (models) => models ?? unknown,
        (error) => {
            const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis");
            logger.error("the read of the models of a step failed", { runId, stepId, ...logger.errorFields(error) });
            return unknown;
        },
    );
}

/**
 * The scheduler's live per-step state, keyed by step id. Named so the observation builder and the
 * scheduler loop share one shape rather than restating the inline literal at each site.
 */
type StepRuntimeMap = Map<string, { status: StepExecutionStatus; durationMs?: number; error?: string; startedAt?: string }>;

/**
 * The operations that a run adds to its body to show the start of each step and the synthesis in the DAG: the
 * clock read of each dispatch and the snapshot writes of the synthesis. A run that started before the patch
 * replays its recorded operations, and it writes the snapshots without these fields.
 */
const DAG_DETAIL_PATCH = "dag-step-start-and-synthesis";

/**
 * The patch of the body of the run agent: the steps as instances of the run agent, the items of the run agent, and
 * the wait for its outcome. A run that started before the run agent cannot finish in this version, and it fails at once.
 */
const RUN_AGENT_PATCH = "run-agent";

/** The patch of the watches of the steps: the end of a step puts an item into each thread that watches the step. */
const STEP_WATCH_PATCH = "step-watch";

export type RunItemsDeps = { readonly kinds: KindRegistry; readonly wake: (threadId: string) => Promise<void> };

/**
 * Put one event of the run into the inbox of each subscribed thread, as a step, and then wake the threads whose item
 * wakes. The wake runs outside the workflow, thus a wake turn is no child of the run. A wake that a crash cut is the
 * work of the sweep of the threads with wake items at the next start.
 */
async function putRunEvent(
    deps: ExecuteAnalysisDeps,
    itemsOn: boolean,
    event: { readonly runId: string; readonly kind: RunItemKind; readonly payload: ItemPayload },
): Promise<void> {
    const items = deps.runItems;
    if (!itemsOn || items === undefined) return;
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis").with({ runId: event.runId });
    const woken = await DBOS.runStep(
        async () =>
            await putRunItem(deps.pool, items.kinds, event).match(
                (threads) => threads,
                (error) => {
                    logger.warn("an event of the run did not reach the inbox", { kind: event.kind, op: error.op });
                    return [];
                },
            ),
        { name: `run-item.${event.kind}` },
    );
    for (const threadId of woken) {
        await runOutside(() => items.wake(threadId)).catch((error: unknown) =>
            logger.warn("the wake of a subscribed thread failed", { threadId, ...logger.errorFields(error) }),
        );
    }
}

/** Put one event of one step into the inbox of each thread that watches it, as a step, and then wake those threads. */
async function putStepWatchedEvent(
    deps: ExecuteAnalysisDeps,
    event: { readonly runId: string; readonly stepId: string; readonly event: StepWatchEvent; readonly payload: ItemPayload; readonly runThreadId: string },
): Promise<void> {
    const items = deps.runItems;
    if (items === undefined) return;
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis").with({ runId: event.runId });
    const woken = await DBOS.runStep(
        async () =>
            await putStepWatched(deps.pool, items.kinds, event).match(
                (threads) => threads,
                (error) => {
                    logger.warn("an event of a step did not reach its watchers", { stepId: event.stepId, event: event.event, op: error.op });
                    return [];
                },
            ),
        { name: event.event === "started" ? `step-watch.started.${event.stepId}` : `step-watch.${event.stepId}` },
    );
    for (const threadId of woken) {
        await runOutside(() => items.wake(threadId)).catch((error: unknown) =>
            logger.warn("the wake of a watching thread failed", { threadId, ...logger.errorFields(error) }),
        );
    }
}

/** The `synthesis` entry of a DAG snapshot: the in-run state of the synthesis. */
type SynthesisDagState = {
    readonly status: StepExecutionStatus;
    readonly startedAt?: string;
    readonly durationMs?: number;
    readonly error?: string;
};

/** The level of the synthesis: one above the deepest plan level, the wave of its ledger row. */
function synthesisWaveOf(levels: ReadonlyMap<string, number>): number {
    return Math.max(-1, ...levels.values()) + 1;
}

/** The `synthesis` entry that a classified synthesis outcome gives, with the clock reads of the body. */
function synthesisDagState(outcome: { status: SynthesisStatus; reason: string | null }, startedAt: string, durationMs: number): SynthesisDagState {
    switch (outcome.status) {
        case "produced":
            return { status: "completed", startedAt, durationMs };
        case "skipped_no_summaries":
        case "skipped_blocker":
            return { status: "skipped", startedAt, durationMs };
        case "failed": {
            const failed: SynthesisDagState = { status: "failed", startedAt, durationMs };
            return outcome.reason === null ? failed : { ...failed, error: outcome.reason };
        }
        default: {
            const _exhaustive: never = outcome.status;
            throw new Error(`unhandled synthesis status: ${String(_exhaustive)}`);
        }
    }
}

/**
 * The `data-dag-state` part of a run, from the workflow input and the live step state. One builder gives the
 * snapshots of the scheduler and the snapshots of the synthesis, thus they cannot disagree on a field. The
 * `synthesis` entry follows the plan steps, and it is present only when the caller gives its state.
 */
function buildDagStatePart(args: {
    input: ExecuteAnalysisInput;
    runId: string;
    levels: ReadonlyMap<string, number>;
    stepStates: StepRuntimeMap;
    synthesis?: SynthesisDagState;
}): Record<string, unknown> {
    const { input, runId, levels, stepStates, synthesis } = args;
    const steps: Record<string, unknown>[] = input.steps.map((s) => {
        const rt = presentGet(stepStates, s.id, "the runtime of the step");
        const entry: Record<string, unknown> = {
            id: s.id,
            // `input.steps` is the SCHEDULER's projection — `{id, depends_on}` and nothing
            // else — so the human name has to be joined from the snapshotted plan step. A
            // consumer reading `name` is reading it to say what the step is FOR, which the
            // id (a `T{track}S{step}` slug) cannot answer. Falling back to the id keeps the
            // field populated for a step missing from the snapshot rather than emitting an
            // empty label; `planStepById` is complete by contract (dispatch throws on a
            // miss), so the fallback is unreachable in practice.
            name: input.planStepById[s.id]?.name ?? s.id,
            agent: input.agentByStepId[s.id] ?? "unknown",
            status: rt.status,
            level: levels.get(s.id) ?? 0,
            dependsOn: [...s.depends_on],
        };
        if (rt.startedAt !== undefined) entry.startedAt = rt.startedAt;
        if (rt.durationMs !== undefined) entry.durationMs = rt.durationMs;
        if (rt.error !== undefined) entry.error = rt.error;
        // `artifactCount` and `summary` are declared on `DagStepState` and deliberately not
        // set: the parent holds neither at snapshot time, and a placeholder would make a
        // consumer's rendering confidently wrong rather than honestly incomplete.
        return entry;
    });
    if (synthesis !== undefined) {
        const entry: Record<string, unknown> = {
            id: SYNTHESIS_STEP_ID,
            name: "Synthesis",
            agent: RUN_AGENT_ID,
            status: synthesis.status,
            level: synthesisWaveOf(levels),
            dependsOn: input.steps.map((s) => s.id),
        };
        if (synthesis.startedAt !== undefined) entry.startedAt = synthesis.startedAt;
        if (synthesis.durationMs !== undefined) entry.durationMs = synthesis.durationMs;
        if (synthesis.error !== undefined) entry.error = synthesis.error;
        steps.push(entry);
    }
    return { type: "data-dag-state", id: `dag-${runId}`, runId, steps };
}

/**
 * Build the whole-run snapshot from the workflow input and the scheduler's live step state.
 *
 * Pure, so every emission point produces an identically-shaped payload from one place — a second
 * construction path is exactly how "a transition happened" acquires two definitions that drift.
 * The human `name` joins through `input.planStepById` because `input.steps` is the scheduler's
 * narrow `{id, depends_on}` projection and carries no plan vocabulary.
 */
function buildRunObservation(args: {
    input: ExecuteAnalysisInput;
    runId: string;
    status: RunObservation["status"];
    stepStates: StepRuntimeMap;
}): RunObservation {
    const { input, runId, status, stepStates } = args;
    return {
        runId,
        analysisId: input.analysisId,
        status,
        steps: input.steps.map((s) => {
            const rt = stepStates.get(s.id);
            return {
                id: s.id,
                name: input.planStepById[s.id]?.name ?? s.id,
                agent: input.agentByStepId[s.id] ?? "unknown",
                // A step absent from the map has not been reached yet; `pending` is its honest state.
                status: rt?.status ?? "pending",
                durationMs: rt?.durationMs,
                error: rt?.error,
            };
        }),
    };
}

/**
 * Fire the optional run observer, isolating a throwing host callback from the workflow.
 *
 * Deliberately a sibling of {@link emitProvenanceGuarded} rather than a shared helper: the two
 * seams carry unrelated payloads and must stay independently removable, and one shared guard would
 * have to pick a single logger namespace, making it lie about whichever seam it is not named for.
 */
function observeRunGuarded(deps: ExecuteAnalysisDeps, observation: RunObservation): void {
    if (!deps.observeRun) return;
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis.observe");
    try {
        deps.observeRun(observation);
    } catch (err) {
        logger.error("observeRun threw", { runId: observation.runId, status: observation.status, ...logger.errorFields(err) });
    }
}

/**
 * Project the sandbox-step input handed to each child. The parent owns the
 * level computation and the seed (`prompt`, composed by `composeStepSeed` at
 * dispatch); the rest comes from `ExecuteAnalysisInput`. The body fills in
 * `runSession` via `forStep` after this returns. Exported for the
 * projection tests.
 */
export function buildChildInput(args: {
    input: ExecuteAnalysisInput;
    stepId: string;
    level: number;
    runId: string;
    prompt: string;
    template?: StepTemplate;
}): Omit<SandboxStepInput, "runSession"> {
    const { input, stepId, level, runId, prompt, template } = args;
    const planStep = input.planStepById[stepId];
    if (!planStep) {
        throw new Error(`executeAnalysis: step "${stepId}" missing from planStepById — every step must carry its plan data`);
    }
    return {
        analysisId: input.analysisId,
        runId,
        stepId,
        title: planStep.name,
        agentId: input.agentByStepId[stepId] ?? DEFAULT_EXECUTOR_ID,
        setup: stepSetupOf(input, input.agentByStepId[stepId] ?? DEFAULT_EXECUTOR_ID),
        // Carried into the child because lineage classification admits a same-run
        // sibling edge only when the sibling was declared here — the scheduler's
        // ordering guarantee attaches to this list and nothing else. Read from the
        // keyed plan snapshot rather than scanning `steps`, and thrown for rather
        // than defaulted: an empty list is indistinguishable from a step that
        // genuinely declared nothing, and it silently deletes every same-run edge
        // the step was entitled to.
        dependsOn: planStep.depends_on,
        // Composed beside the seed, thus the same checkpoint carries both and a
        // replay hands the child the binding its briefing describes.
        template,
        level,
        prompt,
    };
}

// ── Seed composition (at dispatch, not at plan submission) ────────────

/**
 * Compose one step's seed — the user-content message its agent opens on.
 *
 * The composition point is the design: the scheduler calls this at the instant
 * it dispatches a step, which is the first instant at which every one of that
 * step's dependencies has *finished* and written its results down. A seed
 * rendered any earlier (at plan submission, say) cannot mention them, and the
 * agent is left to rediscover its own upstream.
 *
 * The template contract of a grounded step is read with the package, and the
 * plan settings are bound to it: the seed describes the binding, and the child
 * input carries it, from one checkpoint. The child fetches nothing.
 *
 * REPLAY: the caller wraps this in a `DBOS.runStep`, so the composed seed is
 * checkpointed and a replay returns it verbatim — the DB, the disk, and the
 * knowledge service are not read again and cannot drift the seed under a
 * recovered run. Never call it unwrapped from the workflow body.
 */
export async function composeStepSeed(args: StepPackageArgs): Promise<StepSeed> {
    const { briefing, template } = await gatherStepPackage(args);
    return { prompt: composeStepBriefing(briefing), template };
}

export type StepPackageArgs = {
    readonly input: ExecuteAnalysisInput;
    readonly stepId: string;
    readonly runId: string;
    readonly deps: ExecuteAnalysisDeps;
    /** The pause of the run. Absent outside a run: a failure of the host fails the read. */
    readonly pause?: InPlacePause;
};

/** What `gatherStepPackage` gives: the data of the seed, and the template of a template step with the binding of its plan settings. */
export type StepPackage = {
    readonly briefing: StepBriefing;
    readonly template?: StepTemplate;
};

/** The part of the setup of the run that the agent of a step builds from. The launch snapshots each agent of the plan. */
function stepSetupOf(input: Pick<ExecuteAnalysisInput, "setup">, agentId: string): StepSetupSnapshot {
    const agent = input.setup.agents[agentId];
    if (agent === undefined) throw new Error(`executeAnalysis: the setup of the run holds no agent "${agentId}"`);
    return agentSnapshotOf(input.setup, agent);
}

/**
 * Do every read of one step's package and give the data its seed is rendered
 * from. All reads live here, so `composeStepBriefing` stays a pure renderer.
 *
 * Everything read is durable state: written by an already-settled child
 * (`summary.md`, `cortex_outputs`), by the profiler
 * (`cortex_index_root_profiles`), or by the memory module (the goals and the
 * constraints, through `deps.memory`). The memory is read per dispatch, not once
 * per run, so an edit during a run reaches each later step, and two steps of one
 * run can carry different copies.
 *
 * The contract of the template of a template step is read here too, from the
 * template source, and the plan settings are bound to it.
 *
 * A read failure throws (house rules): a swallowed error would be frozen into
 * the checkpointed seed and served to every replay of this step.
 */
export async function gatherStepPackage(args: StepPackageArgs): Promise<StepPackage> {
    const { input, stepId, runId, deps, pause } = args;

    const step = input.planStepById[stepId];
    if (!step) {
        throw new Error(`executeAnalysis: step "${stepId}" missing from planStepById — every step must carry its plan data`);
    }

    const analysisId = input.analysisId;
    const workspaceRoot = await deps.resolveWorkspaceRoot(analysisId);
    // The paths the agent actually sees: the tree is bind-mounted at
    // `/{analysisId}`, and the step's writable directory is its cwd. Derived
    // through the same helpers the sandbox mount and the mutate tools use, so
    // the seed cannot disagree with the container about where anything is.
    const workspace = {
        analysisId,
        workingDir: toSandboxPath(workspaceRoot, analysisId, stepWritePrefix({ workspaceRoot, runId, stepId })),
    };

    const logger = deps.logger ?? createNoopLogger();
    const view = await viewWhenHostAnswers(pause, () => resolveProjectViewOf(deps.resolveProjectView, input.runSession, undefined, logger));
    const profiles = unwrapOrThrow(
        await readSessionProfiles({ pool: deps.pool, viewOf: () => okAsync(view) }, input.runSession, { fullResults: MAX_PROJECTED_INDEX_ROOTS }),
    );
    // A failed memory read leaves the section out: the step runs without the copy of the memory, not without a seed.
    // Query goals (`includeInactive: true` for refined ancestors) separately from active constraints so newer constraints cannot crowd out active goals.
    const goalsRead = await deps.memory.recall({
        scope: { kind: "analysis", analysisId },
        query: "",
        types: ["goal"],
        includeInactive: true,
        limit: 50,
    });
    const constraintsRead = await deps.memory.recall({
        scope: { kind: "analysis", analysisId },
        query: "",
        types: ["constraint"],
        includeInactive: false,
        limit: 50,
    });
    const memoryReadError = goalsRead.isErr() ? goalsRead.error : constraintsRead.isErr() ? constraintsRead.error : undefined;
    if (memoryReadError !== undefined) {
        const log = (deps.logger ?? createNoopLogger()).named("executeAnalysis.seed");
        const errorText = memoryReadError.type === "memory_access_denied" ? memoryReadError.reason : describeDbError(memoryReadError);
        const extra = memoryReadError.type === "memory_access_denied" ? {} : log.errorFields(memoryReadError.cause);
        log.warn("the analysis-memory read failed, thus the seed has no memory section", {
            analysisId,
            stepId,
            error: errorText,
            ...extra,
        });
    }
    const seedEntries = [
        ...(goalsRead.isOk() && goalsRead.value.kind === "analysis" ? goalsRead.value.hits.map((hit) => hit.entry) : []),
        ...(constraintsRead.isOk() && constraintsRead.value.kind === "analysis" ? constraintsRead.value.hits.map((hit) => hit.entry) : []),
    ];
    const memory = memoryReadError === undefined ? stepMemoryFromEntries(seedEntries) : emptyStepMemory();

    const upstream = await collectUpstreamHandoffs(deps, pause, input, runId, step.depends_on);

    // Only a template step runs a template, thus only its seed carries the contract.
    const ref = stepTemplateOf(step);
    const readContract = async (): ReturnType<typeof resolveTemplateContract> => {
        const { templates } = deps.catalogs.for(ownerOf("executor", input.runSession), input.runSession);
        const custom = pinnedTemplatesOf(templates, input.setup.templates);
        return resolveTemplateContract(step, createTemplateRouter({ knowledge: deps.templateSource, custom }));
    };
    const contract = isTemplateStep(step) ? await readWhenHostAnswers(pause, readContract) : { briefing: {} };

    return {
        briefing: {
            step,
            workspace,
            projectMap: renderProjectMap(view),
            profiles,
            upstream,
            memory: { goal: memory.goal, constraints: memory.constraints },
            request: input.request,
            claims: claimViewsOfStep(step, input.claims ?? []),
            ...contract.briefing,
        },
        template: isTemplateStep(step) && ref !== undefined ? { ref, binding: contract.binding } : undefined,
    };
}

/**
 * The views of the claims that the grounding of a step cites, in the order of the grounding. A view
 * matches on the claim id and on the snapshot digest of the grounding, because a claim id names a claim
 * of one release only. A claim with no view is absent here, and the briefing renders its id alone.
 */
function claimViewsOfStep(step: AnalysisStep, views: readonly ClaimView[]): readonly ClaimView[] {
    return claimViewsOfGrounding(step.grounding, views);
}

/**
 * What `composeStepSeed` checkpoints: the seed, and the template of a template
 * step with the binding of its plan settings when the contract was retrieved
 * and its served version is the version the plan names. JSON-serialisable, as
 * a durable step result must be.
 */
export type StepSeed = {
    readonly prompt: string;
    readonly template?: StepTemplate;
};

/**
 * The summaries of completed steps. A step with none is an error in the log. A read that fails with a failure of the host
 * as its cause waits in place. Each other failure throws, thus the durable step runs again.
 */
async function summariesOfCompleted(
    deps: ExecuteAnalysisDeps,
    pause: InPlacePause | undefined,
    args: Omit<LoadStepSummariesInput, "readAccess">,
): Promise<LoadedStepSummaries> {
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis");
    const loaded = await readWhenHostAnswers(pause, async () => {
        const read = await loadStepSummaries({ ...args, readAccess: deps.readAccess });
        if (read.isErr()) {
            const hostFailure = hostFailureOf(read.error);
            if (hostFailure !== undefined) throw hostFailure;
            logger.warn("the read of the summaries failed", { runId: args.runId, op: describeFsError(read.error), ...logger.errorFields(read.error.cause) });
        }
        return unwrapOrThrow(read);
    });
    for (const stepId of loaded.missing) logger.error("a completed step has no summary", { runId: args.runId, stepId });
    return loaded;
}

const FINISHED_WORK_ATTEMPTS = 3;

/**
 * The retries of a durable step that reads finished work. The host can read it over a network, thus a failed fetch gets
 * about 3.5 minutes. Each other failure, for example a denied access, ends after {@link FINISHED_WORK_ATTEMPTS}.
 */
function finishedWorkRetries(): StepConfig {
    let others = 0;
    return {
        retriesAllowed: true,
        maxAttempts: 12,
        intervalSeconds: 1,
        backoffRate: 2,
        maxIntervalSeconds: 30,
        shouldRetry: (error: unknown) => isFailedFetch(error) || ++others < FINISHED_WORK_ATTEMPTS,
    };
}

function isFailedFetch(error: unknown): boolean {
    return error instanceof ResultError && parseUnknownRecord(error.value)?.["type"] === "fetch_failed";
}

/**
 * Gather what each completed dependency produced, in the declared `depends_on` order of the plan, thus the seed is
 * stable. A dependency with no summary still gives its work directory and its files: a step can complete without a
 * summary, thus a wait for one would never end.
 */
async function collectUpstreamHandoffs(
    deps: ExecuteAnalysisDeps,
    pause: InPlacePause | undefined,
    input: ExecuteAnalysisInput,
    runId: string,
    dependsOn: readonly string[],
): Promise<UpstreamHandoff[]> {
    if (dependsOn.length === 0) return [];
    const { analysisId, agentByStepId, reusedStepRunById } = input;
    const { summaries } = await summariesOfCompleted(deps, pause, { session: input.runSession, runId, stepIds: dependsOn, agentByStepId, reusedStepRunById });
    const summaryOf = new Map(summaries.map((summary) => [summary.stepId, summary]));
    const stepsRan = dependsOn.map((stepId) => ({ runId: stepRunId(reusedStepRunById, stepId, runId), stepId }));
    const notStoredOf = new Map(unwrapOrThrow(await queryFilesNotStored(deps.pool, analysisId, stepsRan)).map(({ stepId, files }) => [stepId, files]));

    const handoffs: UpstreamHandoff[] = [];
    for (const stepId of dependsOn) {
        const summary = summaryOf.get(stepId);
        const stepRun = stepRunId(reusedStepRunById, stepId, runId);
        const stepDir = runStepDir(stepRun, stepId);
        // A dependency that ran before the work directory existed wrote its files and its summary in the step directory.
        const [, legacy] = stepSummaryPaths(stepRun, stepId);
        const workDir = summary?.path === legacy ? stepDir : `${stepDir}/${STEP_WORK_DIR}`;
        const artifacts = unwrapOrThrow(await queryStepArtifactPaths(deps.pool, analysisId, stepRun, stepId, MAX_UPSTREAM_ARTIFACTS));
        handoffs.push({
            stepId,
            agentId: agentByStepId[stepId] ?? "analyst",
            summary: summary === undefined ? null : { markdown: summary.markdown, path: `/${analysisId}/${summary.path}` },
            workDir: `/${analysisId}/${workDir}`,
            artifacts: artifacts.map((a) => `/${analysisId}/${a.path}`),
            notStored: notStoredOf.get(stepId) ?? [],
        });
    }
    return handoffs;
}

/**
 * Project a classified synthesis outcome onto the run-phase `synthesis` ledger
 * row's terminal update (see the run-synthesis-outcome spec). The blocker keeps
 * its reason in `blockedReason` — an honest agent-declared blocker, not an
 * error — and a failure carries the same reason string
 * `persist-synthesis-outcome` writes to `cortex_runs.synthesis_reason`, so the
 * two ledgers cannot disagree about why synthesis died. Exported for the
 * projection tests (the `buildChildInput` pattern).
 */
export function synthesisRowUpdate(outcome: { status: SynthesisStatus; reason: string | null }, durationMs: number): UpdateStepExecutionInput {
    switch (outcome.status) {
        case "produced":
            return { status: "completed", durationMs };
        case "skipped_no_summaries":
            return { status: "skipped", durationMs };
        case "skipped_blocker":
            return { status: "blocked", durationMs, blockedReason: outcome.reason };
        case "failed":
            return { status: "failed", durationMs, error: outcome.reason };
        default: {
            const _exhaustive: never = outcome.status;
            throw new Error(`unhandled synthesis status: ${String(_exhaustive)}`);
        }
    }
}

// ── The run agent ───────────────────────────────────────────────────

/** The longest single wait for the outcome of the run agent. The body waits again after it, thus the wait has no deadline. */
const OUTCOME_WAIT_SECONDS = 24 * 3600;

/**
 * Wait for the outcome of the run agent with no deadline. Each wait is one recorded `recv`, and the body waits again
 * after a wait that ended with no message, thus a replay takes the same waits.
 */
async function waitForRunAgent(runId: string): Promise<RunAgentOutcome> {
    for (;;) {
        const message = await DBOS.recv<unknown>(RUN_AGENT_OUTCOME_TOPIC, OUTCOME_WAIT_SECONDS);
        if (message === null) continue;
        const parsed = RunAgentOutcomeSchema.safeParse(message);
        if (parsed.success) return parsed.data;
        return { status: "failed", reason: `The run ${runId} got an outcome that does not parse.`, findings: [], text: "" };
    }
}

/** Put one event of a step into the inbox of the run agent, in a step keyed by the run and the step, and wake it when the event wakes. */
async function putRunAgentItem(
    deps: ExecuteAnalysisDeps,
    runThreadId: string,
    event: {
        readonly runId: string;
        readonly stepId: string;
        readonly kind: "step.started" | "step.submitted" | "step.reported" | "step.failed";
        readonly payload: ItemPayload;
    },
): Promise<void> {
    const items = deps.runItems;
    if (items === undefined) return;
    const made = items.kinds.itemOf(event.kind, { threadId: runThreadId, source: `run:${event.runId}`, payload: event.payload });
    const watched: StepWatchEvent = event.kind === "step.started" ? "started" : "ended";
    // The start of a step and a summary wake the run agent only when it watches that event of the step.
    const wakes = event.kind === "step.started" || event.kind === "step.submitted";
    const wake = await DBOS.runStep(
        async () => {
            const watches =
                wakes && unwrapOrThrow(await watchesStep(deps.pool, { runId: event.runId, stepId: event.stepId, threadId: runThreadId, event: watched }));
            const item = wakes ? { ...made, wake: watches } : made;
            unwrapOrThrow(await putItem(deps.pool, item));
            return item.wake;
        },
        { name: `run-agent.${event.kind}:${event.stepId}` },
    );
    if (wake) await wakeRunAgent(deps, runThreadId);
}

/** Wake the run agent thread outside the workflow, thus its turn is no child of the run. A failed wake is the work of the sweep. */
async function wakeRunAgent(deps: ExecuteAnalysisDeps, runThreadId: string): Promise<void> {
    const items = deps.runItems;
    if (items === undefined) return;
    await runOutside(() => items.wake(runThreadId)).catch((error: unknown) => {
        const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis");
        logger.warn("the wake of the run agent failed", { runThreadId, ...logger.errorFields(error) });
    });
}

/**
 * Put the end of the steps into the inbox of the run agent: the completed steps and the steps with no result, whether
 * a step submitted a summary, and the method sources of the completed steps. Gives whether a summary exists, and whether
 * the run agent failed before the end of the steps: only a failure sets its outcome before the item of the end exists.
 */
async function putStepsEnded(
    deps: ExecuteAnalysisDeps,
    args: {
        readonly input: ExecuteAnalysisInput;
        readonly runId: string;
        readonly runThreadId: string;
        readonly completed: readonly string[];
        readonly synthesisEnabled: boolean;
        readonly pause: InPlacePause;
    },
): Promise<{ readonly summaries: boolean; readonly runAgentFailed: boolean }> {
    const { input, runId } = args;
    const { summaries, missing } = await summariesOfCompleted(deps, args.pause, {
        session: input.runSession,
        runId,
        stepIds: args.completed,
        agentByStepId: input.agentByStepId,
        reusedStepRunById: input.reusedStepRunById,
    });
    const methods = unwrapOrThrow(
        await readRunMethods({
            pool: deps.pool,
            analysisId: input.analysisId,
            runId,
            planId: input.planId,
            stepIds: summaries.map((summary) => summary.stepId),
        }),
    );
    const completed = new Set(args.completed);
    const items = deps.runItems;
    // A recovery of this step after its item committed reads the classification that the item holds: a turn that took
    // the item can fail its synthesis since, and that mark is no early failure.
    const recorded = items === undefined ? undefined : await recordedRunAgentFailed(deps.pool, args.runThreadId, runId);
    // Read before the item exists, for the same reason.
    const runAgentFailed = recorded ?? (await runOutcomeOf(deps.pool, args.runThreadId)) !== null;
    if (items !== undefined) {
        const undelivered = unwrapOrThrow(
            await dropUnstartedStepMessages(
                deps.pool,
                args.runThreadId,
                input.steps.map((step) => step.id),
            ),
        );
        // A step that this run ran gave its list with its own item.
        const reusedSteps = Object.entries(input.reusedStepRunById ?? {}).map(([stepId, sourceRunId]) => ({ runId: sourceRunId, stepId }));
        const notStored = unwrapOrThrow(await queryFilesNotStored(deps.pool, input.analysisId, reusedSteps)).flatMap((step) => step.files);
        const item = items.kinds.itemOf("run.steps.ended", {
            threadId: args.runThreadId,
            source: `run:${runId}`,
            payload: {
                runId,
                completed: [...args.completed],
                failed: input.steps.map((step) => step.id).filter((id) => !completed.has(id)),
                synthesis: args.synthesisEnabled,
                adhoc: input.runMode === "adhoc",
                summaries: summaries.length > 0,
                noSummary: [...missing],
                reused: summaries.filter((summary) => summary.runId !== runId).map((summary) => `${summary.stepId} at ${summary.path}`),
                reusedNotStored: notStored.slice(0, MAX_FILES_NOT_STORED),
                reusedNotStoredCount: notStored.length,
                methods: methodSourcesBlock(methods),
                undelivered,
                runAgentFailed,
            },
        });
        unwrapOrThrow(await putItem(deps.pool, item));
    }
    return { summaries: summaries.length > 0, runAgentFailed };
}

/** The classification of the run agent that the end-of-steps item of the run holds, or `undefined` when no item holds one. */
async function recordedRunAgentFailed(pool: ExecuteAnalysisDeps["pool"], runThreadId: string, runId: string): Promise<boolean | undefined> {
    const { rows } = await pool.query<{ run_agent_failed: boolean | null }>(
        "SELECT (payload->>'runAgentFailed')::boolean AS run_agent_failed FROM cortex_inbox_items WHERE thread_id = $1 AND item_id = $2",
        [runThreadId, `run.steps.ended:${runId}`],
    );
    return rows[0]?.run_agent_failed ?? undefined;
}

type RunReport = {
    readonly runId: string;
    readonly handle: string;
    readonly runThreadId: string;
    readonly outcome: Pick<RunAgentOutcome, "status" | "text" | "synthesisPath">;
    readonly status: ExecuteAnalysisFinalStatus;
};

/** The `agent.report` that the thread of the launch gets at the end of a run. */
export function runReportPayload(report: RunReport): RunAgentReportPayload {
    const { outcome } = report;
    const text =
        outcome.status === "produced"
            ? `The run ${report.runId} is ${report.status}. ${outcome.text}`
            : `The run ${report.runId} is ${report.status}, with no synthesis. ${outcome.text}`;
    return {
        from: report.handle,
        instance: report.runThreadId,
        generation: 1,
        runId: report.runId,
        // The text of a failed run agent holds the text of its error, and Postgres refuses NUL in the jsonb payload.
        text: stripNulCharacters(text),
        synthesisPath: outcome.synthesisPath ?? null,
    };
}

/** Put the report of the run agent into the inbox of each subscribed thread, in a step, and wake the threads whose item wakes. */
async function putRunReport(deps: ExecuteAnalysisDeps, itemsOn: boolean, report: RunReport): Promise<void> {
    const items = deps.runItems;
    if (!itemsOn || items === undefined) return;
    const payload = runReportPayload(report);
    const woken = await DBOS.runStep(
        async () =>
            unwrapOrThrow(
                await putToSubscribers(deps.pool, items.kinds, {
                    runId: report.runId,
                    kind: "agent.report",
                    source: `instance:${report.runThreadId}`,
                    payload,
                }),
            ),
        { name: "run-agent.report" },
    );
    for (const threadId of woken) await runOutside(() => items.wake(threadId)).catch(() => undefined);
}

// ── Workflow registration ────────────────────────────────────────────

/**
 * Register the executeAnalysis parent workflow with DBOS. Caller is
 * responsible for setting `workflowID = runId` via
 * `DBOS.startWorkflow(_, { workflowID })` — the body assumes that contract
 * and uses `DBOS.workflowID` as the source of truth.
 */
export function registerExecuteAnalysis(deps: ExecuteAnalysisDeps): (input: ExecuteAnalysisInput) => Promise<ExecuteAnalysisResult> {
    return DBOS.registerWorkflow(
        async (input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> => {
            return runExecuteAnalysisBody(input, deps);
        },
        { name: "executeAnalysis" },
    );
}

/**
 * Body extracted so tests can drive it without registering a workflow
 * (the DBOS calls inside still rely on a workflow context being present).
 */
export async function runExecuteAnalysisBody(input: ExecuteAnalysisInput, deps: ExecuteAnalysisDeps): Promise<ExecuteAnalysisResult> {
    const { runId } = input.runSession.runFrame;
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis").with({ analysisId: input.analysisId, runId });
    const progress: RunProgress = { startedAtMs: undefined, stepStates: new Map() };
    let end: RunEnd;
    try {
        end = await runPlan(input, deps, progress);
    } catch (error) {
        if (isWorkflowCancellation(error)) throw error;
        logger.error("the body of the run failed", logger.errorFields(error));
        end = await endOfFailedBody(deps, logger, input, progress, error);
    }
    const { stepStates, failure, ...outcome } = end;

    // collectAndComplete — terminal block. Runs on EVERY path that a cancel does not stop, thus the row, the charge, and
    // the run authorization never outlive the workflow.
    const result = await collectAndComplete({ ...outcome, stepStates, input, runId, workflowId: runId, deps, itemsOn: deps.runItems !== undefined });

    // Terminal snapshot, fired here rather than inside `collectAndComplete` because this is the
    // first point where BOTH the derived final status and the scheduler's final step map are in
    // hand.
    observeRunGuarded(deps, buildRunObservation({ input, runId, status: result.status, stepStates }));

    // Throw after the terminal block so the workflow record goes to ERROR.
    // oxlint-disable-next-line typescript/only-throw-error -- the error of the body as `runPlan` threw it, and a wrapper would hide its class from DBOS.
    if (failure !== undefined) throw failure;

    return result;
}

/** What a run did so far. A body that fails gives it to the end of the run. */
type RunProgress = { startedAtMs: number | undefined; readonly stepStates: StepRuntimeMap };

/** How the body of a run ended. `failure` is the error that the body throws after the terminal block. */
type RunEnd = Omit<CollectAndCompleteArgs, "input" | "runId" | "workflowId" | "deps" | "itemsOn"> & {
    readonly failure?: unknown;
};

/** The error of a step that ended with no last write of its own. */
const STEP_END_LOST = "The step stopped before it recorded its end.";

/** The error that a reader of the run gets when its body fails. The log holds the cause, which can name an internal path. */
export const RUN_BODY_FAILED = "The run stopped because of an internal error.";

const stepsIn = (stepStates: StepRuntimeMap, ...statuses: readonly StepExecutionStatus[]): Set<string> =>
    new Set([...stepStates].filter(([, state]) => statuses.includes(state.status)).map(([stepId]) => stepId));

/** The steps whose open row becomes `failed` at the end of the run. Nobody cancels the synthesis alone, thus an open row of it lost its last write. */
const failedStepsOf = (stepStates: StepRuntimeMap): string[] => [...stepsIn(stepStates, "failed", "blocked"), SYNTHESIS_STEP_ID];

/** The end of a run whose body threw. It stops the steps that run, because no body waits for them now. */
async function endOfFailedBody(
    deps: ExecuteAnalysisDeps,
    logger: Logger,
    input: ExecuteAnalysisInput,
    progress: RunProgress,
    failure: unknown,
): Promise<RunEnd> {
    const { stepStates } = progress;
    const { runId } = input.runSession.runFrame;
    // The scheduler fills the map at its start. Before that, the run has no step and no turn of its run agent.
    if (stepStates.size > 0) {
        const cut = stepsIn(stepStates, "running");
        await DBOS.runStep(() => cancelStepsOf(runId).catch((error: unknown) => logger.error("the steps of the run did not stop", logger.errorFields(error))), {
            name: "cancel-steps",
        });
        await ledgerStep(logger, "end-run-agent", () =>
            runAgentOfRun(deps.pool, runId).andThen((agent) => {
                if (agent === null) return okAsync(undefined);
                const { activeTurnId, threadId } = agent;
                return (
                    activeTurnId === undefined
                        ? okAsync(undefined)
                        : tryMutation("executeAnalysis.cancelRunAgentTurn", () => runOutside(() => DBOS.cancelWorkflow(activeTurnId, { cancelChildren: true })))
                ).andThen(() => endRunAgent(deps.pool, threadId, "failed"));
            }),
        );
        await ledgerStep(logger, "clear-pauses", () => clearPausesOfWork(deps.pool, runId));
        await ledgerStep(logger, "abort-asks", () => abortPendingAsksOfRun(deps.pool, runId, new Date().toISOString()));
        await ledgerStep(logger, "settle-running-steps", () =>
            // Counted inside the step that writes the rows, so a replayed body counts nothing again.
            endOpenStepsOfRun(deps.pool, { runId, analysisId: input.analysisId }, { reason: RUN_BODY_FAILED, failed: failedStepsOf(stepStates) }).map(
                countEndedSteps,
            ),
        );
        for (const stepId of cut) stepStates.set(stepId, { status: "canceled", error: RUN_BODY_FAILED });
    }
    const completed = stepsIn(stepStates, "completed");
    return {
        startedAtMs: progress.startedAtMs ?? (await DBOS.now()),
        completed,
        // Nobody canceled this run: its own failure cut the steps, thus a cut step counts as failed for the status of the run.
        failed: stepsIn(stepStates, "failed", "blocked", "canceled"),
        canceled: new Set(),
        failureReason: RUN_BODY_FAILED,
        // A run with a completed step keeps the status of its steps, thus a retry of a partial run keeps that work.
        forceFailed: completed.size === 0,
        synthesisFailed: completed.size > 0 && completed.size === stepStates.size,
        findings: [],
        synthesisOutcome: null,
        stepStates,
        failure,
    };
}

/** Wait until no work of the paused run is left. A failed end costs the work of that run, never this run. */
async function waitForEndOf(endsRunId: string, logger: Logger): Promise<void> {
    try {
        await DBOS.retrieveWorkflow(runEndIdOf(endsRunId)).getResult();
    } catch (err) {
        if (isWorkflowCancellation(err)) throw err;
        logger.error("the work of the paused run that this run replaced did not end", { endsRunId, ...logger.errorFields(err) });
    }
}

/**
 * Keep the start of the run for the provenance log. It waits until the database keeps it. An error says that the harness stops:
 * the body must throw it, thus the workflow stays open for the next process.
 */
async function keepRunStart(input: ExecuteAnalysisInput, deps: ExecuteAnalysisDeps, logger: Logger, atMs: number): Promise<void> {
    if (deps.provRecorder === undefined) return;
    const { analysisId, planSummary, runSession, launchedBy } = input;
    const { runId } = runSession.runFrame;
    const indexRootIds = await sourceFoldersOf(() => resolveProjectViewOf(deps.resolveProjectView, runSession, undefined, logger), logger);
    unwrapOrThrow(await deps.provRecorder.record([{ type: "run_started", analysisId, runId, userId: launchedBy ?? null, planSummary, indexRootIds, atMs }]));
}

/** Run the plan to its end. An error that leaves it is a failure of the body, and no failure of a step. */
async function runPlan(input: ExecuteAnalysisInput, deps: ExecuteAnalysisDeps, progress: RunProgress): Promise<RunEnd> {
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis").with({ analysisId: input.analysisId });
    validatePlanDag(input.steps);
    const levels = computeTopologicalLevels(input.steps);
    // A body outside a workflow has no replay, thus it takes the new path.
    if (DBOS.isInWorkflow() && !(await DBOS.patch(RUN_AGENT_PATCH))) {
        throw new Error("The run started before the run agent, and this version of the harness cannot finish it. Start the plan again.");
    }

    // (1) validateAndInit — create the run dir + open the charge. Inputs are
    // NOT materialized here: the embedder must have populated the workspace tree's
    // `data/` before triggering (the workflow neither downloads nor stages). The
    // launch committed the `cortex_runs` row together with this workflow, and
    // the run authorization rides in `input.runSession`.
    const runId = input.runSession.runFrame.runId;
    const workflowId = runId;
    const pauseAs = (waiter: PauseWaiter): WorkPause =>
        workPause({
            pool: deps.pool,
            workId: runId,
            workKind: "run",
            waiter,
            analysisId: input.analysisId,
            userId: input.runSession.identity.user,
            emit: emitStreamPart,
            retryDelaysMs: deps.pauseRetryDelaysMs,
            waitTimes: deps.waitTimes,
            run: { session: input.runSession, authorizer: deps.runAuthorizer },
            logger,
        });
    // In the body and not in a step, as each emit of the run: a recovery emits again, and the consumer drops the copy.
    emitApproval(deps.provenance, logger, input);
    if (input.endsRunId !== undefined) await waitForEndOf(input.endsRunId, logger);
    const init = await validateAndInit(input, runId, deps, pauseAs({ kind: "run" }));
    if (init.kind === "charge-refused") {
        return {
            startedAtMs: await DBOS.now(),
            completed: new Set(),
            failed: new Set(),
            canceled: new Set(),
            failureReason: init.refusal.reason,
            forceFailed: true,
            findings: [],
            synthesisOutcome: null,
            stepStates: progress.stepStates,
        };
    }

    // Seed the full DAG as `pending` rows so ledger readers see every step from
    // run start (honest done/total), not just the ones that began executing.
    // The seed's DO NOTHING conflict action makes this replay-safe; the agent
    // fallback mirrors `buildChildInput` so seed and mark-running agree on the
    // row a step's child later upserts.
    //
    // The run-phase `synthesis` row is seeded alongside the DAG — gated on
    // enablement ONLY, because the other half of the run gate for actually
    // executing synthesis (`final.completed.size > 0`) is unknowable until the
    // scheduler returns. A seeded row whose gate later fails simply stays
    // `pending` and the terminal sweep finalizes it to `skipped` — honest
    // ("never ran, never will"), like any never-dispatched DAG step. Its wave
    // sits after every DAG level so ledger-ordered readers render it last.
    const synthesisEnabled = input.synthesisEnabled ?? true;
    const synthesisWave = synthesisWaveOf(levels);
    await DBOS.runStep(
        async () => {
            const dagRows = input.steps.map((step) => ({
                runId,
                stepId: step.id,
                analysisId: input.analysisId,
                wave: levels.get(step.id) ?? 0,
                agentId: input.agentByStepId[step.id] ?? DEFAULT_EXECUTOR_ID,
                reusedFromRunId:
                    input.reusedStepRunById !== undefined && Object.hasOwn(input.reusedStepRunById, step.id) ? input.reusedStepRunById[step.id] : undefined,
            }));
            const synthesisRow = {
                runId,
                stepId: SYNTHESIS_STEP_ID,
                analysisId: input.analysisId,
                wave: synthesisWave,
                agentId: RUN_AGENT_ID,
            };
            unwrapOrThrow(await seedStepExecutions(deps.pool, synthesisEnabled ? [...dagRows, synthesisRow] : dagRows));
        },
        { name: "seed-step-executions" },
    );

    // One checkpointed clock read stamps the run's start; the terminal read in
    // `collectAndComplete` subtracts it for the true run span. Checkpointed →
    // replay-stable (see `RunProvenanceEvent`).
    const startedAtMs = await DBOS.now();
    progress.startedAtMs = startedAtMs;

    await emitStreamPart({
        type: "data-run-started",
        runId,
        planSummary: input.planSummary,
        stepCount: input.steps.length,
    });
    emitProvenanceGuarded(
        deps,
        {
            type: "run_started",
            analysisId: input.analysisId,
            runId,
            planSummary: input.planSummary,
            stepCount: input.steps.length,
            atMs: startedAtMs,
        },
        input.runSession,
    );
    await keepRunStart(input, deps, logger, startedAtMs);
    // Opening snapshot: every step pending. The scheduler's own map does not exist yet, and an
    // empty one yields exactly that — so a host has the run's full shape before the first dispatch
    // rather than learning the step list from whichever transition happens to land first.
    observeRunGuarded(deps, buildRunObservation({ input, runId, status: "running", stepStates: reusedStepStates(input) }));

    const detailed = await DBOS.patch(DAG_DETAIL_PATCH);
    const watchesSteps = await DBOS.patch(STEP_WATCH_PATCH);
    const runThreadId = await DBOS.runStep(
        async () => {
            const agent = unwrapOrThrow(await runAgentOfRun(deps.pool, runId));
            if (agent === null) throw new Error(`The run ${runId} has no run agent.`);
            return agent.threadId;
        },
        { name: "run-agent.thread" },
    );
    const latitude = input.runnerBrief?.latitude ?? "fixed";

    // (2-4) Scheduler loop + failure isolation + pause cascade.
    const final = await runSchedulerLoop({
        input,
        runId,
        workflowId,
        levels,
        deps,
        detailed,
        watchesSteps,
        synthesisEnabled,
        runAgent: { threadId: runThreadId, latitude },
        stepRuntime: progress.stepStates,
        pause: pauseAs({ kind: "run" }),
    });
    const emitSynthesisSnapshot = (synthesis: SynthesisDagState): Promise<void> =>
        emitStreamPart(buildDagStatePart({ input, runId, levels, stepStates: final.stepStates, synthesis }));

    // (5) The run agent. The end of the steps wakes it, and the body waits for its outcome with no deadline. The run
    // agent writes the synthesis, or it reports, or it failed. Only a run agent that failed before the end of the steps fails the run.
    // A run that recorded this step before `runAgentFailed` existed replays a result without it.
    const ended: { readonly summaries: boolean; readonly runAgentFailed?: boolean } = await DBOS.runStep(
        () => putStepsEnded(deps, { input, runId, runThreadId, completed: [...final.completed], synthesisEnabled, pause: pauseAs({ kind: "run" }) }),
        { name: "run-agent.steps-ended", ...finishedWorkRetries() },
    );
    // The clock reads time the synthesis row, thus a run with no summary to synthesize makes none.
    const synthesizes = synthesisEnabled && ended.summaries;
    const synthStartedAtMs = synthesizes ? await DBOS.now() : 0;
    const synthStartedAt = new Date(synthStartedAtMs).toISOString();
    await wakeRunAgent(deps, runThreadId);
    if (synthesizes) {
        // The same upsert the DAG children use: it stamps started_at on the seeded row. A progress row must never fail a run.
        await ledgerStep(logger.with({ runId }), "mark-synthesis-running", () =>
            insertStepExecution(deps.pool, {
                runId,
                stepId: SYNTHESIS_STEP_ID,
                analysisId: input.analysisId,
                wave: synthesisWave,
                agentId: RUN_AGENT_ID,
                childWorkflowId: null,
            }),
        );
        if (detailed) await emitSynthesisSnapshot({ status: "running", startedAt: synthStartedAt });
    }
    const outcome = await waitForRunAgent(runId);
    const synthEndedAtMs = synthesizes ? await DBOS.now() : 0;

    let synthesisError: string | null = null;
    let synthesisFindings: readonly RunFinding[] = [];
    // Null when the run has no synthesis (an ad hoc run): the ledger columns stay NULL, and no row was seeded.
    let synthesisOutcome: SynthesisOutcome | null = null;
    if (outcome.status === "failed") {
        synthesisError = stripNulCharacters(outcome.reason ?? "The run agent failed.");
        if (synthesisEnabled) synthesisOutcome = { status: "failed", reason: synthesisError, aboutLine: null };
    } else if (synthesisEnabled) {
        if (outcome.status === "produced") {
            synthesisOutcome = { status: "produced", reason: null, aboutLine: shortLineOf(outcome.aboutLine) ?? null };
            synthesisFindings = outcome.findings;
            let part: RunSynthesisPart | null = null;
            try {
                part = await DBOS.runStep(
                    async () => unwrapOrThrow(await readRunSynthesis({ readAccess: deps.readAccess, session: input.runSession, runId })),
                    { name: "run-agent.read-synthesis", ...finishedWorkRetries() },
                );
            } catch (cause) {
                if (isWorkflowCancellation(cause)) throw cause;
                // The synthesis exists, and the ledger says so. Only its copy in the stream and in the memory is lost.
                logger.warn("the read of the synthesis of the run failed after its retries", { runId, ...logger.errorFields(cause) });
            }
            if (part !== null) await emitStreamPart(part);
            if (!DBOS.isInWorkflow() || (await DBOS.patch("memory-run-fold"))) {
                const synthesis = RunSynthesisSchema.safeParse(part);
                try {
                    await DBOS.runStep(
                        async () => {
                            if (!synthesis.success) {
                                logger.warn("the synthesis of the run did not read, thus the memory has none of it", { runId });
                                return;
                            }
                            const folded = await deps.memory.write({
                                scope: { kind: "analysis", analysisId: input.analysisId },
                                draft: { kind: "run-ended", runId, synthesis: synthesis.data },
                                author: { kind: "agent", id: RUN_AGENT_ID, runId },
                                callKey: `run-fold:${runId}`,
                                session: input.runSession,
                            });
                            if (folded.isErr()) {
                                // Throw inside the step so DBOS retries transient DB failures instead of checkpointing success.
                                if (folded.error.type === "memory_access_denied") {
                                    logger.warn("run synthesis memory fold denied", { runId, reason: folded.error.reason });
                                    return;
                                }
                                throw new Error(describeDbError(folded.error));
                            }
                            if (!folded.value.accepted) {
                                logger.warn("run synthesis memory fold rejected", { runId, code: folded.value.code, reason: folded.value.reason });
                            }
                        },
                        { name: "memory.fold-run-synthesis", retriesAllowed: true, maxAttempts: 3, intervalSeconds: 1, backoffRate: 2 },
                    );
                } catch (cause) {
                    // After step retries exhaust, log and preserve the completed run outcome.
                    logger.warn("run synthesis memory fold failed after retries", { runId, ...logger.errorFields(cause) });
                }
            }
        } else {
            const status = ended.summaries ? "skipped_blocker" : "skipped_no_summaries";
            synthesisOutcome = { status, reason: outcome.reason ?? null, aboutLine: null };
            logger.named("run-agent").warn("the run ended with no synthesis", { runId, reason: ended.summaries ? (outcome.reason ?? null) : "no-summaries" });
        }
    }
    if (synthesisOutcome !== null) {
        const rowOutcome = synthesisOutcome;
        // The terminal stamp of the `synthesis` row comes before the run row, thus no reader sees a terminal run beside a running row.
        const rowUpdate = synthesisRowUpdate(rowOutcome, synthEndedAtMs - synthStartedAtMs);
        await ledgerStep(logger.with({ runId }), "persist-synthesis-step", async () => {
            const written = await updateStepExecution(deps.pool, runId, SYNTHESIS_STEP_ID, rowUpdate);
            // Recorded inside the step that writes the row, so a replayed body records nothing again.
            const stepOutcome = stepOutcomeOf(rowUpdate.status);
            if (written.unwrapOr(false) && stepOutcome !== undefined)
                recordStepCompleted({ agentId: RUN_AGENT_ID, status: stepOutcome, durationMs: synthEndedAtMs - synthStartedAtMs });
            return written;
        });
        // A run with no summary has no synthesis to time: its entry ends as skipped with no start.
        if (detailed)
            await emitSynthesisSnapshot(
                synthesizes
                    ? synthesisDagState(rowOutcome, synthStartedAt, synthEndedAtMs - synthStartedAtMs)
                    : { status: rowOutcome.status === "failed" ? "failed" : "skipped" },
            );
    } else if (detailed && synthesisEnabled) {
        await emitSynthesisSnapshot({ status: "skipped" });
    }

    // A run agent that failed before the end of the steps canceled them, thus the run fails. A failure after the end
    // is a failure of the synthesis only, and the run keeps the status of its steps. A run that recorded the end of its
    // steps before `runAgentFailed` existed replays that result without it, and it keeps the earlier rule: it fails.
    const runAgentFailure = synthesisError !== null && (ended.runAgentFailed ?? true) ? synthesisError : null;
    if (runAgentFailure !== null) logger.error("the run agent failed, thus the run fails", { runId, reason: runAgentFailure });
    else if (synthesisError !== null) logger.error("the synthesis failed, and the run keeps the status of its steps", { runId, reason: synthesisError });

    // A failed run agent forces a failed terminal status, so the charge and the run authorization close correctly.
    return {
        startedAtMs,
        completed: final.completed,
        failed: final.failed,
        canceled: final.canceled,
        usage: final.usage,
        failureReason: runAgentFailure === null ? final.failureReason : `run-agent-failed: ${runAgentFailure}`,
        forceFailed: runAgentFailure !== null,
        synthesisFailed: runAgentFailure === null && synthesisError !== null,
        findings: synthesisFindings,
        synthesisOutcome,
        report: { handle: runAgentHandleOf(runId), runThreadId, outcome },
        stepStates: final.stepStates,
        failure: runAgentFailure === null ? undefined : new Error(`The run agent failed: ${runAgentFailure}`),
    };
}

/** The run state of each step that a retry reused: completed. Each other step is pending. */
function reusedStepStates(input: Pick<ExecuteAnalysisInput, "reusedStepRunById">): StepRuntimeMap {
    return new Map(Object.keys(input.reusedStepRunById ?? {}).map((stepId) => [stepId, { status: "completed" as const }]));
}

// ── (1) validateAndInit ───────────────────────────────────────────────

type ValidateAndInitFresh = {
    readonly kind: "fresh";
};

type ValidateAndInitChargeRefused = {
    readonly kind: "charge-refused";
    readonly refusal: GateRefusal;
};

type ValidateAndInitResult = ValidateAndInitFresh | ValidateAndInitChargeRefused;

async function validateAndInit(input: ExecuteAnalysisInput, runId: string, deps: ExecuteAnalysisDeps, pause: WorkPause): Promise<ValidateAndInitResult> {
    await DBOS.runStep(
        async () => {
            // A resolver rejection here (unknown analysis, unresolvable root) fails the
            // step durably — exactly the contract the workspace-root-resolution spec
            // requires of failures inside DBOS bodies.
            await mkdir(join(await deps.resolveWorkspaceRoot(input.analysisId), runDir(runId)), {
                recursive: true,
            });
        },
        { name: "init-run-filesystem" },
    );

    const openCharge = (): Promise<Result<void, GateRefusal>> =>
        DBOS.runStep(
            async () =>
                await passGate(
                    "RunCharge.open",
                    deps.runCharge.open({
                        analysisId: input.analysisId,
                        runId,
                        session: input.runSession,
                    }),
                ),
            { name: "open-running-charge" },
        );
    let opened = await openCharge();
    // A refusal with the suspend flag waits in a pause, and the charge opens again after the resume.
    while (opened.isErr() && opened.error.kind === "suspended") {
        await pauseAtGate(pause, opened.error.reason);
        opened = await openCharge();
    }
    if (opened.isErr()) return { kind: "charge-refused", refusal: opened.error };

    return { kind: "fresh" };
}

// ── (2-4) Scheduler loop ──────────────────────────────────────────────

type SchedulerLoopArgs = {
    readonly input: ExecuteAnalysisInput;
    /** The thread of the run agent, the parent of each step instance, and the latitude of the run. */
    readonly runAgent: { readonly threadId: string; readonly latitude: "fixed" | "adapt" };
    readonly runId: string;
    readonly workflowId: string;
    readonly levels: ReadonlyMap<string, number>;
    readonly deps: ExecuteAnalysisDeps;
    /** True when the run took {@link DAG_DETAIL_PATCH}: the snapshots carry the step starts and the synthesis entry. */
    readonly detailed: boolean;
    /** True when the run took {@link STEP_WATCH_PATCH}. */
    readonly watchesSteps: boolean;
    readonly synthesisEnabled: boolean;
    /** The state of each step, which the loop fills. The end of a failed body reads it. */
    readonly stepRuntime: StepRuntimeMap;
    readonly pause: InPlacePause;
};

type SchedulerLoopOutcome = {
    readonly completed: Set<string>;
    readonly failed: Set<string>;
    readonly canceled: Set<string>;
    readonly failureReason: string | null;
    /**
     * The scheduler's final per-step state, handed back so the terminal run observation is built
     * from the same map every mid-run snapshot used. Reconstructing it from the completed/failed/
     * canceled sets would be a second definition of step state — the one thing the single builder
     * exists to prevent, and the one most likely to disagree about `skipped`.
     */
    readonly stepStates: StepRuntimeMap;
    /**
     * The run's aggregate token usage — the sum of every settled child's own
     * rollup. Absent when no step reported one.
     */
    readonly usage?: TokenUsageRollup;
};

async function runSchedulerLoop(args: SchedulerLoopArgs): Promise<SchedulerLoopOutcome> {
    const { input, runId, workflowId, levels, deps, detailed, watchesSteps, synthesisEnabled, runAgent, stepRuntime } = args;

    // A step that a retry reused completed in an earlier run, thus the scheduler starts past it.
    const completed = new Set<string>(Object.keys(input.reusedStepRunById ?? {}));
    const failed = new Set<string>();
    const canceled = new Set<string>();
    const inFlight = new Map<string, { stepId: string; handle: WorkflowHandle<SandboxStepResult> }>();

    // Run-level usage aggregate, folded from the children's own durable results.
    // `getResult` IS the replay-safe source: a recovered parent reads back the
    // identical value from each child's workflow record, so the sum reproduces
    // exactly without a second channel. A child that settled by throwing carries
    // no result and therefore contributes nothing — same rule as its duration.
    const runUsage: AgentRunUsage = {};

    for (const step of input.steps) {
        stepRuntime.set(step.id, { status: completed.has(step.id) ? "completed" : "pending" });
    }

    // Reverse adjacency over the static plan — who depends on whom.
    const dependentsByStepId = new Map<string, string[]>();
    for (const step of input.steps) {
        for (const dep of step.depends_on) {
            const list = dependentsByStepId.get(dep);
            if (list) list.push(step.id);
            else dependentsByStepId.set(dep, [step.id]);
        }
    }

    /**
     * Mark every transitive dependent of a failed/blocked step `skipped` in the
     * dag snapshot: a failed step never enters `completed`, so its dependents
     * can never become dependency-satisfied and will never be dispatched.
     * Stream-only — ledger rows stay `pending` until the terminal sweep flips
     * them to `skipped`. Dependents of an unfinished step are necessarily
     * `pending` (never running); an already-`skipped` one is not
     * re-walked.
     */
    const markDependentsSkipped = (failedStepId: string): void => {
        const stack = [...(dependentsByStepId.get(failedStepId) ?? [])];
        while (stack.length > 0) {
            const id = stack.pop();
            if (id === undefined) break;
            if (presentGet(stepRuntime, id, "the runtime of the step").status === "pending") {
                stepRuntime.set(id, { status: "skipped" });
                stack.push(...(dependentsByStepId.get(id) ?? []));
            }
        }
    };

    let failureReason: string | null = null;

    /** Set the settled state of a step. The start of the dispatch stays on it. */
    const settleStep = (stepId: string, state: { status: StepExecutionStatus; durationMs?: number; error?: string }): void => {
        const startedAt = stepRuntime.get(stepId)?.startedAt;
        stepRuntime.set(stepId, startedAt === undefined ? state : { ...state, startedAt });
    };

    const stepIndexById = new Map(input.steps.map((s, i) => [s.id, i] as const));

    const emitDagSnapshot = async (): Promise<void> => {
        await emitStreamPart(
            buildDagStatePart({
                input,
                runId,
                levels,
                stepStates: stepRuntime,
                synthesis: detailed && synthesisEnabled ? { status: "pending" } : undefined,
            }),
        );
        // The host observer rides the DAG emission rather than getting its own instrumentation
        // points: these call sites already ARE the complete set of run-state transitions, and a
        // second set would drift from this one. Status is `running` here by construction — the
        // scheduler loop only emits while it is still scheduling; the terminal snapshot is fired by
        // the body once `collectAndComplete` has derived the final status.
        observeRunGuarded(deps, buildRunObservation({ input, runId, status: "running", stepStates: stepRuntime }));
    };

    const dispatchReady = async (): Promise<void> => {
        const inFlightStepIds = new Set([...inFlight.values()].map((h) => h.stepId));
        // A settled-but-not-completed step (failed / blocked / canceled) is not
        // in `completed` and not in flight, so `scheduleReady` would offer it
        // again — filter it out of the candidate list.
        const candidates = input.steps.filter((s) => !failed.has(s.id) && !canceled.has(s.id));
        const admit = scheduleReady(candidates, completed, inFlightStepIds);
        if (admit.length === 0) return;
        for (const stepId of admit) {
            const idx = presentGet(stepIndexById, stepId, "the index of the step");
            const childWorkflowId = `${workflowId}-${idx}`;
            // Compose the seed HERE — the dependencies of `stepId` are all in
            // `completed`, so this is the first (and only) moment their results
            // can be named. Checkpointed so a replay re-dispatches the child
            // with a byte-identical prompt instead of re-reading the DB/disk.
            const seedStepName = `compose-step-seed:${stepId}`;
            const checkpointed: StepSeed | string = await DBOS.runStep(
                () => {
                    stableSpan(seedStepName, "compose-step-seed", { [ATTR_INFLEXA_STEP_ID]: stepId });
                    return composeStepSeed({ input, stepId, runId, deps, pause: args.pause });
                },
                { name: seedStepName, ...finishedWorkRetries() },
            );
            // A run recovered from a checkpoint written when this step returned the
            // bare seed string replays that string: it carries no template.
            const seed: StepSeed = typeof checkpointed === "string" ? { prompt: checkpointed } : checkpointed;
            const baseChildInput = buildChildInput({
                input,
                stepId,
                level: levels.get(stepId) ?? 0,
                runId,
                prompt: seed.prompt,
                template: seed.template,
            });
            // The step is an agent instance under the run agent, and its workflow is the one turn of the instance.
            const stepThread = await DBOS.runStep(
                async () => unwrapOrThrow(await startStepInstance(deps.pool, { runThreadId: runAgent.threadId, stepId })).threadId,
                { name: `run-agent.step-instance:${stepId}` },
            );
            const childInput: SandboxStepInput = {
                ...baseChildInput,
                runSession: forStep(input.runSession, stepId),
                instance: { threadId: stepThread, runThreadId: runAgent.threadId, latitude: runAgent.latitude },
            };
            // Counted before the child starts: the child takes the messages that wait at its start.
            const delivered =
                deps.runItems === undefined
                    ? 0
                    : await DBOS.runStep(async () => unwrapOrThrow(await waitingStepMessages(deps.pool, runAgent.threadId, stepId)), {
                          name: `run-agent.step-waiting:${stepId}`,
                      });
            const startedAt = detailed ? new Date(await DBOS.now()).toISOString() : undefined;
            const handle = await DBOS.startWorkflow(deps.sandboxStepCallable, {
                workflowID: childWorkflowId,
            })(childInput);
            inFlight.set(childWorkflowId, { stepId, handle });
            stepRuntime.set(stepId, startedAt === undefined ? { status: "running" } : { status: "running", startedAt });
            await putRunAgentItem(deps, runAgent.threadId, { runId, stepId, kind: "step.started", payload: { runId, stepId, delivered } });
            await putStepWatchedEvent(deps, { runId, stepId, event: "started", payload: { runId, stepId }, runThreadId: runAgent.threadId });
        }
        await emitDagSnapshot();
    };

    await dispatchReady();

    while (inFlight.size > 0) {
        // `waitFirst` checkpoints the "who finished first" decision (see the harness-durable-runtime spec), so
        // the winning workflow id replays identically — unlike `Promise.race` over
        // `getResult`, whose uncheckpointed winner would reorder the downstream
        // function-ID-consuming ops and diverge the counter on replay.
        const winner = await DBOS.waitFirst([...inFlight.values()].map((e) => e.handle));
        const childId = winner.workflowID;
        const entry = presentGet(inFlight, childId, "the in-flight entry of the winning child");
        inFlight.delete(childId);

        let settled:
            | { childId: string; stepId: string; kind: "result"; result: SandboxStepResult }
            | { childId: string; stepId: string; kind: "error"; err: unknown };
        try {
            const result = await entry.handle.getResult();
            settled = { childId, stepId: entry.stepId, kind: "result", result };
        } catch (err) {
            settled = { childId, stepId: entry.stepId, kind: "error", err };
        }

        // Terminal step status + duration for the provenance emission below. Every
        // settlement branch assigns both, so the emission fires exactly once per
        // settled child with the mapped status.
        let stepStatus: "completed" | "failed" | "canceled";
        let stepDurationMs: number | undefined;
        let stepEnd: { readonly status: StepEndStatus; readonly summaryPath?: string; readonly error?: string };

        if (settled.kind === "result") {
            const r = settled.result;
            addChatUsage(runUsage, r.usage);
            if (r.status === "complete") {
                completed.add(settled.stepId);
                settleStep(settled.stepId, {
                    status: "completed",
                    durationMs: r.durationMs,
                });
                stepStatus = "completed";
                stepDurationMs = r.durationMs;
                stepEnd = r.summarized === false ? { status: "completed" } : { status: "completed", summaryPath: stepSummaryPaths(runId, settled.stepId)[0] };
                await emitDagSnapshot();
                // A completed step with no summary submitted nothing, but the run agent must know its files that are not stored.
                if (r.summarized !== false || r.filesNotStored !== undefined)
                    await putRunAgentItem(deps, runAgent.threadId, {
                        runId,
                        stepId: settled.stepId,
                        kind: "step.submitted",
                        payload: {
                            runId,
                            stepId: settled.stepId,
                            summaryPath: r.summarized === false ? null : stepSummaryPaths(runId, settled.stepId)[0],
                            filesNotStored: r.filesNotStored?.map(({ path, error }) => ({ path, error })) ?? null,
                        },
                    });
                await dispatchReady();
            } else if (r.status === "canceled") {
                canceled.add(settled.stepId);
                settleStep(settled.stepId, {
                    status: "canceled",
                    durationMs: r.durationMs,
                    error: r.error ?? "canceled",
                });
                stepStatus = "canceled";
                stepDurationMs = r.durationMs;
                stepEnd = { status: "canceled", error: r.error ?? "canceled" };
                await emitDagSnapshot();
            } else {
                // failed or blocked — a blocker (see the harness-sandbox-agents spec)
                // is treated exactly like a failure: the step declared it cannot
                // deliver, so only its transitive dependents can never run. In-flight
                // siblings and independent ready steps continue.
                failed.add(settled.stepId);
                const error = r.error ?? (r.status === "blocked" ? "step_blocked" : "step_failed");
                failureReason ??= error;
                settleStep(settled.stepId, { status: r.status, durationMs: r.durationMs, error });
                markDependentsSkipped(settled.stepId);
                stepStatus = "failed";
                stepDurationMs = r.durationMs;
                stepEnd = { status: r.status, error };
                await emitDagSnapshot();
                await putRunAgentItem(
                    deps,
                    runAgent.threadId,
                    r.status === "blocked"
                        ? {
                              runId,
                              stepId: settled.stepId,
                              kind: "step.reported",
                              payload: { runId, stepId: settled.stepId, reason: r.error ?? "The step gave no reason." },
                          }
                        : {
                              runId,
                              stepId: settled.stepId,
                              kind: "step.failed",
                              payload: { runId, stepId: settled.stepId, error: r.error ?? "The step failed." },
                          },
                );
                await dispatchReady();
            }
        } else {
            // The child threw. A throw is treated exactly like a step failure:
            // dependents doomed, siblings continue.
            failed.add(settled.stepId);
            failureReason ??= errorMessageOf(settled.err) ?? textOf(settled.err);
            markDependentsSkipped(settled.stepId);
            settleStep(settled.stepId, {
                status: "failed",
                error: errorMessageOf(settled.err) ?? textOf(settled.err),
            });
            stepStatus = "failed";
            // A child that settled by throwing carries no durable duration.
            stepDurationMs = undefined;
            stepEnd = { status: "failed", error: errorMessageOf(settled.err) ?? textOf(settled.err) };
            await emitDagSnapshot();
            await putRunAgentItem(deps, runAgent.threadId, {
                runId,
                stepId: settled.stepId,
                kind: "step.failed",
                payload: { runId, stepId: settled.stepId, error: errorMessageOf(settled.err) ?? textOf(settled.err) },
            });
            await dispatchReady();
        }

        if (watchesSteps)
            await putStepWatchedEvent(deps, {
                runId,
                stepId: settled.stepId,
                event: "ended",
                payload: { runId, stepId: settled.stepId, ...stepEnd },
                runThreadId: runAgent.threadId,
            });

        // One `step_completed` provenance emission per settled child — this
        // settlement loop is the only site that observes every executed step.
        // Plain guarded call (NOT `DBOS.runStep`): body re-execution on recovery
        // must re-fire it, and the checkpointed `DBOS.now()` read keeps the
        // timestamp replay-stable. Never-dispatched steps reach no settlement, so
        // they emit nothing by design.
        const settledAtMs = await DBOS.now();
        // A read with no step: the row of an ended step does not change, thus a replay reads the same models.
        const models = await modelsOfStep(deps, runId, settled.stepId);
        const stepAgent = input.setup.agents[input.agentByStepId[settled.stepId] ?? DEFAULT_EXECUTOR_ID]?.identity;
        emitProvenanceGuarded(
            deps,
            {
                type: "step_completed",
                analysisId: input.analysisId,
                runId,
                stepId: settled.stepId,
                status: stepStatus,
                durationMs: stepDurationMs,
                agent: stepAgent === undefined ? undefined : { agentId: stepAgent.id, name: stepAgent.name, promptHash: stepAgent.promptHash },
                models,
                atMs: settledAtMs,
            },
            input.runSession,
        );
    }

    return {
        completed,
        failed,
        canceled,
        failureReason,
        stepStates: stepRuntime,
        usage: hasReportedUsage(runUsage) ? { ...runUsage } : undefined,
    };
}

// ── (6) collectAndComplete ────────────────────────────────────────────

/**
 * The note of a completed part whose run agent failed after the steps, with or without a synthesis. It holds no text of
 * the error: the ledger and the log hold that.
 */
export const SYNTHESIS_FAILED_NOTE = "The run agent failed after the steps. The step results are available.";

/**
 * The waits between the tries of the status write. A run ends only when the database has its end, thus an error that is known to
 * pass has no limit. The engine looks for a cancel before each try.
 */
const FINAL_STATUS_RETRY = { retriesAllowed: true, maxAttempts: Infinity, intervalSeconds: 1, backoffRate: 2, maxIntervalSeconds: 10 } as const;

/** The tries of a status write whose error is not known to pass later. It can pass too: a pooler refuses a login with codes of its own. */
const FINAL_STATUS_OTHER_TRIES = 5;

type CollectAndCompleteArgs = {
    readonly input: ExecuteAnalysisInput;
    readonly runId: string;
    readonly workflowId: string;
    /** `run_started` `atMs` (a `DBOS.now()` read) — subtracted for `run_completed.durationMs`. */
    readonly startedAtMs: number;
    readonly completed: ReadonlySet<string>;
    readonly failed: ReadonlySet<string>;
    readonly canceled: ReadonlySet<string>;
    /** The last state of each step. `failed` can also hold a step that the end of a failed body cut. */
    readonly stepStates: StepRuntimeMap;
    readonly failureReason: string | null;
    /**
     * The run's aggregate token usage for the run-completed card. Absent when no
     * step reported a rollup.
     */
    readonly usage?: TokenUsageRollup;
    /** When true, override the derived status to "failed" (a failed body, or a run agent that failed before the end of the steps). */
    readonly forceFailed?: boolean;
    /** True when the run agent failed after the end of the steps, for the note of the completed part. */
    readonly synthesisFailed?: boolean;
    /** Quick-display findings from synthesis for the run-completed card. */
    readonly findings: readonly RunFinding[];
    /**
     * Classified synthesis outcome to record on the run ledger. Null when
     * synthesis never ran — the columns stay NULL ("unknown").
     */
    readonly synthesisOutcome: SynthesisOutcome | null;
    readonly deps: ExecuteAnalysisDeps;
    /** True when the deps carry the inbox of the threads. */
    readonly itemsOn: boolean;
    /** The run agent and its outcome, for its report to the subscribed threads. Absent: the run ended with no report, and the threads get `run.failed`. */
    readonly report?: { readonly handle: string; readonly runThreadId: string; readonly outcome: RunAgentOutcome };
};

async function collectAndComplete(args: CollectAndCompleteArgs): Promise<ExecuteAnalysisResult> {
    const { input, runId, workflowId, startedAtMs, completed, failed, canceled, stepStates, failureReason, forceFailed, deps } = args;
    const logger = (deps.logger ?? createNoopLogger()).named("executeAnalysis").with({ runId, analysisId: input.analysisId });

    const status = forceFailed
        ? "failed"
        : deriveFinalStatus({
              totalSteps: input.steps.length,
              completed,
              failed,
              canceled,
          });

    const chargeOutcome: RunChargeOutcome =
        status === "completed" || status === "partial" ? { kind: "ok" } : status === "failed" ? { kind: "error" } : { kind: "canceled" };
    const revokeReason = status === "completed" || status === "partial" ? "workflow-completed" : status === "failed" ? "workflow-failed" : "workflow-canceled";

    const finalError = failureReason ?? (status === "canceled" ? "external_cancel" : null);

    const run = { runId, analysisId: input.analysisId };
    const leftSteps = { reason: STEP_END_LOST, failed: failedStepsOf(stepStates) };

    const terminalAtMs = await DBOS.now();
    const emitRunEnd = (): void =>
        emitProvenanceGuarded(
            deps,
            {
                type: "run_completed",
                analysisId: input.analysisId,
                runId,
                status,
                atMs: terminalAtMs,
                durationMs: terminalAtMs - startedAtMs,
            },
            input.runSession,
        );

    const closeCharge = (): Promise<boolean> =>
        deliverNotice(
            logger.with({ chargeOutcome: chargeOutcome.kind }),
            "RunCharge.close",
            deps.runCharge.close({
                analysisId: input.analysisId,
                runId,
                outcome: chargeOutcome,
                session: input.runSession,
            }),
        );
    const revokeAuthorization = (): Promise<boolean> =>
        deliverNotice(logger.with({ revokeReason }), "RunAuthorizer.revoke", deps.runAuthorizer.revoke(input.runSession, revokeReason));

    // The writer that wins the row owns the run end: the `run_completed` emit, the charge close,
    // and the revoke. The step does all three when its write changes the row. An engine cancel
    // cannot stop a step that started, so a won write is never cut before these acts.
    //
    // The emit rides inside the transaction of the write. The update holds the row lock until the
    // commit, so the run canceler waits and then loses, and no reader sees the terminal row before
    // the emit. The cli polls the row and flushes the provenance when it leaves `running`; an emit
    // after the commit can miss that flush. `emitRunEvent` returns `void`, so the emit completes before the commit.
    //
    // DBOS retries only a thrown error, so a failed transaction that gets one more try throws.
    // The last failure returns "failed" instead: the body takes the failed path with no `try`, and a
    // failure of DBOS to record a won step cannot be mistaken for a failed write. A commit can fail
    // after the emit, so `emittedInStep` keeps the later attempts from emitting again.
    // The `undefined` in the annotation exists only because control-flow analysis cannot see the closure assignment; no code may depend on the initial state.
    let emittedInStep: boolean | undefined;
    let unwritten: Error | undefined;
    let otherTries = 0;
    const spendOtherTry = (): "left" | "last" => (++otherTries < FINAL_STATUS_OTHER_TRIES ? "left" : "last");
    const finalWrite = await DBOS.runStep(
        async (): Promise<"won" | "refused" | "failed"> => {
            const stepLog = logger.with({ status }).named("persist-final-status");
            const written = await withTransaction(deps.pool, "runs.persistFinalStatus", (client) =>
                lockRun(client, run)
                    .andThen(() => updateRunStatus(client, runId, status, finalError))
                    .andThen((changed): ResultAsync<EndedStep[] | undefined, DbError> => {
                        if (!changed) return okAsync(undefined);
                        const keeper = { recorder: deps.provRecorder, logger: stepLog };
                        return finishRunEnd(keeper, client, runId, leftSteps, terminalAtMs).map((ended) => {
                            if (!emittedInStep) emitRunEnd();
                            emittedInStep = true;
                            return ended;
                        });
                    }),
            );
            if (written.isErr()) {
                const failure = { error: describeDbError(written.error), ...stepLog.errorFields(written.error.cause) };
                if (!canPassLater(written.error) && spendOtherTry() === "last") {
                    stepLog.error("ledger write failed", failure);
                    return "failed";
                }
                stepLog.warn("ledger write failed, the step retries", { ...failure, attempt: DBOS.stepStatus?.currentAttempt });
                unwritten = new Error(`ledger write failed: ${describeDbError(written.error)}`, { cause: written.error.cause });
                throw unwritten;
            }
            // A refused write means an earlier write already set a terminal status: the run
            // canceler's, or an earlier run of this step before a crash. That writer owns the run end.
            if (written.value === undefined) return "refused";
            // DBOS caches the step, so a recovered body counts nothing again. The writer that ended the
            // row of a step counts its outcome, and this write ended the rows that no child ended.
            countEndedSteps(written.value);
            recordRunCompleted({ workflow: "analysis", status, durationMs: terminalAtMs - startedAtMs });
            await closeCharge();
            await revokeAuthorization();
            return "won";
        },
        { name: "persist-final-status", ...FINAL_STATUS_RETRY, shouldRetry: (error) => error === unwritten || spendOtherTry() === "left" },
    );

    // A refused write leaves two owners. When the canceler won, its engine cancel came before its
    // write, so `close-running-charge` throws the cancel and the body does no act of the run end.
    // When a recovery runs the status step again after its own write landed, no cancel occurred and
    // the body completes the run end here. A failed write leaves the row `running` with no owner,
    // and the body still closes and revokes. The canceler that later ends the row keeps its facts.
    //
    // The revoke step emits the run end before it revokes: a host can persist the run end under the
    // run credential, and the revoke ends that credential. The step checks the cancel before its
    // body, so a cancel after the charge close stops the body before any emit, and the canceler
    // owns the only run end. An attempt of the status step that emitted before a failed commit
    // already set `emittedInStep`, so the step emits nothing then.
    const emitThenRevoke = async (): Promise<boolean> => {
        if (!emittedInStep) {
            emitRunEnd();
            emittedInStep = true;
        }
        return await revokeAuthorization();
    };
    let closed = false;
    let revoked = false;
    if (finalWrite !== "won") {
        closed = await DBOS.runStep(closeCharge, { name: "close-running-charge" });
        revoked = await DBOS.runStep(emitThenRevoke, { name: "revoke-run-auth" });
    }

    // A step emits only in the execution that ran it. A won step or a revoke step that DBOS gives
    // from the cache did not run; the body fires the run end here with the same checkpointed
    // values. It is not step-wrapped, so a recovery replay fires it again.
    if (!emittedInStep) emitRunEnd();

    // After a failed write the row is not terminal, so the body records its run end for the run
    // canceler. The record comes after the acts: a cancel before it stops the body and the canceler
    // then owns the run end. A cancel is the only error that goes back to DBOS; a failed record must
    // not undo an otherwise-complete run, like the sibling terminal steps.
    if (finalWrite === "failed") {
        const recorded: RecordedRunEnd = { status, error: finalError, closed, revoked };
        try {
            await DBOS.setEvent(RUN_END_EVENT_KEY, recorded);
        } catch (error) {
            if (isWorkflowCancellation(error)) throw error;
            logger.error("run end record failed, the run canceler acts as for a run with no record", { status, ...logger.errorFields(error) });
        }
    }

    // Record the run's synthesis outcome AFTER the status write — a reader that
    // sees a terminal status then also sees whether (and why) synthesis ran. A
    // null outcome means synthesis never ran; leave the columns NULL ("unknown").
    // Log-don't-rollback, like the sibling terminal steps: a failed ledger note
    // must not undo an otherwise-complete run.
    const outcome = args.synthesisOutcome;
    if (outcome !== null) {
        await ledgerStep(logger.with({ synthesisStatus: outcome.status }), "persist-synthesis-outcome", () =>
            setRunSynthesisOutcome(deps.pool, runId, outcome),
        );
    }

    // After a failed status write, no transaction ended the open steps. Log-don't-rollback, like every other finalisation step here.
    await ledgerStep(logger, "sweep-pending-steps", () => endOpenStepsOfRun(deps.pool, run, leftSteps).map(countEndedSteps));

    const report = args.report;
    if ((status === "completed" || status === "partial") && report !== undefined) {
        await putRunReport(deps, args.itemsOn, { runId, handle: report.handle, runThreadId: report.runThreadId, outcome: report.outcome, status });
    } else if (status === "failed" || report === undefined) {
        const handle = report?.handle ?? runAgentHandleOf(runId);
        await putRunEvent(deps, args.itemsOn, { runId, kind: "run.failed", payload: { runId, agent: handle, error: failureReason ?? "The run failed." } });
    }

    // The run end was emitted above. These branches only fan out the UI stream part, whose
    // completed/failed shapes genuinely differ — the provenance record does not.
    if (status === "completed" || status === "partial") {
        const artifactCount = await DBOS.runStep(
            async () =>
                await countArtifactsByRuns(deps.pool, input.analysisId, [runId], "step_output")
                    .map((counts) => counts[0]?.count ?? 0)
                    .unwrapOr(0),
            { name: "count-run-artifacts" },
        );
        const runCompleted: RunCompletedPart = {
            type: "data-run-completed",
            runId,
            status,
            completedSteps: completed.size,
            totalSteps: input.steps.length,
            artifactCount,
            findings: args.findings.map((f) => ({
                title: f.title,
                confidence: f.confidence,
            })),
        };
        const notes = [
            status === "partial" ? `${completed.size} of ${input.steps.length} steps completed; results are partial.` : null,
            args.synthesisFailed === true ? SYNTHESIS_FAILED_NOTE : null,
        ].filter((note) => note !== null);
        if (notes.length > 0) runCompleted.note = notes.join(" ");
        if (args.usage) runCompleted.usage = args.usage;
        await emitStreamPart(runCompleted);
    } else {
        await emitStreamPart({
            type: "data-run-failed",
            runId,
            error: failureReason ?? "Run canceled before completion",
        });
    }

    return {
        runId,
        workflowId,
        status,
        completedSteps: [...completed],
        failedSteps: [...failed],
        canceledSteps: [...canceled],
    };
}

function deriveFinalStatus(args: {
    totalSteps: number;
    completed: ReadonlySet<string>;
    failed: ReadonlySet<string>;
    canceled: ReadonlySet<string>;
}): ExecuteAnalysisFinalStatus {
    const { totalSteps, completed, failed, canceled } = args;
    if (failed.size > 0) {
        return completed.size > 0 ? "partial" : "failed";
    }
    if (canceled.size > 0) return "canceled";
    return completed.size === totalSteps ? "completed" : "partial";
}
