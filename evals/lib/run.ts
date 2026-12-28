/**
 * The runner: each case runs K trials through the real loop and the real
 * provider. All trials share one queue of fixed width, thus a run keeps its
 * throughput and stays under the rate limit of the provider.
 */

import { createHash } from "node:crypto";

import { okAsync } from "neverthrow";

import {
    contextRecordsFor,
    sanitizedUserMessage,
} from "@inflexa-ai/harness/app/message-assembly.js";
import { PINNED_FINDINGS_HEADER } from "@inflexa-ai/harness/workspace/pinned-findings.js";
import { runAgentHandleOf } from "@inflexa-ai/harness/agents/run-agent.js";
import { renderRoster } from "@inflexa-ai/harness/agents/instances.js";
import { allWithConcurrency } from "@inflexa-ai/harness/lib/async-utils.js";
import { makeSession } from "@inflexa-ai/harness/providers/__fixtures__/session.js";
import { reply, scriptedInbox, scriptedModel, text as scriptedText } from "@inflexa-ai/harness/testing.js";
import type { UsageRecorder } from "@inflexa-ai/harness/billing/usage-recorder.js";
import { addChatUsage, type AgentRunUsage } from "@inflexa-ai/harness/loop/metrics.js";
import { recordedInputOf } from "@inflexa-ai/harness/loop/tool-adapter.js";
import { maskExcept } from "@inflexa-ai/harness/loop/call-policy.js";
import {
    runLoop,
    withRunScript,
    type LoopInbox,
    type LoopStep,
} from "@inflexa-ai/harness/loop/run-loop.js";
import type { Tool } from "@inflexa-ai/harness/tools/define-tool.js";
import { markerLogOf, withRequestInputTokens } from "@inflexa-ai/harness/memory/ai-sdk-message-storage.js";
import type { EmitFn } from "@inflexa-ai/harness/loop/types.js";
import { RUN_SCRIPT_TOOL_ID } from "@inflexa-ai/harness/tools/script/run-script.js";
import type { KeptToolOutput, ToolOutputStore } from "@inflexa-ai/harness/loop/tool-output.js";
import { blockerOf } from "@inflexa-ai/harness/tools/sandbox/report-blocker.js";
import { SUBMIT_FILE_METADATA_TOOL_ID } from "@inflexa-ai/harness/tools/sandbox/submit-file-metadata.js";
import type { AgentDefinition, LoopMessage } from "@inflexa-ai/harness/loop/types.js";
import type { MemoryPort } from "@inflexa-ai/harness/memory/port.js";
import type { ChatProvider } from "@inflexa-ai/harness/providers/types.js";
import { errorMessageOf } from "@inflexa-ai/harness/lib/thrown.js";
import { defaultErrorFields, type Logger } from "@inflexa-ai/harness/lib/logger.js";
import {
    exposed,
    plannerTrialAgent,
    evalKnowledgeClient,
    runnerAgent,
    withSandboxScripts,
    withScriptedTools,
    type ScriptToolCall,
    type StaticAgentKind,
    type ToolExposure,
    type ToolScript,
} from "./agent.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { runSeedOf, withSummaryReads, type EvalRun } from "./runner.js";
import { generateStepSummary } from "@inflexa-ai/harness/execution/step-summary.js";
import { generateFileMetadata, type OutputFile } from "@inflexa-ai/harness/execution/artifact-metadata.js";
import { findDatasets } from "@inflexa-ai/harness/input-scan/datasets.js";
import { noteText } from "@inflexa-ai/harness/notes/embed-notes.js";
import { openSandboxTrial, type ExecMode, type SandboxTrial } from "./sandbox.js";
import {
    assistantText,
    trialOf,
    type DescribedFiles,
    type EvalCase,
    type Grade,
    type RunningRun,
    type TrialAsk,
    type TrialCall,
} from "./case.js";
import { ANALYSIS_ID, analysisScope, evalProjectMap } from "./project.js";


export type TrialResult =
    | ({
          readonly kind: "graded";
          readonly calls: readonly TrialCall[];
          readonly asks: readonly TrialAsk[];
          readonly text: string;
          readonly finishReason: string;
          readonly stepFinishes: readonly string[];
          readonly capped: boolean;
          /** A sandbox trial: the files under the working directory at the end. */
          readonly files?: readonly string[];
          /** A sandbox trial: each command that no exec rule answered. */
          readonly unscripted?: readonly string[];
          /** A sandbox trial of a case with `summary`: the step summary. */
          readonly summary?: string;
          readonly resultLine?: string;
          readonly summaryError?: string;
          readonly orientation?: string;
          readonly described?: readonly DescribedFiles[];
          readonly usage?: AgentRunUsage;
          /** The count of the answers of each model. A provider can answer with a different model than the request names. */
          readonly servedModels: Readonly<Record<string, number>>;
          /** The time of the trial, from the start of its setup to its grade. */
          readonly durationMs: number;
          /** A trial with a submitted profile or with descriptions: the characters of the inputs of its submits. */
          readonly answerChars?: number;
      } & Grade)
    | { readonly kind: "error"; readonly error: string };

export type RunOptions = {
    /** The agent of each kind that a case can name. */
    readonly agents: Readonly<Record<StaticAgentKind, AgentDefinition>>;
    readonly provider: ChatProvider;
    /** The provider of the sandbox cases. Absent: `provider`. */
    readonly sandboxProvider?: ChatProvider;
    readonly trials: number;
    readonly concurrency: number;
    /** The smallest bound of one trial, in milliseconds. A case with a larger bound keeps its own. */
    readonly trialTimeoutMs: number;
    /** Where each agent holds its plain file tools. Absent: `base`. */
    readonly exposure?: ToolExposure;
    /** How a command of a sandbox trial runs. Absent: `scripted`. */
    readonly exec?: ExecMode;
    /** Called when a trial ends, for progress output. */
    readonly onTrial?: (evalCase: EvalCase, result: TrialResult) => void;
};

/**
 * A digest of what the model sees before the turn: the system prompt and each
 * tool definition of each agent. Two runs with the same digest ran the same prompt variant.
 */
export function promptDigest(
    agents: Readonly<Record<StaticAgentKind, AgentDefinition>>,
    sandboxAgents: readonly AgentDefinition[] = [],
): string {
    const hash = createHash("sha256");
    for (const agent of [...Object.values(agents), ...sandboxAgents]) {
        hash.update(agent.systemPrompt);
        // The loop declares `run_script`, whose description holds the catalog of the script tools, thus the digest reads
        // the tools that a request declares, and each script tool too.
        for (const tool of [...withRunScript(agent).tools, ...(agent.scriptTools ?? [])])
            hash.update(JSON.stringify([tool.id, tool.description, tool.jsonSchema]));
    }
    return hash.digest("hex").slice(0, 16);
}

function runOf(evalCase: EvalCase): EvalRun {
    if (evalCase.run === undefined) throw new Error(`the run agent case ${evalCase.id} has no run`);
    return evalCase.run;
}

/**
 * One pass of the observation log over `history`, through the loop of a chat turn. The provider of the run is the
 * observer, and a scripted reply answers the turn after the pass, thus the chat model runs no request. A figure of
 * 1 token on the last reply and a hard cap of 0 make the turn start with a pass. The reply of the trial is the new log.
 */
async function observeHistory(
    agent: AgentDefinition,
    history: readonly LoopMessage[],
    turnInput: readonly LoopMessage[],
    observer: ChatProvider,
    usageRecorder: UsageRecorder,
    signal: AbortSignal,
): Promise<{ messages: LoopMessage[]; steps: LoopStep[]; finish: { reason: string; usage: AgentRunUsage | undefined } }> {
    const last = history.findLastIndex((message) => message.role === "assistant");
    const lastReply = history[last];
    if (lastReply?.role !== "assistant") throw new Error("an observation case needs a reply in its history");
    const measured = [...history.slice(0, last), withRequestInputTokens(lastReply, 1), ...history.slice(last + 1)];
    const run = await runLoop(agent, measured, makeSession({ scope: analysisScope }), {
        provider: scriptedModel([reply([scriptedText("ok")])]).provider,
        signal,
        emit: () => undefined,
        promptCache: "off",
        usageRecorder,
        turnInput,
        compaction: {
            hardCap: 0,
            cold: false,
            observer: { provider: observer, model: "eval-observer" },
            date: new Date().toISOString().slice(0, 10),
            keepFirstTurn: false,
            recordsAfter: () => Promise.resolve([]),
        },
    });
    const log = run.messages.map(markerLogOf).findLast((found) => found !== undefined);
    return {
        messages: [...history, ...(log === undefined ? [] : [assistantText(log)])],
        steps: [],
        finish: { reason: run.finish.reason, usage: run.finish.turnUsage },
    };
}

function replyText(messages: readonly LoopMessage[]): string {
    const parts: string[] = [];
    for (const message of messages) {
        if (message.role !== "assistant") continue;
        if (typeof message.content === "string") parts.push(message.content);
        else for (const part of message.content) if (part.type === "text") parts.push(part.text);
    }
    return parts.join("\n").trim();
}

/** The roster of a chat with running runs: the run agent of each run, as the context record of a turn gives it. */
function rosterOf(runs: readonly RunningRun[]): string | undefined {
    return renderRoster(
        [],
        runs.map((run) => ({
            instance: {
                threadId: `run-thread-${run.runId}`,
                parentThreadId: null,
                analysisId: ANALYSIS_ID,
                kind: "run" as const,
                key: runAgentHandleOf(run.runId).slice("run-".length),
                handle: runAgentHandleOf(run.runId),
                generation: 0,
                lastActiveAt: run.startedAt,
                runId: run.runId,
                state: "working" as const,
            },
            runId: run.runId,
            runStatus: "running",
            stepsEnded: run.stepsEnded ?? 0,
            stepsTotal: run.stepsTotal ?? 0,
        })),
    );
}

const EVAL_USER = "eval-user";
const EVAL_ORG = "eval-org";

function memoryPortOf(cardText: string, preferences: readonly string[]): MemoryPort {
    const unused = (): never => {
        throw new Error("an eval turn only reads the memory");
    };
    return {
        write: unused,
        recall: () =>
            okAsync({
                kind: "user",
                hits: preferences.map((text, index) => ({
                    preference: {
                        id: `preference-${index + 1}`,
                        seq: index + 1,
                        orgId: EVAL_ORG,
                        userId: EVAL_USER,
                        text,
                        source: "stated",
                        active: true,
                        author: { kind: "person", id: EVAL_USER },
                        at: "2026-12-01T09:00:00.000Z",
                    },
                    score: 1,
                })),
            }),
        readView: unused,
        readTurn: () =>
            okAsync({
                records: [
                    {
                        kind: "memory-card",
                        text: cardText.trim().length > 0 ? cardText : "[Analysis memory]\nNo adopted goal yet.",
                        cursor: 1,
                        seenEntryIds: [],
                    },
                ],
                cursor: 1,
            }),
    };
}

function userOf(evalCase: EvalCase): string {
    if (evalCase.user === undefined) throw new Error(`the case ${evalCase.id} has no user message`);
    return evalCase.user;
}

/**
 * The input of a turn. A chat turn gives the sanitized user message, or the items of a wake turn, then the context records that the harness adds
 * (`app/chat-turn.ts`); a report thread gets the preferences of the person, and no entry of the analysis memory. A planner and an analogical reasoner get their seed
 * alone, as `start_agent` gives it.
 */
export async function turnInputOf(
    evalCase: EvalCase,
    history: readonly LoopMessage[],
): Promise<LoopMessage[]> {
    const kind = evalCase.agent ?? "conversation";
    if (
        kind === "planner" ||
        kind === "planner-knowledge" ||
        kind === "analogy" ||
        kind === "sandbox"
    )
        return [{ role: "user", content: userOf(evalCase) }];
    if (kind === "runner") return [{ role: "user", content: runSeedOf(runOf(evalCase)) }, ...(evalCase.items ?? [])];
    const state = evalCase.state ?? {};
    const records = await contextRecordsFor(
        {
            threadId: "eval-thread",
            threadType: kind,
            analysisId: ANALYSIS_ID,
            userId: EVAL_USER,
            orgId: EVAL_ORG,
            userInput: evalCase.user ?? "",
            references: evalCase.references,
            projectMapContext: state.projectMap ?? evalProjectMap(),
            pinnedFindingsContext:
                state.pinnedFindings === undefined
                    ? undefined
                    : { text: [PINNED_FINDINGS_HEADER, ...state.pinnedFindings].join("\n"), analysisIds: [] },
            rosterContext: rosterOf(state.runningRuns ?? []),
            memory: memoryPortOf(state.memoryCard ?? "", state.preferences ?? []),
        },
        history,
    );
    return [...(evalCase.items ?? [sanitizedUserMessage(userOf(evalCase))]), ...records];
}

/**
 * The inbox of a case, with each message of the user sanitized as a chat turn takes it. The items that a call
 * released with {@link EvalCase.arrivals} join the next take.
 */
function inboxOf(evalCase: EvalCase, released: LoopMessage[]): LoopInbox | undefined {
    if (evalCase.inbox === undefined && evalCase.arrivals === undefined) return undefined;
    const byStep = Object.entries(evalCase.inbox ?? {}).map(([step, items]) => [
        step,
        items.map((item) => (typeof item === "string" ? sanitizedUserMessage(item) : item)),
    ]);
    const scripted = scriptedInbox(Object.fromEntries(byStep));
    return {
        take: async (boundary) => [...(await scripted.take(boundary)), ...released.splice(0)],
    };
}

/** The agent where the first call of each tool of `arrivals` releases its items into `released`. */
function withArrivals(
    agent: AgentDefinition,
    arrivals: EvalCase["arrivals"],
    released: LoopMessage[],
): AgentDefinition {
    if (arrivals === undefined) return agent;
    const pending = new Map(Object.entries(arrivals));
    const releasing = (tool: Tool): Tool => {
        if (!pending.has(tool.id)) return tool;
        return {
            ...tool,
            execute: async (input, ctx) => {
                const result = await tool.execute(input, ctx);
                released.push(...(pending.get(tool.id) ?? []));
                pending.delete(tool.id);
                return result;
            },
        };
    };
    return { ...agent, tools: agent.tools.map(releasing) };
}

/** The scripts of the case, with each script of {@link EvalCase.pendingTools} whose tool the agent holds. */
function scriptsOf(
    evalCase: EvalCase,
    agent: AgentDefinition,
): Readonly<Record<string, ToolScript>> {
    const held = new Set([...agent.tools, ...(agent.scriptTools ?? [])].map((tool) => tool.id));
    const pending = Object.entries(evalCase.pendingTools ?? {}).filter(([id]) => held.has(id));
    const scripts = { ...evalCase.tools, ...Object.fromEntries(pending) };
    return evalCase.run === undefined ? scripts : { ...scripts, read_file: withSummaryReads(evalCase.run, scripts.read_file) };
}

/** A logger that keeps each warning and each error, thus a trial can say why a follow-up gave nothing. */
function recordingLogger(records: string[]): Logger {
    const keep = (msg: string, fields?: Record<string, unknown>): void => {
        records.push(fields === undefined ? msg : `${msg} ${JSON.stringify(fields)}`);
    };
    const logger: Logger = {
        debug: () => {},
        info: () => {},
        warn: keep,
        error: keep,
        with: () => logger,
        named: () => logger,
        errorFields: defaultErrorFields,
    };
    return logger;
}

/** A store of the cut texts of tool results, for `read_tool_output`, that lives for one trial. */
function memoryToolOutputStore(): ToolOutputStore {
    const kept = new Map<string, KeptToolOutput>();
    return {
        put: (output) => {
            kept.set(`${output.analysisId}/${output.ref}`, output);
            return okAsync(undefined);
        },
        get: (analysisId, ref) => okAsync(kept.get(`${analysisId}/${ref}`) ?? null),
    };
}

/** The agent of a trial. A sandbox case gets its own tree, which the trial disposes of at its end. */
async function trialAgentOf(
    evalCase: EvalCase,
    agents: RunOptions["agents"],
    exposure: ToolExposure,
    exec: ExecMode,
    store: ToolOutputStore,
    record: ScriptToolCall[],
): Promise<{ readonly agent: AgentDefinition; readonly sandbox?: SandboxTrial }> {
    const kind = evalCase.agent ?? "conversation";
    const scripted = (agent: AgentDefinition): AgentDefinition => {
        const shown = exposed(agent, exposure);
        return withScriptedTools(shown, scriptsOf(evalCase, shown), record);
    };
    if (kind === "runner") {
        const { run, summaries } = runOf(evalCase);
        return { agent: scripted(await runnerAgent(run, summaries)) };
    }
    if (kind === "planner" || kind === "planner-knowledge") {
        const knowledge =
            kind === "planner-knowledge"
                ? { ...evalKnowledgeClient, ...evalCase.knowledge?.() }
                : undefined;
        return { agent: scripted(await plannerTrialAgent(evalCase.pool ?? [], knowledge, evalCase.templates?.())) };
    }
    if (kind !== "sandbox") return { agent: scripted(agents[kind]) };
    if (evalCase.sandbox === undefined)
        throw new Error(`the sandbox case ${evalCase.id} has no sandbox setup`);
    const sandbox = await openSandboxTrial(evalCase.sandbox, {
        toolOutputStore: store,
        label: evalCase.id,
        exec,
    });
    return {
        agent: sandbox.landDownloads(
            withSandboxScripts(exposed(sandbox.agent, exposure), scriptsOf(evalCase, sandbox.agent), record),
        ),
        sandbox,
    };
}

/** The input of the last submission that the profiler tool accepted. */
function acceptedSubmission(steps: readonly LoopStep[]): unknown {
    return steps
        .flatMap((step) => step.calls)
        .findLast(
            (call) =>
                call.toolName === "submit_profile" &&
                call.output?.outcome === "ok" &&
                parseUnknownRecord(call.output.value)?.["status"] === "accepted",
        )?.input;
}

async function orientationOf(sandbox: SandboxTrial | undefined, steps: readonly LoopStep[]): Promise<string | undefined> {
    const submission = acceptedSubmission(steps);
    return submission === undefined ? undefined : sandbox?.orientationOf?.(submission);
}

function profileAnswerChars(steps: readonly LoopStep[]): number | undefined {
    const submission = acceptedSubmission(steps);
    return submission === undefined ? undefined : JSON.stringify(submission).length;
}

/** Each output of the working directory with its size, as the step workflow gives them: a dataset is one output. */
async function outputFilesOf(sandbox: SandboxTrial): Promise<OutputFile[]> {
    const files = Object.entries(await sandbox.files()).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
    const { datasets } = await findDatasets(
        { root: "output", files: files.filter(({ path }) => path.startsWith("output/")) },
        async (probes, length) => probes.map(({ bytes }) => bytes.subarray(0, length)),
    );
    const members = new Set(datasets.flatMap((dataset) => dataset.members));
    return [
        ...files.filter((file) => !members.has(file)).map(({ path, bytes }) => ({ path, size: bytes.length })),
        ...datasets.map((dataset) => ({
            path: dataset.path,
            size: dataset.members.reduce((sum, { bytes }) => sum + bytes.length, 0),
            dataset: { kind: dataset.kind, members: dataset.members.length },
        })),
    ];
}

/** The request of the step workflow that describes the output files, over the files that the setup left in the step. */
async function describeOutputs(
    evalCase: EvalCase,
    sandbox: SandboxTrial,
    agent: AgentDefinition,
    transcript: readonly LoopMessage[],
    deps: {
        readonly provider: ChatProvider;
        readonly session: ReturnType<typeof makeSession>;
        readonly usage: AgentRunUsage;
        readonly usageRecorder: UsageRecorder;
        readonly store: ToolOutputStore;
        readonly logger: Logger;
        readonly signal: AbortSignal;
    },
): Promise<{ readonly described: DescribedFiles[]; readonly answerChars: number }> {
    if (sandbox.fileMetadata === undefined) throw new Error(`the agent of the case ${evalCase.id} describes no files`);
    const result = await generateFileMetadata({
        provider: deps.provider,
        session: deps.session,
        agent,
        cell: sandbox.fileMetadata,
        transcript,
        files: await outputFilesOf(sandbox),
        resourceId: ANALYSIS_ID,
        toolOutputStore: deps.store,
        usageRecorder: {
            record: (record) => {
                addChatUsage(deps.usage, record.usage);
                return deps.usageRecorder.record(record);
            },
        },
        logger: deps.logger,
        signal: deps.signal,
    });
    const described = result.notes.map(({ target, paths, note }) => ({
        paths,
        title: note.title,
        text: `${note.kind}: ${target.kind === "group" ? `${target.name}. ` : ""}${noteText(note)}`,
    }));
    const inputs = result.messages.flatMap((message) =>
        message.role !== "assistant" || typeof message.content === "string"
            ? []
            : message.content.flatMap((part) => (part.type === "tool-call" && part.toolName === SUBMIT_FILE_METADATA_TOOL_ID ? [part.input] : [])),
    );
    return { described, answerChars: inputs.reduce((sum: number, input) => sum + JSON.stringify(input).length, 0) };
}

export async function runTrial(
    evalCase: EvalCase,
    options: Pick<
        RunOptions,
        "agents" | "provider" | "sandboxProvider" | "trialTimeoutMs" | "exposure" | "exec"
    >,
): Promise<TrialResult> {
    const startedAt = Date.now();
    const history = evalCase.history ?? [];
    const store = memoryToolOutputStore();
    let sandbox: SandboxTrial | undefined;
    try {
        const record: ScriptToolCall[] = [];
        const built = await trialAgentOf(
            evalCase,
            options.agents,
            options.exposure ?? "base",
            options.exec ?? "scripted",
            store,
            record,
        );
        const released: LoopMessage[] = [];
        const agent = withArrivals(built.agent, evalCase.arrivals, released);
        sandbox = built.sandbox;
        const asks: TrialAsk[] = [];
        const decision = evalCase.approve ?? "approve";
        // A step agent declares the output tool of its file-metadata request from the first request, and the task
        // masks it; a blocker ends the step. Both as `sandbox-step.ts` runs the task.
        const stepRules =
            sandbox === undefined
                ? {}
                : {
                      policy: {
                          mask: maskExcept(
                              withRunScript(agent).tools.map((tool) => tool.id),
                              [SUBMIT_FILE_METADATA_TOOL_ID],
                          ),
                      },
                      toolOutputStore: store,
                  };
        // A script emits a `tool-started` frame for each of its calls, with the input, one level below its call.
        const scriptCalls = new Map<
            string,
            Array<{ tool: string; input: unknown; value?: unknown }>
        >();
        const emit: EmitFn = (event) => {
            if (
                event.type !== "tool-started" ||
                event.source.agentId !== RUN_SCRIPT_TOOL_ID ||
                event.source.invocationId === undefined
            )
                return;
            const calls = scriptCalls.get(event.source.invocationId) ?? [];
            calls.push({ tool: event.name, input: event.input });
            scriptCalls.set(event.source.invocationId, calls);
        };
        const stop = (steps: readonly LoopStep[]): boolean =>
            steps.length >= evalCase.maxSteps ||
            (sandbox !== undefined && blockerOf(steps) !== null);
        const servedModels: Record<string, number> = {};
        const usageRecorder: UsageRecorder = {
            record: ({ servedModelId = "unknown" }) => {
                servedModels[servedModelId] = (servedModels[servedModelId] ?? 0) + 1;
                return okAsync(undefined);
            },
        };
        const turnInput =
            sandbox?.seed === undefined
                ? await turnInputOf(evalCase, history)
                : [{ role: "user" as const, content: sandbox.seed }];
        // A summary-only case gives the transcript of the task as its history, thus the loop of the task does not run.
        // An observation case runs the pass of the observation log that a chat turn runs before its input joins.
        const observed =
            evalCase.observe === true
                ? await observeHistory(
                      agent,
                      history,
                      turnInput,
                      options.provider,
                      usageRecorder,
                      AbortSignal.timeout(Math.max(evalCase.timeoutMs ?? 0, options.trialTimeoutMs)),
                  )
                : undefined;
        const result =
            observed !== undefined
                ? observed
                : evalCase.summary === "only" || evalCase.describe === true
                  ? {
                        messages: [...turnInput, ...history],
                        steps: [] as LoopStep[],
                        finish: { reason: "stop", usage: undefined },
                    }
                  : await runLoop(
                        agent,
                        history,
                        makeSession({ scope: analysisScope }),
                        {
                            provider:
                                sandbox === undefined
                                    ? options.provider
                                    : (options.sandboxProvider ?? options.provider),
                            signal: AbortSignal.timeout(
                                Math.max(evalCase.timeoutMs ?? 0, options.trialTimeoutMs),
                            ),
                            emit,
                            usageRecorder,
                            turnInput,
                            inbox: inboxOf(evalCase, released),
                            stopWhen: stop,
                            approve: (request, call) => {
                                asks.push({ tool: call.toolName, command: request.command });
                                return Promise.resolve(
                                    decision === "approve"
                                        ? { kind: "approved" }
                                        : { kind: "denied" },
                                );
                            },
                            ...stepRules,
                        },
                    );
        // A trial that its time bound stopped measured the provider, not a decision. A stalled proxy stops each trial with no reply.
        if (result.finish.reason === "aborted")
            return {
                kind: "error",
                error: `the trial reached its time bound after ${result.steps.length} steps`,
            };
        const text = replyText(result.messages.slice(history.length));
        const summaryRecords: string[] = [];
        const summaryLogger = recordingLogger(summaryRecords);
        const summaryWanted =
            sandbox !== undefined && evalCase.summary !== undefined && evalCase.summary !== false;
        // The step workflow registers each file of the working directory.
        const artifacts = sandbox === undefined ? [] : Object.entries(await sandbox.files());
        const summarySession = makeSession({
            scope: analysisScope,
        });
        const summarySignal = AbortSignal.timeout(
            Math.max(evalCase.timeoutMs ?? 0, options.trialTimeoutMs),
        );
        // The step workflow asks for the file metadata first, and the summary continues after that exchange.
        const metadata =
            summaryWanted && sandbox?.fileMetadata !== undefined && artifacts.length > 0
                ? await generateFileMetadata({
                      provider: options.sandboxProvider ?? options.provider,
                      session: summarySession,
                      agent,
                      cell: sandbox.fileMetadata,
                      transcript: result.messages,
                      files: await outputFilesOf(sandbox),
                      resourceId: ANALYSIS_ID,
                      toolOutputStore: store,
                      usageRecorder,
                      logger: summaryLogger,
                      signal: summarySignal,
                  })
                : undefined;
        const followUpUsage: AgentRunUsage = {};
        const description =
            evalCase.describe === true && sandbox !== undefined
                ? await describeOutputs(evalCase, sandbox, agent, result.messages, {
                      provider: options.sandboxProvider ?? options.provider,
                      session: summarySession,
                      usage: followUpUsage,
                      usageRecorder,
                      store,
                      logger: summaryLogger,
                      signal: summarySignal,
                  })
                : undefined;
        const summary = summaryWanted
            ? await generateStepSummary({
                  provider: options.sandboxProvider ?? options.provider,
                  session: summarySession,
                  agent,
                  conversation: [...result.messages, ...(metadata?.messages ?? [])],
                  artifactPaths: artifacts.map(([path]) => path),
                  stepId: evalCase.sandbox?.stepId ?? "step",
                  agentId: agent.id,
                  runId: "run-001",
                  toolOutputStore: store,
                  usageRecorder,
                  logger: summaryLogger,
                  signal: summarySignal,
              })
            : undefined;
        // A frame of a nested call has no input. Each script tool records its input, in the order of the calls.
        const pending = [...record];
        for (const calls of scriptCalls.values()) {
            for (const [i, call] of calls.entries()) {
                if (call.input !== undefined) continue;
                const at = pending.findIndex((entry) => entry.tool === call.tool);
                if (at === -1) continue;
                calls[i] = {
                    tool: call.tool,
                    input: pending[at]?.input,
                    value: pending[at]?.value,
                };
                pending.splice(at, 1);
            }
        }
        const schemas = new Map(agent.tools.map((tool) => [tool.id, tool.inputSchema]));
        const trial = trialOf(result.steps, asks, text, result.finish.reason, {
            // The harness reads an object, an array, or a number that the model sent as a string. A grader reads the same value.
            inputOf: (toolName, raw) => {
                const schema = schemas.get(toolName);
                return schema === undefined || schema.safeParse(raw).success ? raw : recordedInputOf(schema, raw);
            },
            summary: summary?.markdown,
            resultLine: summary?.resultLine,
            summaryError: summaryRecords.length === 0 ? undefined : summaryRecords.join("; "),
            maxSteps: evalCase.maxSteps,
            files: await sandbox?.files(),
            unscripted: sandbox?.unscripted,
            scriptCalls,
            orientation: await orientationOf(sandbox, result.steps),
            described: description?.described,
        });
        const grade = evalCase.grade(trial);
        return {
            kind: "graded",
            ...grade,
            calls: trial.calls,
            asks,
            text,
            finishReason: trial.finishReason,
            stepFinishes: trial.stepFinishes,
            capped: trial.capped,
            files: trial.files === undefined ? undefined : Object.keys(trial.files),
            unscripted:
                trial.unscripted === undefined || trial.unscripted.length === 0
                    ? undefined
                    : [...trial.unscripted],
            summary: trial.summary,
            resultLine: trial.resultLine,
            summaryError: trial.summaryError,
            orientation: trial.orientation,
            described: trial.described,
            usage: evalCase.describe === true ? followUpUsage : result.finish.usage,
            servedModels,
            durationMs: Date.now() - startedAt,
            answerChars: description?.answerChars ?? profileAnswerChars(result.steps),
        };
    } catch (cause) {
        return {
            kind: "error",
            error: errorMessageOf(cause) ?? "the trial failed with no message",
        };
    } finally {
        await sandbox?.dispose();
    }
}

/** Run each case `trials` times. The results keep the order of the cases. */
export async function runCases(
    cases: readonly EvalCase[],
    options: RunOptions,
): Promise<Map<string, TrialResult[]>> {
    const results = new Map<string, TrialResult[]>(cases.map((evalCase) => [evalCase.id, []]));
    const tasks = cases.flatMap((evalCase) =>
        Array.from({ length: options.trials }, () => async (): Promise<void> => {
            const result = await runTrial(evalCase, options);
            results.get(evalCase.id)?.push(result);
            options.onTrial?.(evalCase, result);
        }),
    );
    await allWithConcurrency(tasks, options.concurrency);
    return results;
}
