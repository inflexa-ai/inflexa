/**
 * The turns of the run agent.
 *
 * During the run, an item that wakes starts a turn of the run agent on its free thread, as for a chat thread: the
 * workflow `run-agent-turn`. The turn runs under the `RunSession` of the run, which it reads from the input of the run
 * workflow, thus it uses the mandate of the run. After the end of the steps, the turn that takes the end writes the
 * synthesis, or it reports, and it sends the outcome to the run workflow.
 *
 * After the run, a message of a chat starts a turn as the background call of its `send_to_agent` call, the same as an
 * idle planner. That turn runs under the credential of the chat, and the call policy masks the tools that change the
 * run. Thus the turn reads and answers, and the synthesis stays final.
 *
 * A turn of the run agent that ends failed ends the run `failed`: it cancels the running steps, it ends each open ask
 * of a step with an error, and it sends the outcome `failed`. Nothing waits on a run agent that failed.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { closeDurableStream } from "@dbos-inc/vercel-ai";
import { okAsync } from "neverthrow";
import { z } from "zod";

import { forSubAgent, type AgentSession, type RunSession } from "../auth/types.js";
import { runOutside } from "../background/promote.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { catalogOf, equipAgent, type CatalogServices, type OwnedCatalog, type RoleSetup } from "../catalog/equip.js";
import { builtinOfRole, type ResolvedAgent } from "../catalog/resolve.js";
import { agentSnapshotOf, pinnedCatalog, RunSetupSnapshotSchema, type RunSetupSnapshot } from "../catalog/snapshot.js";
import { ownerOf } from "../catalog/owner.js";
import type { AgentBuild } from "../catalog/sign-in.js";
import { buildPausing, viewWhenHostAnswers, type BuildPause } from "../workflows/pause.js";
import type { TurnFiles } from "../execution/turn-files.js";
import { computeSha256 } from "../lib/fs-helpers.js";
import { shortLineOf } from "../execution/short-line.js";
import { loadStepSummaries, persistSynthesis, formatSynthesisEmbeddingText } from "../execution/run-synthesis.js";
import { putItem } from "../inbox/items.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { describeDbError } from "../lib/db-result.js";
import { unwrapOrThrow } from "../lib/result.js";
import { errorMessageOf } from "../lib/thrown.js";
import { maskExcept } from "../loop/call-policy.js";
import { CHAT_STREAM_KEY, createTurnStreamWriter } from "../loop/chat-stream.js";
import { continueLoop, finalText, runLoop, withRunScript, type LoopOptions, type LoopStep } from "../loop/run-loop.js";
import type { SubAgentRegistrar } from "../loop/sub-agent.js";
import type { ToolOutputStore } from "../loop/tool-output.js";
import type { LoopMessage } from "../loop/types.js";
import { agentReportSummary } from "../inbox/agent-kinds.js";
import { providerOfModel, type ChatProvider, type EmbeddingProvider } from "../providers/types.js";
import { StoredRunSessionSchema } from "../execution/run-input.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import { AnalysisStepSchema, RunnerBriefSchema } from "../schemas/workflow-state.js";
import type { RunSynthesis } from "../schemas/run-synthesis.js";
import { MAX_PROJECTED_INDEX_ROOTS } from "../app/data-profile-orientation.js";
import { readSessionProfiles } from "../app/session-profiles.js";
import { analysisSoFarOf, EMPTY_ANALYSIS_SO_FAR, type AnalysisSoFar } from "../memory/derive.js";
import type { MemoryEntryWithState, MemoryPort } from "../memory/port.js";
import { readInstance, type AgentInstance } from "../state/agent-instances.js";
import type { ScriptRuntime } from "../tools/script/run-script.js";
import type { AgentRole } from "../tools/agents.js";
import { blockerOf, REPORT_TOOL_ID } from "../tools/sandbox/report-blocker.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { embeddedText, embedNotes } from "../notes/embed-notes.js";
import { upsertStepNotes } from "../state/file-notes.js";
import { pathsOfRuns, upsertSynthesisOutput } from "../state/outputs.js";
import { analysisOwnerOf } from "../workspace/item-owner.js";
import { fileFormatOf } from "../workspace/table-columns.js";
import { runDir, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import { syncWrittenFile, type SyncSessionFile } from "../workspace/session-files.js";
import { beginInstanceTurn, MAX_LATE_ROUNDS } from "./instances.js";
import {
    acceptedRunSynthesisOf,
    composeRunAgentSeed,
    defaultRunnerBrief,
    RUN_AGENT_ID,
    RUN_PHASE_TOOL_IDS,
    RUN_SUBMIT_TOOL_ID,
    runAgentHandleOf,
    runAgentOf,
    runOutcomeOf,
    runStepsOf,
    stepsEnded,
    type RunAgentRun,
    type RunAgentToolDeps,
    type SynthesisInputs,
} from "./run-agent.js";

/** The topic of the outcome of the run agent, on which the run workflow waits after the end of its steps. */
export const RUN_AGENT_OUTCOME_TOPIC = "run-agent.outcome";

/** The name of the workflow of a wake turn of the run agent. */
export const RUN_AGENT_TURN_WORKFLOW = "run-agent-turn";

/** How the run agent ended the run: a synthesis, a report with no synthesis, or a failure. */
export type RunAgentOutcome = {
    readonly status: "produced" | "reported" | "failed";
    /** The reason of a report or of a failure. */
    readonly reason?: string;
    /** The quick-display findings of a synthesis. */
    readonly findings: readonly { readonly title: string; readonly confidence: "high" | "medium" | "low" }[];
    /** The text of the report of the run agent to the subscribed threads. */
    readonly text: string;
    /** The path of `synthesis.json` in the analysis, for a synthesis. */
    readonly synthesisPath?: string;
    /** What the analysis is about, in one line. Absent when the synthesis does not say it. */
    readonly aboutLine?: string;
};

export const RunAgentOutcomeSchema = z.object({
    status: z.enum(["produced", "reported", "failed"]),
    reason: z.string().optional(),
    findings: z.array(z.object({ title: z.string(), confidence: z.enum(["high", "medium", "low"]) })),
    text: z.string(),
    synthesisPath: z.string().optional(),
    aboutLine: z.string().optional(),
});

/** The salvage request of a synthesis turn that ended with no outcome. */
const SALVAGE_NUDGE =
    "The steps of the run ended, and you ended your turn with no outcome. Call submit with the synthesis now, or report when the run has no synthesis. Do not reply with prose.";

/** The requests of the salvage: one submit, and a fix of a refused submission. */
const SALVAGE_REQUESTS = 3;

/** The goals and the findings that the seed of a run agent reads, each. */
const MEMORY_ENTRIES_READ = 50;

export type RunAgentDeps = RunAgentToolDeps & {
    readonly memory: MemoryPort;
    readonly provider: ChatProvider;
    readonly embedding: EmbeddingProvider;
    readonly model: string;
    readonly services: CatalogServices;
    readonly workspaceFs: WorkspaceFilesystem;
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly toolOutputStore?: ToolOutputStore;
    readonly scriptRuntime?: ScriptRuntime;
    readonly usageRecorder?: UsageRecorder;
    /** Keeps the files that the calls of the turn read. Absent on a host with no provenance log. */
    readonly turnFiles?: TurnFiles;
    /** The host copy of the synthesis. */
    readonly syncSessionFile?: SyncSessionFile;
    readonly logger?: Logger;
    /** The pause of a wake turn of the run agent, under the work of its run. */
    readonly pauseOf: (
        run: { readonly runId: string; readonly analysisId: string; readonly session: RunSession },
        emit: (part: unknown) => Promise<void>,
    ) => BuildPause;
};

/** The part of the input of the run workflow that the run agent reads. */
const RunInputSchema = z.looseObject({
    analysisId: z.string(),
    planSummary: z.string(),
    steps: z.array(z.looseObject({ id: z.string() })),
    planStepById: z.record(z.string(), AnalysisStepSchema),
    request: z.string().optional(),
    runnerBrief: RunnerBriefSchema.optional(),
    synthesisEnabled: z.boolean().optional(),
    runMode: z.enum(["plan", "adhoc"]).optional(),
    reusedStepRunById: z.record(z.string(), z.string()).optional(),
    setup: RunSetupSnapshotSchema,
    runSession: StoredRunSessionSchema,
});

const StoredInputSchema = z.tuple([RunInputSchema]);

/** The run of a run agent and its session, from the input of the run workflow. The read is not durable: a replay reads it again. */
export async function readRunOf(runId: string): Promise<{ readonly run: RunAgentRun; readonly session: RunSession; readonly setup: RunSetupSnapshot }> {
    const status = await runOutside(() => DBOS.getWorkflowStatus(runId));
    if (status === null) throw new Error(`The run ${runId} has no workflow.`);
    const [input] = StoredInputSchema.parse(status.input);
    return {
        session: input.runSession,
        setup: input.setup,
        run: {
            runId,
            analysisId: input.analysisId,
            handle: runAgentHandleOf(runId),
            brief: input.runnerBrief ?? defaultRunnerBrief(input.request ?? input.planSummary),
            synthesisEnabled: input.synthesisEnabled ?? true,
            runMode: input.runMode ?? "plan",
            steps: runStepsOf(input.planStepById, input.steps),
            planSummary: input.planSummary,
            reusedStepRunById: input.reusedStepRunById ?? {},
        },
    };
}

/**
 * The run agent from the snapshot of its run: the prompt, the attachments, and the skill versions of the launch, over the
 * live MCP servers, connector settings, and credentials. No person answers it, thus a server that needs a sign-in gives
 * the need.
 */
async function snapshotRoleSetup(services: CatalogServices, owned: OwnedCatalog, setup: RunSetupSnapshot): Promise<AgentBuild<RoleSetup>> {
    const pinned = await pinnedCatalog(owned, agentSnapshotOf(setup, setup.runAgent));
    const { identity, attachments } = setup.runAgent;
    const agent: ResolvedAgent = {
        ...builtinOfRole("run"),
        id: identity.id,
        name: identity.name,
        prompt: identity.prompt,
        builtin: identity.id === builtinOfRole("run").id,
        attachments,
    };
    const equipment = await equipAgent(services, pinned.owned, pinned.resolved, agent);
    const need = equipment.signInNeeded[0];
    return need === undefined ? { agent: { agent, equipment } } : { need };
}

/** The summaries of the completed steps, and the files of the run and of each step that it reused, read at the call. */
async function synthesisInputsOf(deps: RunAgentDeps, run: RunAgentRun, session: AgentSession): Promise<SynthesisInputs> {
    const stepIds = run.steps.map((step) => step.id);
    const { summaries } = unwrapOrThrow(
        await loadStepSummaries({ readAccess: deps.workspaceFs.readAccess, session, runId: run.runId, stepIds, reusedStepRunById: run.reusedStepRunById }),
    );
    const reused = Object.entries(run.reusedStepRunById).map(([stepId, runId]) => ({ runId, stepId }));
    const knownFiles = unwrapOrThrow(await pathsOfRuns(deps.pool, run.analysisId, [{ runId: run.runId, stepId: null }, ...reused]));
    return { summaries, knownFiles: new Set(knownFiles) };
}

/** Mark the outcome on the thread of the run agent. The first mark wins, thus a later turn cannot give a second outcome. */
async function markOutcome(deps: RunAgentDeps, runThreadId: string, status: RunAgentOutcome["status"]): Promise<void> {
    await deps.pool.query("UPDATE cortex_analysis_threads SET run_outcome = $2 WHERE thread_id = $1 AND run_outcome IS NULL", [runThreadId, status]);
}

/** Send a marked outcome to the run workflow. The idempotency key gives the run one message. */
async function deliverOutcome(runId: string, outcome: RunAgentOutcome): Promise<void> {
    await runOutside(() => DBOS.send(runId, outcome, RUN_AGENT_OUTCOME_TOPIC, `outcome:${runId}`));
}

/** Send the outcome to the run workflow one time. The mark on the thread keeps a later turn from a second outcome. */
async function sendOutcome(deps: RunAgentDeps, runThreadId: string, runId: string, outcome: RunAgentOutcome): Promise<void> {
    await markOutcome(deps, runThreadId, outcome.status);
    await deliverOutcome(runId, outcome);
}

/**
 * Keep an accepted synthesis: `synthesis.json` in the run directory with its item and its copy at the host, and its text
 * as a note that a search finds. The host gets the file before the embedding call: a cancel can end the run during that
 * call, and after the end the session of the run has no rights at the host.
 */
async function keepSynthesis(deps: RunAgentDeps, run: RunAgentRun, synthesis: RunSynthesis, session: AgentSession): Promise<string> {
    const workspaceRoot = await deps.resolveWorkspaceRoot(run.analysisId);
    const { content } = await persistSynthesis({ workspaceRoot, runId: run.runId, synthesis });
    const path = `${runDir(run.runId)}/synthesis.json`;
    const owner = analysisOwnerOf(session.scope);
    unwrapOrThrow(
        await upsertSynthesisOutput(deps.pool, owner, {
            path,
            sizeBytes: content.length,
            format: fileFormatOf(path),
            columns: null,
            origin: { by: "run", runId: run.runId, role: "synthesis" },
        }),
    );
    const runLogger = (deps.logger ?? createNoopLogger()).named("run-agent").with({ runId: run.runId });
    await syncWrittenFile(deps.syncSessionFile, runLogger, {
        session,
        owner: { kind: "run", runId: run.runId },
        path,
        hash: computeSha256(content),
        size: content.length,
        content,
    });
    const logger = runLogger.named("notes");
    const words = formatSynthesisEmbeddingText(synthesis);
    const note = { note: { target: "text", path, words }, text: embeddedText([path, fileFormatOf(path), words]) } as const;
    for await (const page of embedNotes({ embedding: deps.embedding, logger }, session, [note])) {
        const written = await upsertStepNotes(deps.pool, owner, page);
        if (written.isErr()) logger.warn("the note of the synthesis did not land", { reason: describeDbError(written.error) });
    }
    return path;
}

/** The outcome of the recorded calls of a synthesis turn: the last accepted synthesis, else the report. */
function outcomeOfSteps(
    steps: readonly LoopStep[],
):
    | { readonly kind: "synthesis"; readonly synthesis: ReturnType<typeof acceptedRunSynthesisOf> & object }
    | { readonly kind: "report"; readonly reason: string }
    | null {
    const synthesis = acceptedRunSynthesisOf(steps);
    if (synthesis !== undefined) return { kind: "synthesis", synthesis };
    const blocker = blockerOf(steps);
    return blocker === null ? null : { kind: "report", reason: blocker.reason };
}

/** Cancel each step of a run that did not end. The steps are the children of the workflow of the run. */
export async function cancelStepsOf(runId: string): Promise<void> {
    const steps = await runOutside(() => DBOS.listWorkflows({ parentWorkflowID: runId, status: ACTIVE_STATUSES, loadInput: false, loadOutput: false }));
    if (steps.length === 0) return;
    const ids = steps.map((step) => step.workflowID);
    await runOutside(() => DBOS.cancelWorkflows(ids, { cancelChildren: true }));
}

/**
 * End a run whose run agent failed: mark the outcome `failed`, cancel the steps that run, end each open ask of a step
 * with an error, and send the outcome. The mark comes first: the run reads it at the end of the steps, and a canceled
 * step can end the steps. A failed cleanup is logged, and the outcome still goes: no wait of the run depends on the
 * cleanup. Each act is a step of the turn, thus a replay repeats none.
 */
async function failRun(deps: RunAgentDeps, instance: AgentInstance, runId: string, reason: string, logger: Logger): Promise<void> {
    await DBOS.runStep(
        async () => {
            await markOutcome(deps, instance.threadId, "failed");
            try {
                await cancelStepsOf(runId);
                const { rows } = await deps.pool.query<{ thread_id: string; pending_ask_id: string }>(
                    "SELECT thread_id, pending_ask_id FROM cortex_analysis_threads WHERE parent_thread_id = $1 AND pending_ask_id IS NOT NULL",
                    [instance.threadId],
                );
                for (const row of rows) {
                    const answer = deps.kinds.itemOf("agent.answer", {
                        threadId: row.thread_id,
                        source: `instance:${instance.threadId}`,
                        payload: { from: instance.handle, to: row.thread_id, askId: row.pending_ask_id, text: reason, error: reason },
                    });
                    unwrapOrThrow(await putItem(deps.pool, answer));
                }
            } catch (error) {
                if (isWorkflowCancellation(error)) throw error;
                logger.error("the cleanup of a failed run agent failed, and the outcome still goes to the run", logger.errorFields(error));
            }
            await deliverOutcome(runId, { status: "failed", reason, findings: [], text: `The run agent failed: ${reason}` });
        },
        { name: "run-agent.fail-run" },
    );
}

/** One turn of the run agent: the wake turn of the run (`run`), or a turn after the run (`after`). */
type TurnMode = "run" | "after";

type TurnRequest = {
    readonly mode: TurnMode;
    readonly instanceThreadId: string;
    readonly turnId: string;
    /** The session of an `after` turn: the session of the chat that sent. A `run` turn takes the session of its run. */
    readonly session?: AgentSession;
    readonly loop: Pick<LoopOptions, "signal" | "emit" | "toolWriter" | "invocationId" | "turnUsage" | "modelMiddleware" | "pause">;
    /** The pause of the work of the turn. Absent outside a workflow. */
    readonly pause: BuildPause | undefined;
};

/** The end of a turn of the run agent: its last text, with the handle and the generation of its report. */
export type RunAgentTurnEnd = { readonly handle: string; readonly generation: number; readonly text: string };

/** Run one turn of the run agent in the body of a workflow. */
export async function runRunAgentTurn(deps: RunAgentDeps, request: TurnRequest): Promise<RunAgentTurnEnd> {
    const durably = <T>(name: string, run: () => Promise<T>): Promise<T> => DBOS.runStep(run, { name });
    const turn = await beginInstanceTurn({
        instances: deps.instances,
        instanceThreadId: request.instanceThreadId,
        turnId: request.turnId,
        durably,
        readInstance: async (threadId) => unwrapOrThrow(await readInstance(deps.pool, threadId)),
    });
    const { instance } = turn;
    if (instance.runId === undefined) throw new Error(`The thread ${request.instanceThreadId} is no run agent.`);
    const runId = instance.runId;
    const { run, session: runSession, setup: runSetup } = await readRunOf(runId);
    const logger = (deps.logger ?? createNoopLogger()).named("run-agent").with({ runId });
    // A run agent whose run has its outcome takes no turn of the run: the run ends, and a later message comes as a call.
    if (request.mode === "run" && (await durably("run-agent.outcome-known", () => runOutcomeOf(deps.pool, instance.threadId))) !== null) {
        await turn.end({ opening: [], messages: [], reported: false }, MAX_LATE_ROUNDS);
        return { handle: instance.handle, generation: instance.generation, text: "" };
    }
    const session = forSubAgent(request.session ?? runSession, RUN_AGENT_ID);
    const readSoFar = async (analysisId: string): Promise<AnalysisSoFar> => {
        // A read for each type, thus many findings never displace the goal.
        const reads = await Promise.all(
            (["goal", "finding"] as const).map((type) =>
                deps.memory.recall({ scope: { kind: "analysis", analysisId }, query: "", types: [type], includeInactive: false, limit: MEMORY_ENTRIES_READ }),
            ),
        );
        const entries: MemoryEntryWithState[] = [];
        for (const read of reads) {
            if (read.isErr()) {
                logger.warn("the memory read failed, thus the run agent starts with no goal and no earlier finding", { error: read.error.type });
                return EMPTY_ANALYSIS_SO_FAR;
            }
            if (read.value.kind === "analysis") entries.push(...read.value.hits.map((hit) => hit.entry));
        }
        return analysisSoFarOf(entries);
    };
    const seed = await durably("run-agent.seed", async () => {
        const view = await viewWhenHostAnswers(request.pause, () => deps.workspaceFs.readAccess.view(runSession));
        const profiles = unwrapOrThrow(
            await readSessionProfiles({ pool: deps.pool, viewOf: () => okAsync(view) }, runSession, { fullResults: MAX_PROJECTED_INDEX_ROOTS }),
        );
        // Only the first turn opens with the seed, thus a later turn reads no memory for it.
        const soFar = turn.history.length > 0 ? EMPTY_ANALYSIS_SO_FAR : await readSoFar(run.analysisId);
        return composeRunAgentSeed(run, profiles, soFar);
    });
    const opening = turn.openingWith(seed, { keepItems: true });
    // The run agent has no person: an attached credential that needs a sign-in pauses the turn under the run. A call
    // of the run agent outside a workflow cannot pause, thus a need fails it.
    const build = async (): Promise<AgentBuild<RoleSetup>> =>
        await snapshotRoleSetup(deps.services, catalogOf(deps.services, ownerOf("run", runSession), runSession), runSetup);
    const setup = buildPausing({ pause: request.pause, signal: request.loop.signal, build });
    const lookedUp = new Set<string>();
    const agent = runAgentOf(
        {
            model: runSetup.runAgent.model,
            setup: await setup,
            workspace: {
                workspaceFs: deps.workspaceFs,
                pool: deps.pool,
                embedding: deps.embedding,
                logger: deps.logger,
            },
            toolOutputStore: deps.toolOutputStore,
            scriptRuntime: deps.scriptRuntime,
        },
        { deps, turn: { instance, run, turnId: request.turnId }, inputs: () => synthesisInputsOf(deps, run, session) },
        lookedUp,
    );
    const declared = withRunScript(agent).tools.map((tool) => tool.id);
    const policy = request.mode === "after" ? { mask: maskExcept(declared, RUN_PHASE_TOOL_IDS) } : undefined;
    const loopOptions: LoopOptions = {
        ...request.loop,
        provider: providerOfModel(deps.provider, runSetup.runAgent.model),
        policy,
        logger,
        usageRecorder: deps.usageRecorder,
        toolOutputStore: deps.toolOutputStore,
        turnFiles: deps.turnFiles,
        stopWhen: (steps) => outcomeOfSteps(steps) !== null,
    };

    try {
        let conversation: readonly LoopMessage[] = [...turn.history, ...opening];
        let late: readonly LoopMessage[] = [];
        for (let round = 0; ; round += 1) {
            const result = await runLoop(agent, conversation, session, { ...loopOptions, inbox: turn.inboxFor(round) });
            let messages = result.messages.slice(conversation.length);
            let steps: readonly LoopStep[] = result.steps;
            let reported = false;
            if (request.mode === "run") {
                const ended = await durably(
                    `run-agent.steps-ended:${round}`,
                    async () => (await stepsEnded(deps.pool, instance.threadId)) && (await runOutcomeOf(deps.pool, instance.threadId)) === null,
                );
                if (ended) {
                    if (outcomeOfSteps(steps) === null) {
                        const salvaged = await continueLoop(
                            agent,
                            [...conversation, ...messages],
                            {
                                text: SALVAGE_NUDGE,
                                mask: { allow: [RUN_SUBMIT_TOOL_ID, REPORT_TOOL_ID] },
                                maxRequests: SALVAGE_REQUESTS,
                                stopWhen: (done) => outcomeOfSteps(done) !== null,
                            },
                            session,
                            { ...loopOptions, provider: result.provider, askedModel: result.askedModel },
                        );
                        messages = [...messages, ...salvaged.messages];
                        steps = [...steps, ...salvaged.steps];
                    }
                    await deliver(deps, { instance, run, session, steps, logger });
                    reported = true;
                }
            }
            const ended = await turn.end({ opening: round === 0 ? opening : [], messages: [...late, ...messages], reported }, round);
            if ("generation" in ended) return { handle: instance.handle, generation: ended.generation, text: finalText(result.messages) };
            late = ended.late;
            conversation = [...conversation, ...messages, ...late];
        }
    } catch (error) {
        if (isWorkflowCancellation(error) || request.mode === "after") throw error;
        const reason = errorMessageOf(error) ?? "The turn of the run agent failed.";
        logger.error("a turn of the run agent failed, thus the run fails", logger.errorFields(error));
        await failRun(deps, instance, runId, reason, logger);
        throw error;
    }
}

/** The text of the report of a run agent that submitted `synthesis`, which the host keeps at `path`. */
export function synthesisReadyText({ findings }: { readonly findings: readonly Pick<RunSynthesis["findings"][number], "title">[] }, path: string): string {
    const summary = findings.length === 0 ? "No findings recorded." : `${findings.length} finding(s): ${findings.map((finding) => finding.title).join("; ")}.`;
    return `The synthesis is ready. ${summary} The full synthesis is at ${path}.`;
}

/** Deliver the outcome of a synthesis turn: keep the synthesis, and send the outcome to the run workflow. */
async function deliver(
    deps: RunAgentDeps,
    args: {
        readonly instance: AgentInstance;
        readonly run: RunAgentRun;
        readonly session: AgentSession;
        readonly steps: readonly LoopStep[];
        readonly logger: Logger;
    },
): Promise<void> {
    const { instance, run, session, steps } = args;
    const found = outcomeOfSteps(steps);
    await DBOS.runStep(
        async () => {
            if (found === null) {
                const reason = "The synthesis turn and its salvage ended with no submit and no report.";
                await sendOutcome(deps, instance.threadId, run.runId, { status: "failed", reason, findings: [], text: `The run has no outcome: ${reason}` });
                return;
            }
            if (found.kind === "report") {
                args.logger.warn("the run agent ended the run with no synthesis", { reason: found.reason });
                await sendOutcome(deps, instance.threadId, run.runId, { status: "reported", reason: found.reason, findings: [], text: found.reason });
                return;
            }
            // The model never types the run id: the host stamps the id of its own run.
            const synthesis: RunSynthesis = { runId: run.runId, ...found.synthesis, aboutLine: shortLineOf(found.synthesis.aboutLine) };
            const path = await keepSynthesis(deps, run, synthesis, session);
            const findings = synthesis.findings.map((finding) => ({ title: finding.title, confidence: finding.confidence }));
            await sendOutcome(deps, instance.threadId, run.runId, {
                status: "produced",
                findings,
                synthesisPath: path,
                aboutLine: synthesis.aboutLine,
                text: synthesisReadyText(synthesis, path),
            });
        },
        { name: "run-agent.deliver" },
    );
}

/** The input of a wake turn of the run agent. */
export type RunAgentTurnInput = { readonly threadId: string; readonly turnId: string; readonly analysisId: string };

export type RunAgentTurns = {
    /** Start the wake turn of a claimed run agent thread. */
    start(input: RunAgentTurnInput): Promise<void>;
};

/**
 * Register the workflow of the wake turns of the run agent. Call it before DBOS launches, because DBOS finds the
 * workflow of a recovery by its registered name.
 */
export function registerRunAgentTurns(deps: RunAgentDeps): RunAgentTurns {
    const workflow = DBOS.registerWorkflow(
        async (input: RunAgentTurnInput): Promise<void> => {
            const source = { agentId: RUN_AGENT_ID, callPath: [RUN_AGENT_ID] };
            const writer = createTurnStreamWriter(source, () => undefined);
            const thread = unwrapOrThrow(await readInstance(deps.pool, input.threadId));
            const runId = thread?.runId;
            if (runId === undefined) throw new Error(`The thread ${input.threadId} is no run agent.`);
            const { session } = await readRunOf(runId);
            const pause = deps.pauseOf({ runId, analysisId: input.analysisId, session }, async (part) => {
                await writer.emit({ type: "data-pause", source, data: part });
            });
            try {
                await runRunAgentTurn(deps, {
                    mode: "run",
                    instanceThreadId: input.threadId,
                    turnId: input.turnId,
                    loop: {
                        signal: new AbortController().signal,
                        emit: writer.emit,
                        toolWriter: writer.toolWriter,
                        pause: pause.afterFailure,
                    },
                    pause,
                });
            } finally {
                await writer.settle().catch(() => undefined);
                await closeDurableStream(CHAT_STREAM_KEY, "stop").catch(() => undefined);
            }
            // Items that arrived at the last round wait for the next turn.
            await runOutside(() => deps.wake(input.threadId));
        },
        { name: RUN_AGENT_TURN_WORKFLOW },
    );
    return {
        async start(input) {
            await DBOS.startWorkflow(workflow, { workflowID: input.turnId })(input);
        },
    };
}

/**
 * The role of the run agent for `send_to_agent` after its run: a message starts a turn as the background call of the
 * call. `start_agent` cannot start a run agent: each launch starts one.
 */
export function createRunAgentRole(deps: RunAgentDeps, registerSubAgent: SubAgentRegistrar): AgentRole {
    const turn = registerSubAgent<{ readonly instanceThreadId: string }, RunAgentTurnEnd>(
        RUN_AGENT_ID,
        async ({ payload, ctx, loop, pause }) =>
            await runRunAgentTurn(deps, {
                mode: "after",
                instanceThreadId: payload.instanceThreadId,
                turnId: DBOS.isInWorkflow() ? (DBOS.workflowID ?? ctx.invocationId) : ctx.invocationId,
                session: ctx.session,
                loop,
                pause,
            }),
        { summaryOf: (end) => agentReportSummary(end.handle, end.generation, end.text) },
    );
    return {
        kind: "run",
        startable: false,
        purpose: "the run agent owns one run. Ask it why a step did what it did, or send it a change for the run.",
        firstMessage: (start) => start.brief,
        direct: () => Promise.reject(new Error("A run agent runs only as an agent instance.")),
        turn: async (instance, _start, ctx) => {
            const end = await turn({ instanceThreadId: instance.threadId }, ctx);
            return { from: end.handle, generation: end.generation, answer: end.text };
        },
    };
}
