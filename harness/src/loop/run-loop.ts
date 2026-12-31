/**
 * The agent loop: one conversation of one agent with a model and its tools.
 *
 * The AI SDK drives each request series with `streamText`. Inside a DBOS
 * workflow, `durableCalls` makes each model call a step, and the tool adapter
 * makes each tool call a step, thus a recovery replays each completed call
 * from its checkpoint. Outside a workflow, each call runs directly. The same
 * loop serves a chat turn, a workflow step, and a sub-agent.
 *
 * The loop keeps the transcript itself, and each request sends its view of
 * the transcript. This gives the loop the work that the SDK does not do: the
 * append-only record of each round, the round sink, the compaction, the
 * follow-up request, the salvage, the not-run answer of each unanswered call
 * at an exit, and the finish record.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { durableCalls } from "@dbos-inc/vercel-ai";
import {
    NoSuchToolError,
    streamText,
    wrapLanguageModel,
    type AssistantModelMessage,
    type ModelMessage,
    type LanguageModel,
    type StepResult,
    type ToolCallPart,
    type ToolResultPart,
    type LanguageModelMiddleware,
    type ToolSet,
    type UIMessageStreamWriter,
    type Experimental_DownloadFunction as DownloadFunction,
} from "ai";

import { forSubAgent, type AgentSession } from "../auth/types.js";
import { createNoopUsageRecorder } from "../billing/noop-usage-recorder.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import type { CompactionPart, ModelRefusal } from "../contracts/chat-parts.js";
import type { TokenUsageRollup } from "../contracts/usage.js";
import type { TurnFiles } from "../execution/turn-files.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { LogFields, Logger } from "../lib/logger.js";
import { toThrowable } from "../lib/result.js";
import { errorNameOf } from "../lib/thrown.js";
import {
    contextRecordOf,
    markInterruptedMessage,
    observationMarkerMessage,
    syntheticUserMessage,
    withRequestInputTokens,
    type CompactionTrigger,
} from "../memory/ai-sdk-message-storage.js";
import { conversationView, lastRequestInputTokens, unobservedOf } from "../memory/conversation-view.js";
import { countTokens } from "../memory/count-tokens.js";
import { answerUnansweredToolCalls, stoppedResult } from "../memory/tool-call-integrity.js";
import { aliasedToolName } from "./tool-name-repair.js";
import { distinctCallIdsMiddleware } from "./distinct-call-ids.js";
import type { AnsweredBy } from "../provenance/answered-by.js";
import { fallbackModelOf, isFallbackPart, recommendedModelOf } from "../providers/ai-sdk.js";
import { extractStatus, findProviderError } from "../providers/errors.js";
import { DEFAULT_PROMPT_CACHE, withPromptCacheBreakpoint, withSystemPromptBreakpoint } from "../providers/prompt-cache.js";
import type { BoundModel, ChatProvider, PromptCachePolicy, ProviderOptions, ReasoningPolicy } from "../providers/types.js";
import type { AskRequest } from "../tools/approval/contract.js";
import { accountingMiddleware, rollupMiddleware } from "./accounting.js";
import { readReplyModelsMiddleware, recordReplyModelsMiddleware } from "./reply-models.js";
import { createCallPolicy, type CallPolicy, type CallPolicyState, type ToolMask } from "./call-policy.js";
import { createRunScriptTool } from "../tools/script/run-script.js";
import { LOG_MAX_TOKENS, OBSERVE_MIN_TOKENS, REFLECT_AT_TOKENS, type CompactionPolicy } from "./compaction.js";
import { observerRequest, reflectorRequest } from "../prompts/observation.js";
import { appendObservations, boundLog, observationChunks, observationTokens, passAgent } from "./observation.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { addChatUsage, hasReportedUsage, recordAgentRun, recordModelRefusal, type AgentRunUsage } from "./metrics.js";
import {
    adaptTools,
    cutReply,
    deniedReason,
    foldCallRecords,
    hostErrorOf,
    isFatalToolError,
    modelViewOf,
    recordedInputOf,
    ToolCallOutputSchema,
    viewInputValue,
    type SettledStep,
    type ToolCallOutput,
    type ToolRunContext,
} from "./tool-adapter.js";
import { computeDetail, type ToolCallDetail } from "./tool-detail.js";
import { READ_TOOL_OUTPUT_TOOL_ID, type ToolOutputStore } from "./tool-output.js";
import { textToolValue } from "./tool-value.js";
import type { ToolCallValue } from "../contracts/chat-events.js";
import type { AgentDefinition, EmitFn, EventSource, LoopMessage } from "./types.js";
import { INTERRUPT_MEDIA_TYPE, interruptLengthOf, PREEMPT_PART_KIND, preemptedMessagesOf, preemptedMiddleware } from "./preempt.js";
import { AccessRefused, fatalHostFailureOf, type HostFailure } from "../catalog/sign-in.js";

export type AgentFinish = {
    /**
     * The stop reason: the finish reason of the last reply, `aborted`, `max_iterations` at the step cap, or
     * `denied` after a denial of the user. A word outside the modeled union stays as the provider sent it.
     */
    readonly reason: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other" | "aborted" | "max_iterations" | "denied" | (string & {});
    /** The word of the endpoint for the stop, when the provider captured one. */
    readonly rawFinishReason?: string;
    readonly cappedOut: boolean;
    /** What the model calls of this run reported. Absent when no call reported anything — never an all-zero figure. */
    readonly usage?: AgentRunUsage;
    /**
     * The whole turn's total, every descendant loop included. Present only on
     * the loop that created the turn accumulator — the run whose options
     * carried none, which is by construction the turn's root.
     */
    readonly turnUsage?: AgentRunUsage;
};

/** One tool call of a completed request, in the order that the model made the calls. */
export type LoopToolCall = {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input: unknown;
    /** The output of a call that ran. Absent for a refused call and for an input that did not parse. */
    readonly output?: ToolCallOutput;
    /** The policy of the run refused the call, thus it did not run. */
    readonly refused: boolean;
    /** The call has a result in the conversation. */
    readonly answered: boolean;
};

/** One completed model request of a run, and the tool calls of its reply. */
export type LoopStep = {
    readonly finishReason: string;
    readonly rawFinishReason?: string;
    readonly calls: readonly LoopToolCall[];
};

export type LoopResult = {
    readonly messages: LoopMessage[];
    readonly finish: AgentFinish;
    /** Each completed request of the run, in order. A selector reads the outcome of a run from them. */
    readonly steps: readonly LoopStep[];
    /** The provider of the last request: the provider of the options, or the provider of a model that a fallback moved the run to. */
    readonly provider: ChatProvider;
    /** The model that the run asked first. Absent when it made no request. */
    readonly askedModel?: string;
};

/** A request that the provider refused for its content: the HTTP status and the text of the provider error. */
export type RequestRefusal = {
    readonly status: number;
    readonly message: string;
};

/** The messages that the loop appended after the last call of the round sink. */
export type AgentRound = {
    readonly messages: readonly LoopMessage[];
};

/** The decision of the user on the approval of one call. */
export type ApprovalDecision = { readonly kind: "approved" } | { readonly kind: "denied"; readonly feedback?: string };

/** The reason of a call that asks for approval in a loop where no surface can answer. */
const NO_APPROVER_REASON = "This action needs the approval of the user, and no one can answer here. Thus it did not run.";

/**
 * The messages that reached the run while it ran, for example a message of the user during a tool call. `step` is the
 * index of the request that the messages go into, counted from 0 over the requests of the run. A take for a step that
 * gave messages before does not happen again in the run, thus a live take keys its own record by the step.
 */
export type LoopInbox = {
    take(boundary: { readonly step: number }): Promise<readonly LoopMessage[]>;
    /**
     * Receives the messages that a preempt took inside the step of a model call, before the parts of the request
     * that holds them. A replay of the step gives them again.
     */
    adopt?(messages: readonly LoopMessage[]): void | Promise<void>;
    /**
     * Receives the length of the text that an interrupt removed from the reply in flight. The durable stream of the
     * turn holds the marker already, thus this reaches only the display of the turn. A replay of the step gives it again.
     */
    superseded?(length: number): void | Promise<void>;
};

export type LoopOptions = {
    readonly provider: ChatProvider;
    readonly signal: AbortSignal;
    readonly emit: EmitFn;
    /**
     * Receives each text delta of the reply in the order of the stream. It makes each model call of the loop live. A
     * durable loop also gets the text of a partial reply that a replay took from its record.
     */
    readonly onText?: (text: string) => void | Promise<void>;
    /**
     * The round sink. The loop awaits it before each model request, at each exit, and before a throw.
     * A durable loop passes no sink, because DBOS replays the loop body.
     */
    readonly onRound?: (round: AgentRound) => Promise<void>;
    /**
     * The compaction policy. Each request then sends the view of the transcript, and the loop runs a pass of the
     * observation log at a cold turn start and before a task request that passes the hard cap. A durable loop calls
     * `recordsAfter` in the body of its workflow, outside a step: a replay reads the database again, and the model
     * step that read the records replays from its checkpoint.
     */
    readonly compaction?: CompactionPolicy;
    /**
     * The messages that open the turn of a chat thread: the user message and its context records. The loop appends
     * them after the turn-start pass, thus the conversation holds each message in the order that it was sent.
     * Absent: `initial` holds the whole conversation.
     */
    readonly turnInput?: readonly LoopMessage[];
    /**
     * The decision of the user on a call whose tool asks for approval. The loop asks before the call runs, after the
     * call policy. Absent: no surface can answer, and the loop denies each such call.
     */
    readonly approve?: (request: AskRequest, call: { readonly toolCallId: string; readonly toolName: string }) => Promise<ApprovalDecision>;
    /**
     * A denial of the user gives the call a denied result, and the loop asks the model again. Absent: the denial ends
     * the run with the finish reason `denied`, and the loop makes no request after it.
     */
    readonly continuesAfterDenial?: boolean;
    /** The mask of the task, the budget, and the guard of the run. A refused call does not run. */
    readonly policy?: CallPolicy;
    /** Ends the run when its outcome is final, for example a blocker of a step agent. The finish reason is `stop`. */
    readonly stopWhen?: (steps: readonly LoopStep[]) => boolean;
    /** An early cap: the run ends as if it reached its step cap, for example after the refusal limit of a guard. */
    readonly capWhen?: () => boolean;
    /**
     * Prompt-cache policy for every model call of this run. Defaults to `DEFAULT_PROMPT_CACHE` (5m) — an agent
     * loop always re-sends its prefix, so it breaks even by the second request. A host whose endpoint ignores
     * or charges badly for cache directives passes `"off"`.
     */
    readonly promptCache?: PromptCachePolicy;
    /**
     * The reasoning effort for each model call of this run. Anthropic discards its message cache when the
     * top-level effort changes, so the run sends the same value, or none, throughout.
     */
    readonly reasoning?: ReasoningPolicy;
    readonly logger?: Logger;
    /** Per-call usage accounting. Omitted falls back to the no-op recorder. */
    readonly usageRecorder?: UsageRecorder;
    /** Keeps the text of each cut tool result. A run with no store cuts, and it keeps nothing. */
    readonly toolOutputStore?: ToolOutputStore;
    /** Keeps the files that the calls of a turn read, for the provenance log. A step gives none, because its collector has its reads. */
    readonly turnFiles?: TurnFiles;
    /**
     * The turn's usage accumulator, supplied by whatever ran this loop as part of a larger turn (a
     * sub-agent-running tool passes `ctx.turnUsage`). A run that receives none creates its own and is
     * therefore the turn's root: it alone reports `turnUsage` on its finish.
     */
    readonly turnUsage?: AgentRunUsage;
    /**
     * The durable stream that each model call of the run writes its text to, from inside its step. A loop
     * outside a workflow writes nothing, and `onText` gives its text.
     */
    readonly chatStream?: string;
    /** Receives the chunks that each tool step writes through the tool writer of the library, on a replay too. */
    readonly toolWriter?: UIMessageStreamWriter;
    /** Model middleware inside the step of each model call, thus a replay of a recorded call does not run it. */
    readonly modelMiddleware?: readonly LanguageModelMiddleware[];
    /**
     * The id of the tool call this loop runs inside, supplied by a sub-agent-running tool from its
     * `ctx.invocationId`. It separates two dispatches of the same sub-agent in one round in the usage record
     * key. The data profile gives the workflow id of its attempt, because each profile runs under the same
     * constant frame.
     */
    readonly invocationId?: string;
    /**
     * Waits out a failed request whose cause a person or time can repair, and gives how the wait ended: the deadline
     * of a retry, a resume, or a stop. `undefined`: the failure does not pause, and the loop throws it. The body of a
     * workflow gives the pause of its work. A loop with no pause throws each failure.
     */
    readonly pause?: (failure: unknown, attempt: number, signal: AbortSignal) => Promise<"retry" | "resume" | "abort" | undefined>;
    /**
     * Receives the id of each model that a fallback moved the run to. The loop waits for it before the next request.
     * A chat turn pins its thread to the model here.
     */
    readonly onModelChange?: (modelId: string) => Promise<void>;
    /** The model that the work started with, for a run that continues it on a fallback model. Absent: the model of `provider`. */
    readonly askedModel?: string;
    /** Receives the models that wrote a reply, in order, inside the step of its model call. The end of the reply waits for it. */
    readonly recordModels?: (models: readonly AnsweredBy[]) => Promise<void>;
    /**
     * The loop takes the inbox before each request and one more time after a final text. The messages go after the
     * results of the tool calls. A final text with taken messages gets one more request. A follow-up takes nothing.
     */
    readonly inbox?: LoopInbox;
    /** The background calls of the turn. A message of the user moves each running call of a promotable tool there. */
    readonly background?: ToolRunContext["background"];
};

/** The harness request after a reply that a failed request cut. The model reads its partial reply, and continues it. */
export const CONTINUE_REQUEST = "[The model request failed during your reply above. Continue the reply from where it stopped.]";

/** The harness request after a reply that the model provider declined. The fallback model reads the partial reply, and continues it. */
export const CONTINUE_DECLINED_REQUEST = "[The model provider stopped your reply above. Continue the reply from where it stopped.]";

/** The harness request after a reply that stopped at the output limit of the model. */
export const CONTINUE_LENGTH_REQUEST =
    "[Your reply above stopped at the output limit. Continue the reply from where it stopped, and keep your reasoning short.]";

/** A run that receives no turn accumulator is the turn's root. See `LoopOptions.turnUsage`. */
export const isTurnRoot = (opts: Pick<LoopOptions, "turnUsage">): boolean => opts.turnUsage === undefined;

/** The name of the durable step of each model call. It holds no model id, thus a change of the model never breaks a replay. */
function modelStepName(agentId: string): string {
    return `${agentId}.model`;
}

/**
 * The patch of the step that records the partial reply of a failed live call. A workflow that paused before the
 * step existed replays its recorded operations without it.
 */
const PARTIAL_REPLY_PATCH = "model-partial-reply";

/** The name of the durable step that records the partial reply of a failed live call. */
function partialStepName(agentId: string): string {
    return `${modelStepName(agentId)}.partial`;
}

/** The text of the reply in a partial reply, or an empty text. */
function partialReplyText(partial: readonly LoopMessage[]): string {
    const reply = partial[0];
    if (reply?.role !== "assistant") return "";
    if (typeof reply.content === "string") return reply.content;
    return reply.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The change of the body after which a sub-agent call waits for the message of its child. */
export const SUB_AGENT_REPLY_PATCH = "sub-agent-reply";

/** The change of the body after which the loop renames a call whose id an earlier call has, thus the names of the steps change. */
export const DISTINCT_CALL_IDS_PATCH = "distinct-call-ids";

/** Run an agent over `initial` until its reply ends the run. */
export async function runLoop(agent: AgentDefinition, initial: readonly LoopMessage[], session: AgentSession, opts: LoopOptions): Promise<LoopResult> {
    const conversation = openConversation(agent, initial, session, opts, agent.id);
    return conversation.guard(async () => {
        if (opts.turnInput !== undefined) {
            const ended = await conversation.startTurn(opts.turnInput);
            if (ended !== undefined) return ended;
        }
        return conversation.run({ mask: opts.policy?.mask, maxRequests: agent.maxIterations, checksBudget: true });
    });
}

/** One harness request that continues a finished conversation. */
export type FollowUpRequest = {
    /** Appended as a synthetic user message, thus it opens no turn in a stored thread. */
    readonly text: string;
    /** The tools that can run. The request still declares every tool of the agent. */
    readonly mask: ToolMask;
    readonly maxRequests: number;
    /**
     * When set, metrics and token counts are attributed to this id instead of
     * `agent.id`, through `forSubAgent`. Omitted, both stay the agent's own.
     */
    readonly accountingAgentId?: string;
    /** A `provider` error with the status `400` or `413` ends the request with the finish reason `error`, and no throw. */
    readonly endOnRequestRefusal?: boolean;
    /** Ends the requests when the steps of this follow-up hold a final outcome. The stop condition of the run does not apply here. */
    readonly stopWhen?: (steps: readonly LoopStep[]) => boolean;
};

export type FollowUpResult = LoopResult & {
    /** The refusal that ended a request with `endOnRequestRefusal`. */
    readonly refusal?: RequestRefusal;
};

/**
 * Continue a finished conversation with one harness request. `agent` and `opts`
 * must match the conversation's own, since each request extends its cached
 * prefix. `conversation` itself is never changed. The result holds only the new
 * messages, starting with the request.
 */
export async function continueLoop(
    agent: AgentDefinition,
    conversation: readonly LoopMessage[],
    request: FollowUpRequest,
    session: AgentSession,
    opts: LoopOptions,
): Promise<FollowUpResult> {
    const accountingAgentId = request.accountingAgentId;
    const runSession = accountingAgentId === undefined ? session : forSubAgent(session, accountingAgentId);
    const {
        onRound: _onRound,
        compaction: _compaction,
        turnInput: _turnInput,
        stopWhen: _stopWhen,
        capWhen: _capWhen,
        inbox: _inbox,
        background: _background,
        ...followUp
    } = opts;
    const open = openConversation(agent, conversation, runSession, { ...followUp, stopWhen: request.stopWhen }, accountingAgentId ?? agent.id);
    const result = await open.guard(() =>
        open.run({
            mask: request.mask,
            maxRequests: request.maxRequests,
            requestText: request.text,
            endsOnRequestRefusal: request.endOnRequestRefusal === true,
        }),
    );
    return { ...result, messages: result.messages.slice(conversation.length) };
}

/** Default salvage budget: one submit plus a fix of a refused submission or two. */
export const DEFAULT_SALVAGE_REQUESTS = 3;

/** How to salvage a run that ended with no outcome. */
export type TerminalSalvage = {
    /** The tools that can run in the salvage request. Each one must be a declared tool of the agent. */
    readonly tools: readonly string[];
    /** Opens the salvage request as a synthetic user message. */
    readonly nudge: string;
    /** The cap of salvage requests. Defaults to {@link DEFAULT_SALVAGE_REQUESTS}. */
    readonly maxRequests?: number;
    /** Ends the salvage requests when their steps hold a final outcome, for example an accepted submission. */
    readonly stopWhen?: (steps: readonly LoopStep[]) => boolean;
    /** Whether the recorded steps hold the outcome of the agent. */
    readonly hasOutcome: (steps: readonly LoopStep[]) => boolean;
};

/**
 * What a salvage request was and how it went — present only when one ran. The first finish is the
 * diagnosis of why a salvage was needed: a run that capped out spent its budget, and a run that ended
 * on prose gave up early.
 */
export type SalvageRecord = {
    readonly firstFinish: AgentFinish;
    readonly finish: AgentFinish;
};

export type SalvagedResult = LoopResult & {
    /** Null when the first run reached its outcome and no salvage ran. */
    readonly salvage: SalvageRecord | null;
};

/**
 * Run an agent that has an outcome, and send one salvage request when the run
 * ends with none and was not aborted. The salvage request lets only the
 * terminal tools of the agent run. A salvaged result carries both runs'
 * messages and steps and the summed rollups, with the finish of the salvage.
 */
export async function runWithSalvage(
    agent: AgentDefinition,
    initial: readonly LoopMessage[],
    session: AgentSession,
    opts: LoopOptions,
    salvage: TerminalSalvage,
): Promise<SalvagedResult> {
    const undeclared = salvage.tools.find((id) => !agent.tools.some((tool) => tool.id === id));
    if (undeclared !== undefined) {
        throw new Error(`The terminal tool "${undeclared}" is not a declared tool of the agent "${agent.id}", thus the salvage mask cannot let it run.`);
    }
    const first = await runLoop(agent, initial, session, opts);
    if (salvage.hasOutcome(first.steps) || first.finish.reason === "aborted" || opts.signal.aborted) return { ...first, salvage: null };

    const maxRequests = salvage.maxRequests ?? DEFAULT_SALVAGE_REQUESTS;
    (opts.logger ?? createNoopLogger()).named("loop").warn("salvaging a run that ended with no outcome", {
        agentId: agent.id,
        callPath: session.provenance.callPath,
        firstFinishReason: first.finish.reason,
        firstCappedOut: first.finish.cappedOut,
        salvageTools: salvage.tools,
        salvageMaxRequests: maxRequests,
    });
    const salvaged = await continueLoop(
        agent,
        first.messages,
        { text: salvage.nudge, mask: { allow: salvage.tools }, maxRequests, stopWhen: salvage.stopWhen },
        session,
        {
            ...opts,
            provider: first.provider,
            askedModel: first.askedModel,
        },
    );
    return {
        messages: [...first.messages, ...salvaged.messages],
        steps: [...first.steps, ...salvaged.steps],
        provider: salvaged.provider,
        askedModel: first.askedModel,
        finish: {
            ...salvaged.finish,
            ...sumUsage("usage", first.finish, salvaged.finish),
            ...sumUsage("turnUsage", first.finish, salvaged.finish),
        },
        salvage: { firstFinish: first.finish, finish: salvaged.finish },
    };
}

function sumUsage(field: "usage" | "turnUsage", first: AgentFinish, second: AgentFinish): Pick<AgentFinish, "usage" | "turnUsage"> {
    const a = first[field];
    const b = second[field];
    if (a === undefined && b === undefined) return {};
    const total: AgentRunUsage = {};
    addChatUsage(total, a);
    addChatUsage(total, b);
    return { [field]: total };
}

export function finalText(messages: readonly LoopMessage[]): string {
    const last = messages.at(-1);
    if (last === undefined || last.role !== "assistant") return "";
    if (typeof last.content === "string") return last.content;
    return last.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
}

/** One series of model requests under one mask: the task of a run, or a follow-up request. */
type RequestSeries = {
    readonly mask: ToolMask | undefined;
    readonly maxRequests: number;
    /** A harness request that the series appends, as a synthetic user message, before its first request. */
    readonly requestText?: string;
    /** The loop runs a pass before a request of the series whose view passes the hard cap of the policy. */
    readonly checksBudget?: boolean;
    /** A refusal of a request, a `provider` error with the status `400` or `413`, ends the series with no new message. */
    readonly endsOnRequestRefusal?: boolean;
};

/** The reply of one request of a pass, and the end of a pass: the text, an abort, or no text with the reason. */
type PassReply =
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "aborted" }
    | { readonly kind: "none"; readonly reason: string; readonly refusal?: RequestRefusal; readonly error?: LogFields };

/** A series whose request failed, with the reply that the failed request streamed before the failure. */
type SeriesFailure = { readonly kind: "failed"; readonly failure: unknown; readonly partial: LoopMessage[] };

/** How a series ended, short of a throw. */
type SeriesEnd =
    | { readonly kind: "reply"; readonly finishReason: string; readonly rawFinishReason?: string }
    | { readonly kind: "capped" }
    | { readonly kind: "early-cap" }
    | { readonly kind: "stopped" }
    | { readonly kind: "denied" }
    | { readonly kind: "aborted" }
    | { readonly kind: "refused"; readonly refusal: RequestRefusal }
    /** The provider declined the last request, and the model can answer it. `continued`: the conversation holds the text of the declined reply. */
    | { readonly kind: "declined"; readonly model: string; readonly continued: boolean; readonly rawFinishReason?: string };

/** How a run of series ended: `series` answers a decline again on the fallback model, thus no run ends with one. */
type RunEnd = Exclude<SeriesEnd, { readonly kind: "declined" }>;

/** The model of a run. A fallback moves the run to another model, and each later request goes to it. */
type ModelRoute = {
    current(): ChatProvider;
    /** The model that the run started with. `modelId` is the model of the request that asks. */
    asked(modelId: string): string;
    /** The provider of a model that the run can move to: another model that the current provider can give. */
    providerFor(modelId: string): ChatProvider | undefined;
    moveTo(modelId: string): Promise<void>;
};

/** The facts of one series that a request of the series reads. */
type SeriesTarget = {
    /** The conversation that the series extends, in place. */
    readonly messages: LoopMessage[];
    readonly session: AgentSession;
    readonly metricAgentId: string;
    /** The rollups that the usage of each call folds into. */
    readonly rollups: readonly AgentRunUsage[];
    /** The view of the conversation that a request sends. */
    readonly viewOf: (messages: readonly LoopMessage[]) => LoopMessage[];
    /** Runs before each request: the round sink and the pass of the observation log. */
    readonly beforeRequest?: () => Promise<void>;
    /** Receives each text delta of the reply. */
    readonly onText?: (text: string) => void | Promise<void>;
    /** The durable stream that the text of the reply goes to. */
    readonly textStream?: string;
    /** Each step of the run so far, which a stop condition reads. */
    readonly steps: LoopStep[];
    /** The ids of the calls of each declined reply. No message holds such a call, but a reader of the events got it. */
    readonly declinedCallIds: Set<string>;
    readonly stopWhen?: (steps: readonly LoopStep[]) => boolean;
    readonly capWhen?: () => boolean;
};

type Conversation = {
    /** Run a pass before the input of the turn joins, at a cold start or past the hard cap. The result of the run when an abort ends the pass. */
    startTurn(input: readonly LoopMessage[]): Promise<LoopResult | undefined>;
    /** Run one series to the end of the run. */
    run(series: RequestSeries): Promise<FollowUpResult>;
    /** Give the open round to the sink before a throw leaves the run. */
    guard<T>(body: () => Promise<T>): Promise<T>;
};

/**
 * The agent with the `run_script` tool over its script tools, after its own tools. The tool is a pure function of
 * the script tools, thus each request of a conversation declares the same tool, and the prompt cache holds.
 */
export function withRunScript(agent: AgentDefinition, logger?: Logger, turnFiles?: TurnFiles): AgentDefinition {
    const scriptTools = agent.scriptTools ?? [];
    if (scriptTools.length === 0) return agent;
    const asking = scriptTools.find((tool) => tool.approval !== undefined || tool.startsWorkflow === true);
    if (asking !== undefined) throw new Error(`the script tool ${asking.id} of agent ${agent.id} asks an approval or starts a workflow`);
    const ownStep = scriptTools.find((tool) => tool.ownStep === true);
    if (ownStep !== undefined) throw new Error(`the script tool ${ownStep.id} of agent ${agent.id} must run as its own durable step`);
    const quiet = scriptTools.find((tool) => tool.quiet === true);
    if (quiet !== undefined) throw new Error(`the script tool ${quiet.id} of agent ${agent.id} is quiet, but a script shows each of its calls`);
    return {
        ...agent,
        tools: [
            ...agent.tools,
            createRunScriptTool(scriptTools, agent.scriptRuntime, {
                scratch: agent.scriptScratch,
                refuseScript: agent.refuseScript,
                logger,
                isFatal: isFatalToolError,
                turnFiles,
            }),
        ],
    };
}

/**
 * Open the loop over one conversation. `metricAgentId` is the id that usage
 * and run metrics count under, which is not always `agent.id`.
 */
function openConversation(
    declared: AgentDefinition,
    initial: readonly LoopMessage[],
    session: AgentSession,
    opts: LoopOptions,
    metricAgentId: string,
): Conversation {
    const agent = withRunScript(declared, opts.logger, opts.turnFiles);
    const { provider, emit } = opts;
    if (agent.tools.length > 0 && !provider.capabilities.toolCalling) {
        throw new Error(`Provider/model cannot run tool-required agent "${agent.id}"`);
    }

    const messages: LoopMessage[] = [...initial];
    // The loop never changes a message before `givenCount`, because the sink can hold it already.
    let givenCount = initial.length;
    // Stays true when the sink rejects, thus the throw path does not call the sink again.
    let sinkPending = false;
    const giveRound = async (): Promise<void> => {
        if (opts.onRound === undefined || messages.length === givenCount) return;
        sinkPending = true;
        await opts.onRound({ messages: messages.slice(givenCount) });
        sinkPending = false;
        givenCount = messages.length;
    };

    const log = (opts.logger ?? createNoopLogger()).named("loop").with({ agentId: session.provenance.agentId, callPath: session.provenance.callPath });
    const policy = opts.compaction;
    const viewOptions = { keepFirstTurn: policy?.keepFirstTurn === true };
    const viewOf = (from: readonly LoopMessage[]): LoopMessage[] => (policy === undefined ? [...from] : conversationView(from, viewOptions).messages);

    // A run handed no accumulator is the turn's root: it creates the one every
    // descendant loop folds into, and it is the only loop entitled to report a
    // turn total. Descendants receive the root's object and mutate it in place.
    const turnUsage: AgentRunUsage = opts.turnUsage ?? {};
    const turnRoot = isTurnRoot(opts);
    const usage: AgentRunUsage = {};
    const steps: LoopStep[] = [];
    const declinedCallIds = new Set<string>();
    const calls = createCallPolicy(opts.policy ?? {});

    let passesStopped = false;
    // The first request after a marker shows if the pass brought the conversation under the hard cap.
    let observedLast = false;

    let runProvider = provider;
    let askedModel = opts.askedModel;
    const route: ModelRoute = {
        current: () => runProvider,
        asked: (modelId) => (askedModel ??= modelId),
        providerFor: (modelId) => {
            const next = runProvider.withModel?.(modelId);
            return next === runProvider ? undefined : next;
        },
        moveTo: async (modelId) => {
            const next = route.providerFor(modelId);
            if (next === undefined) return;
            runProvider = next;
            log.warn("run moved to a fallback model", { model: modelId });
            await opts.onModelChange?.(modelId);
        },
    };

    /**
     * Run one series, and wait out a failure that pauses. After the wait, the series runs again with the requests
     * that it did not use. A partial reply of the failed request stays as an interrupted reply, and one harness
     * request asks the model to continue it. A failure with no partial reply changes no message, thus the next
     * request sends the same view.
     */
    const series = async (target: SeriesTarget, spec: RequestSeries): Promise<RunEnd> => {
        let current = spec;
        let attempt = 0;
        // The last request of the series was the continuation of a reply at the output limit.
        let continuedLength = false;
        for (;;) {
            const stepsBefore = target.steps.length;
            const messagesBefore = target.messages.length;
            const ended = await runSeries(agent, opts, calls, log, target, current, route);
            if (ended.kind === "reply" && ended.finishReason === "length") {
                const used = target.steps.length - stepsBefore;
                const left = current.maxRequests - used;
                if (left <= 0 || opts.signal.aborted || (continuedLength && used === 1)) return ended;
                log.warn("a reply stopped at the output limit, thus the loop continues it", { iterations: target.steps.length });
                // A call that the limit cut never ran, and the continuation request must not leave it open.
                answerUnansweredToolCalls(target.messages, messagesBefore);
                continuedLength = true;
                current = { ...current, maxRequests: left, requestText: CONTINUE_LENGTH_REQUEST };
                continue;
            }
            continuedLength = false;
            if (ended.kind === "declined") {
                const left = current.maxRequests - (target.steps.length - stepsBefore);
                if (left <= 0) return { kind: "reply", finishReason: "content-filter", rawFinishReason: ended.rawFinishReason };
                await route.moveTo(ended.model);
                current = { ...current, maxRequests: left, requestText: ended.continued ? CONTINUE_DECLINED_REQUEST : undefined };
                continue;
            }
            if (ended.kind !== "failed") return ended;
            const used = target.steps.length - stepsBefore;
            // A request that completed ends the outage, thus the timer of the next pause starts again.
            if (used > 0) attempt = 0;
            const pauseEnd = opts.pause === undefined ? undefined : await opts.pause(ended.failure, attempt, opts.signal);
            if (pauseEnd === undefined) throw toThrowable(ended.failure);
            const [reply, ...results] = ended.partial;
            if (reply !== undefined) {
                const from = target.messages.length;
                target.messages.push(markInterruptedMessage(reply), ...results);
                answerUnansweredToolCalls(target.messages, from);
            }
            if (pauseEnd === "abort") return { kind: "aborted" };
            attempt = pauseEnd === "retry" ? attempt + 1 : 0;
            current = { ...current, maxRequests: current.maxRequests - used, requestText: reply === undefined ? undefined : CONTINUE_REQUEST };
        }
    };

    const finishUsage = (): Pick<AgentFinish, "usage" | "turnUsage"> => {
        const rollups: { usage?: TokenUsageRollup; turnUsage?: TokenUsageRollup } = {};
        if (hasReportedUsage(usage)) rollups.usage = { ...usage };
        if (turnRoot && hasReportedUsage(turnUsage)) rollups.turnUsage = { ...turnUsage };
        return rollups;
    };

    /**
     * Settle the transcript on the way out. A reply can carry a complete tool
     * call beside any finish reason, and a call this run never ran gets a
     * not-run result instead of being executed or dropped: every tool call
     * needs a result, or the provider refuses the transcript on the next turn.
     * The fix only appends. It never edits or removes a message.
     */
    const settleTranscript = (): void => {
        const answered = answerUnansweredToolCalls(messages, initial.length);
        if (answered.length === 0) return;
        log.warn("unanswered tool calls answered at run exit", { toolCallIds: answered.map((d) => d.toolCallId), tools: answered.map((d) => d.toolName) });
    };

    const end = async (seriesEnd: RunEnd): Promise<FollowUpResult> => {
        settleTranscript();
        const toolCalls = steps.reduce((n, step) => n + step.calls.length, 0);
        const toolErrors = steps.reduce(
            (n, step) => n + step.calls.filter((call) => call.refused || (call.output !== undefined && call.output.outcome !== "ok")).length,
            0,
        );
        const finish = finishOf(seriesEnd, finishUsage());
        recordAgentRun({ agentId: metricAgentId, iterations: steps.length, cappedOut: finish.cappedOut });
        const level = finish.cappedOut || finish.reason === "denied" || seriesEnd.kind === "refused" ? "warn" : "info";
        log[level]("run finished", { iterations: steps.length, reason: finish.reason, cappedOut: finish.cappedOut, toolCalls, toolErrors, usage });
        await giveRound();
        return { messages, finish, steps, provider: runProvider, askedModel, refusal: seriesEnd.kind === "refused" ? seriesEnd.refusal : undefined };
    };

    const mainTarget = (beforeRequest: (() => Promise<void>) | undefined): SeriesTarget => ({
        messages,
        session,
        metricAgentId,
        rollups: [usage, turnUsage],
        viewOf,
        beforeRequest,
        onText: opts.onText,
        textStream: opts.chatStream,
        steps,
        declinedCallIds,
        stopWhen: opts.stopWhen,
        capWhen: opts.capWhen,
    });

    /** One request of a pass on the observer model: its text, or why it gave none. */
    const passRequest = async (active: CompactionPolicy, definition: AgentDefinition, text: string): Promise<PassReply> => {
        let result: FollowUpResult;
        try {
            result = await continueLoop(
                definition,
                [],
                { text, mask: "none", maxRequests: 1, accountingAgentId: definition.id, endOnRequestRefusal: true },
                session,
                {
                    provider: active.observer.provider,
                    signal: opts.signal,
                    emit: () => undefined,
                    logger: opts.logger,
                    usageRecorder: opts.usageRecorder,
                    turnUsage,
                    pause: opts.pause,
                    modelMiddleware: active.middleware,
                    promptCache: "off",
                    invocationId: opts.invocationId,
                },
            );
        } catch (err) {
            if (opts.signal.aborted && !isWorkflowCancellation(err)) return { kind: "aborted" };
            // Only a failure of the provider that does not pause ends the pass and not the turn, for example a model
            // that the endpoint does not serve. Each other error, a failure of DBOS included, leaves the run.
            if (findProviderError(err) === undefined) throw err;
            return { kind: "none", reason: "the request failed", error: log.errorFields(err) };
        }
        if (result.finish.reason === "aborted" || opts.signal.aborted) return { kind: "aborted" };
        const reply = result.finish.reason === "stop" ? finalText(result.messages).trim() : "";
        // The request writes each `<` as its escape, and the log keeps the `<` that the model meant.
        if (reply.length > 0) return { kind: "text", text: reply.replaceAll("\\u003c", "<").replaceAll("\\u003C", "<") };
        return { kind: "none", reason: result.finish.reason, refusal: result.refusal };
    };

    const bounded = (current: string): string => {
        const kept = boundLog(current);
        if (kept !== current) log.warn("the log passed its bound, thus the pass dropped its oldest lines", { logMaxTokens: LOG_MAX_TOKENS });
        return kept;
    };

    /** The new log of a pass over `body`: the observations of each chunk, then a reflection over its budget. */
    const runPass = async (
        active: CompactionPolicy,
        front: string | undefined,
        body: readonly LoopMessage[],
    ): Promise<PassReply & { readonly newObservations?: string }> => {
        let current = front === undefined ? undefined : bounded(front);
        let observed = false;
        const addedChunks: string[] = [];
        for (const chunk of observationChunks(body)) {
            const reply = await passRequest(active, passAgent(agent.id, "observer", active.observer.model), observerRequest(current, chunk));
            if (reply.kind !== "text") return reply;
            addedChunks.push(reply.text);
            // The bound holds before each request, thus the log and the next chunk fit the window of the observer.
            current = bounded(appendObservations(current, active.date, reply.text));
            observed = true;
        }
        if (current === undefined || !observed) return { kind: "none", reason: "nothing to observe" };
        if (countTokens(current) > REFLECT_AT_TOKENS) {
            const reply = await passRequest(active, passAgent(agent.id, "reflector", active.observer.model), reflectorRequest(current));
            if (reply.kind === "aborted") return reply;
            // A reflection that is not shorter is no condensed log.
            if (reply.kind === "text" && countTokens(reply.text) < countTokens(current)) current = reply.text;
            else {
                const fields: LogFields = reply.kind === "text" ? { reason: "not shorter" } : { reason: reply.reason, ...reply.error };
                if (reply.kind === "none" && reply.refusal !== undefined) fields["status"] = reply.refusal.status;
                log.warn("the reflection gave no shorter log, thus the pass keeps the log that it got", fields);
            }
        }
        return { kind: "text", text: current, newObservations: addedChunks.join("\n\n") };
    };

    /** The result of the run when an abort ends the pass, or `undefined` when the run continues. */
    const observe = async (active: CompactionPolicy, tokensBefore: number, trigger: CompactionTrigger): Promise<"aborted" | undefined> => {
        // The body of a workflow records the id, thus a replay of the pass gives the same id.
        const id = DBOS.isInWorkflow() ? await DBOS.randomUUID() : randomUUID();
        const startedAt = performance.now();
        const source = sourceOf(session, opts.invocationId);
        const emitPart = (data: Omit<CompactionPart, "type" | "trigger">): void | Promise<void> =>
            emit({ type: "data-compaction", source, data: { ...data, trigger } });
        await emitPart({ id, status: "running", tokensBefore });
        let settled = false;
        try {
            const { log: front, body } = unobservedOf(messages, viewOptions);
            const passed = await runPass(active, front, body);
            if (passed.kind !== "text") {
                settled = true;
                const durationMs = Math.round(performance.now() - startedAt);
                await emitPart({ id, status: "failed", tokensBefore, durationMs });
                if (passed.kind === "aborted") return "aborted";
                const refusal = passed.refusal === undefined ? {} : { status: passed.refusal.status, providerError: passed.refusal.message };
                log.error("a pass of the observation log gave no log, thus the run compacts no more", {
                    compactionId: id,
                    trigger,
                    tokensBefore,
                    durationMs,
                    reason: passed.reason,
                    ...refusal,
                    ...passed.error,
                });
                passesStopped = true;
                return undefined;
            }
            if (active.onObserved !== undefined && passed.newObservations !== undefined && passed.newObservations.trim().length > 0) {
                try {
                    await active.onObserved({ observations: passed.newObservations, compactionId: id });
                } catch (cause) {
                    log.warn("post-observation memory extraction failed", { compactionId: id, ...log.errorFields(cause) });
                }
            }
            const markerOf = (durationMs: number): LoopMessage =>
                observationMarkerMessage(passed.text, { kind: "observation", id, tokensBefore, durationMs, trigger });
            // The figures of a marker do not change the view, thus a draft marker gives the view of the real one.
            const records = await active.recordsAfter(conversationView([...messages, markerOf(0)], viewOptions).messages);
            const durationMs = Math.round(performance.now() - startedAt);
            messages.push(markerOf(durationMs), ...records);
            settled = true;
            // The `done` part goes out before the marker round: a chat turn gives the rounds after a marker a new
            // assistant message, and the `running` and `done` parts of one pass must stream into the same message.
            await emitPart({ id, status: "done", tokensBefore, durationMs });
            await giveRound();
            log.info("conversation compacted", { compactionId: id, trigger, tokensBefore, durationMs });
            observedLast = true;
            return undefined;
        } finally {
            if (!settled) await emitPart({ id, status: "failed", tokensBefore, durationMs: Math.round(performance.now() - startedAt) });
        }
    };

    // The highest step that the inbox gave messages for. The take after a final text and the take before the next
    // request have the same step, thus the second one takes nothing.
    let takenStep = -1;
    /** Take the inbox for the next request. True when it gave messages. */
    const takeInbox = async (): Promise<boolean> => {
        const step = steps.length;
        if (opts.inbox === undefined || step <= takenStep) return false;
        const taken = await opts.inbox.take({ step });
        if (taken.length === 0) return false;
        takenStep = step;
        messages.push(...taken);
        return true;
    };

    const compactOverCap = async (): Promise<void> => {
        if (policy === undefined || passesStopped) return;
        const tokens = lastRequestInputTokens(messages);
        if (tokens === undefined) return;
        const afterMarker = observedLast;
        observedLast = false;
        if (tokens <= policy.hardCap) return;
        if (afterMarker) {
            log.warn("the first request after the marker still exceeds the hard cap, thus the run compacts no more", { tokens, hardCap: policy.hardCap });
            passesStopped = true;
            return;
        }
        // An abort during the pass aborts the request that follows it, thus the run ends as aborted.
        await observe(policy, tokens, "mid-turn");
    };

    return {
        async startTurn(input) {
            const tokens = lastRequestInputTokens(messages);
            const overCap = tokens !== undefined && policy !== undefined && tokens > policy.hardCap;
            const unobserved = policy?.cold === true ? observationTokens(unobservedOf(messages, viewOptions).body) : 0;
            if (policy === undefined || (!overCap && unobserved < OBSERVE_MIN_TOKENS)) {
                messages.push(...input);
                return undefined;
            }
            // With no reported figure, the estimate of the unobserved messages stands in for the input of the last request.
            const ended = await observe(policy, tokens ?? unobserved, "turn-start");
            if (ended === "aborted") return end({ kind: "aborted" });
            // The records after a marker give the current context, thus a record of the input would only repeat one.
            // Per-message `turn-references` and `open-view` records belong to the current user message and are never rebuilt by compaction.
            messages.push(
                ...(observedLast
                    ? input.filter((message) => {
                          const record = contextRecordOf(message);
                          return record === undefined || record.kind === "turn-references" || record.kind === "open-view";
                      })
                    : input),
            );
            return undefined;
        },

        async run(spec) {
            const beforeRequest = async (): Promise<void> => {
                await giveRound();
                if (spec.checksBudget === true) await compactOverCap();
                await takeInbox();
            };
            let current = spec;
            for (;;) {
                const before = steps.length;
                const ended = await series(mainTarget(beforeRequest), current);
                const left = current.maxRequests - (steps.length - before);
                if (ended.kind !== "reply" || opts.inbox === undefined || left <= 0 || opts.signal.aborted) return end(ended);
                answerUnansweredToolCalls(messages, initial.length);
                if (!(await takeInbox())) return end(ended);
                current = { ...current, maxRequests: left, requestText: undefined };
            }
        },

        // A throw keeps the open round, and the not-run results keep that stored round valid on the wire.
        // A cancelled or displaced execution writes nothing more: its recovery owns the next round key.
        async guard(body) {
            try {
                return await body();
            } catch (err) {
                if (isWorkflowCancellation(err)) throw err;
                log.error("run failed", { iterations: steps.length, ...log.errorFields(err) });
                if (opts.onRound === undefined || sinkPending) throw err;
                answerUnansweredToolCalls(messages, givenCount);
                // A rejection of this call must not hide the error of the run.
                await giveRound().catch(() => undefined);
                throw err;
            }
        },
    };
}

function finishOf(seriesEnd: RunEnd, rollups: Pick<AgentFinish, "usage" | "turnUsage">): AgentFinish {
    switch (seriesEnd.kind) {
        case "reply":
            return { reason: seriesEnd.finishReason, rawFinishReason: seriesEnd.rawFinishReason, cappedOut: false, ...rollups };
        case "capped":
        case "early-cap":
            return { reason: "max_iterations", cappedOut: true, ...rollups };
        case "stopped":
            return { reason: "stop", cappedOut: false, ...rollups };
        case "denied":
            return { reason: "denied", cappedOut: false, ...rollups };
        case "aborted":
            return { reason: "aborted", cappedOut: false, ...rollups };
        case "refused":
            return { reason: "error", cappedOut: false, ...rollups };
    }
}

function sourceOf(session: AgentSession, invocationId: string | undefined): EventSource {
    const source: { agentId: string; callPath: readonly string[]; invocationId?: string } = {
        agentId: session.provenance.agentId,
        callPath: session.provenance.callPath,
    };
    if (invocationId !== undefined) source.invocationId = invocationId;
    return source;
}

/** The statuses of a request that the provider refuses for its content, for example a request past the context window. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 413]);

function requestRefusalOf(failure: unknown): RequestRefusal | undefined {
    const error = findProviderError(failure);
    if (error?.type !== "provider") return undefined;
    const status = extractStatus(error);
    return status !== undefined && REFUSAL_STATUSES.has(status) ? { status, message: error.message } : undefined;
}

/** Whether the loop asks the model again after this step: each call of the reply has a result. */
function continuesAfter(step: LoopStep): boolean {
    return step.calls.length > 0 && step.calls.every((call) => call.answered);
}

function deniedByUser(step: LoopStep): boolean {
    return step.calls.some((call) => call.output?.outcome === "denied");
}

/**
 * The AI SDK fetches the URL of a file that the model cannot read, and it does not check the address that the name
 * resolves to. It gives the URL of each other file to the provider. The harness gives each file as data, thus each URL
 * is refused.
 */
const refuseDownloads: DownloadFunction = (requests) =>
    Promise.all(requests.map(() => Promise.reject(new Error("a file of a conversation must be data, not a URL"))));

/**
 * Run one series of model requests with `streamText`, and say how it ended.
 * A failed request ends the series as `failed`, and a fatal tool error leaves as a throw.
 */
async function runSeries(
    agent: AgentDefinition,
    opts: LoopOptions,
    calls: CallPolicyState,
    log: Logger,
    target: SeriesTarget,
    spec: RequestSeries,
    route: ModelRoute,
): Promise<SeriesEnd | SeriesFailure> {
    const { messages, session } = target;
    const startIndex = messages.length;
    const endsAtDenial = (step: LoopStep): boolean => opts.continuesAfterDenial !== true && deniedByUser(step);
    if (spec.requestText !== undefined) messages.push(syntheticUserMessage(spec.requestText));

    const promptCache = opts.promptCache ?? DEFAULT_PROMPT_CACHE;
    const source = sourceOf(session, opts.invocationId);
    // A patch comes before the calls of the first request start, thus its function id does not depend on their timing.
    const inBody = DBOS.isInWorkflow() && !DBOS.isInStep();
    const distinctIds = agent.tools.length > 0 && (!inBody || (await DBOS.patch(DISTINCT_CALL_IDS_PATCH)));
    const modelOf = (provider: ChatProvider): { readonly bound: BoundModel; readonly model: LanguageModel } => {
        const bound = provider.bind({
            session,
            reasoning: opts.reasoning,
            live: target.onText !== undefined,
            // A reader sees the retries of a request, thus a wait of the envelope is no silence. The part is transient,
            // and a failed write of it changes nothing of the request.
            onRetry: (retry) => {
                const part = {
                    id: retry.requestId,
                    attempt: retry.attempt,
                    maxRetries: retry.maxRetries,
                    retryAt: new Date(Date.now() + retry.delayMs).toISOString(),
                    status: retry.status,
                };
                void Promise.resolve(opts.emit({ type: "data-model-retry", source, data: part })).catch(() => undefined);
            },
        });
        const asked = route.asked(bound.model.modelId);
        const record = opts.recordModels;
        const model = wrapLanguageModel({
            model: bound.model,
            middleware: [
                rollupMiddleware(target.rollups),
                readReplyModelsMiddleware((toolCallId, by) => callModels.set(toolCallId, by)),
                preemptedMiddleware((preempted) => open.preempted.push(...preempted)),
                ...(distinctIds ? [distinctCallIdsMiddleware(() => messages, target.declinedCallIds)] : []),
                durableCalls({ name: modelStepName(agent.id), retriesAllowed: false, durableStream: target.textStream }),
                recordReplyModelsMiddleware(asked, bound.providerSlug, record),
                accountingMiddleware({
                    session,
                    agentId: target.metricAgentId,
                    invocationId: opts.invocationId,
                    usageRecorder: opts.usageRecorder ?? createNoopUsageRecorder(),
                    logger: log,
                }),
                ...(opts.modelMiddleware ?? []),
            ],
        });
        return { bound, model };
    };
    const callModels = new Map<string, AnsweredBy>();
    const answeredByOf = (toolCallId: string): AnsweredBy => callModels.get(toolCallId) ?? { model: null };
    // The provider of the requests of the series. A fallback in the series moves the next request to another model.
    let active = route.current();
    const { bound, model } = modelOf(active);

    // The work before the current request, which an abort of the stream does not wait for.
    let preparing: Promise<void> | undefined;
    // The tool calls of the reply that did not end. The SDK does not wait for them when it cuts a reply.
    const running = new Set<Promise<unknown>>();
    // The first fatal error of a tool call or of an approval ends the series, and the series throws it.
    let fatal: unknown;
    const fatalController = new AbortController();
    const cut = AbortSignal.any([opts.signal, fatalController.signal]);
    // The cut can come first with another reason, thus the cancel of the workflow has its own signal.
    const canceled = new AbortController();
    const cutTheReply = (err: unknown): void => {
        if (isWorkflowCancellation(err)) canceled.abort(err);
        fatalController.abort(isWorkflowCancellation(err) ? err : cutReply());
    };
    // The calls of a replay come back in another order, thus the rank selects the end and not the first failure.
    const failRun = (err: unknown): void => {
        const canReplace = !opts.signal.aborted || isWorkflowCancellation(err);
        if (fatal === undefined || (canReplace && failureRank(err) > failureRank(fatal))) fatal = err;
        cutTheReply(err);
    };
    // Only an agent with a tool that starts a child workflow takes this patch.
    const startsChildren = agent.tools.some((tool) => tool.startsWorkflow === true);
    const childReplies = startsChildren && inBody && (await DBOS.patch(SUB_AGENT_REPLY_PATCH));
    const tools = adaptTools(agent.tools, {
        session,
        source,
        childReplies,
        emit: opts.emit,
        turnUsage: target.rollups.at(-1) ?? {},
        answeredByOf,
        turnId: DBOS.workflowID,
        capabilities: active.capabilities,
        turnFiles: opts.turnFiles,
        // Only the read tool of the agent can read a kept text, thus an agent without it keeps nothing.
        store: agent.tools.some((tool) => tool.id === READ_TOOL_OUTPUT_TOOL_ID) ? opts.toolOutputStore : undefined,
        invocationId: opts.invocationId,
        log,
        writer: opts.toolWriter,
        fail: failRun,
        cutReply: cutTheReply,
        called: (ended) => {
            running.add(ended);
            void ended.then(() => running.delete(ended));
        },
        started: (toolCallId) => {
            open.started.add(toolCallId);
        },
        settled: (toolCallId, step) => {
            open.settled.set(toolCallId, step);
        },
        preempted: () => open.preempted,
        background: opts.background,
    });

    const toolsById = new Map(agent.tools.map((tool) => [tool.id, tool]));
    // The calls that the user denied, with the reason that the model reads. A replay asks again, and the same answer
    // comes back from the checkpoints of the turn.
    const deniedByTheUser = new Map<string, string>();
    /** The reason of a denial of the user, or `undefined` for a call that runs. */
    const userDenialOf = async (toolCall: { readonly toolCallId: string; readonly toolName: string; readonly input: unknown }): Promise<string | undefined> => {
        const tool = toolsById.get(toolCall.toolName);
        if (tool?.approval === undefined) return undefined;
        // An input that does not parse needs no approval: `execute` gives the model its error.
        const input = recordedInputOf(tool.inputSchema, toolCall.input);
        if (input === undefined) return undefined;
        const request = await tool.approval(input, { invocationId: toolCall.toolCallId, session });
        if (request === undefined) return undefined;
        if (opts.approve === undefined) return NO_APPROVER_REASON;
        const decision = await opts.approve(request, { toolCallId: toolCall.toolCallId, toolName: toolCall.toolName });
        return decision.kind === "approved" ? undefined : deniedReason(decision.feedback);
    };

    // A refused call and a denied call do not run, thus the loop gives their events the detail and the view input of the tool.
    // Only a root loop shows values, as the tool adapter does.
    const shownRoot = source.callPath.length <= 1;
    const callShownOf = (toolCall: {
        readonly toolName: string;
        readonly input: unknown;
    }): { detail: { detail?: ToolCallDetail }; input: ToolCallValue | undefined } => {
        const tool = toolsById.get(toolCall.toolName);
        if (tool === undefined) return { detail: {}, input: undefined };
        const detail = computeDetail(tool, toolCall.input, log);
        return { detail: detail === undefined ? {} : { detail }, input: shownRoot ? viewInputValue(tool, toolCall.input, log) : undefined };
    };

    const foldRecords = ({ calls: started, settled }: OpenStep): void =>
        foldCallRecords(
            agent.tools,
            started.map((call) => {
                const step = settled.get(call.toolCallId);
                return { ...call, by: answeredByOf(call.toolCallId), record: step !== undefined && "record" in step ? step.record : undefined };
            }),
            session,
            log,
        );

    /** The two events of a rejected tool call: the start names the call, and the finish states the outcome and the error text. */
    const emitRejectedToolEvents = async (
        toolCall: { readonly toolCallId: string; readonly toolName: string },
        shown: { detail: { detail?: ToolCallDetail }; input: ToolCallValue | undefined },
        outcome: "error" | "denied",
        error: ToolCallValue | undefined,
    ): Promise<void> => {
        await opts.emit({
            type: "tool-started",
            source,
            toolUseId: toolCall.toolCallId,
            name: toolCall.toolName,
            ...shown.detail,
            input: shown.input,
        });
        await opts.emit({
            type: "tool-finished",
            source,
            toolUseId: toolCall.toolCallId,
            name: toolCall.toolName,
            outcome,
            ...shown.detail,
            input: shown.input,
            error,
        });
    };

    const seriesSteps: LoopStep[] = [];
    let open = openStep();
    let failure: unknown;
    // The decline that ends the series, when a fallback model can answer the request again.
    let declined: Omit<Extract<SeriesEnd, { kind: "declined" }>, "kind"> | undefined;
    // The model of the next request: the model of the series, until a fallback moves the run.
    let stepModel = { bound, model };
    const requestView = (): ModelMessage[] => [...withPromptCacheBreakpoint(sanitizeMessages(target.viewOf(messages)), promptCache)];
    const stops = (): boolean =>
        seriesSteps.length >= spec.maxRequests ||
        endsAtDenial(seriesSteps.at(-1) ?? { finishReason: "", calls: [] }) ||
        target.stopWhen?.(target.steps) === true ||
        target.capWhen?.() === true;

    const result = streamText({
        model,
        instructions: withSystemPromptBreakpoint(agent.systemPrompt, promptCache),
        messages: requestView(),
        tools,
        toolChoice: "auto",
        maxOutputTokens: bound.settings.maxOutputTokens,
        reasoning: bound.settings.reasoning,
        providerOptions: mergeProviderOptions(bound.settings.providerOptions, agent.providerOptions),
        // The retry envelope of the provider owns the retries, inside the step of the call.
        maxRetries: 0,
        experimental_download: refuseDownloads,
        abortSignal: cut,
        telemetry: bound.telemetry,
        repairToolCall: ({ toolCall, tools: declared, error }) => {
            if (!NoSuchToolError.isInstance(error)) return Promise.resolve(null);
            const tool = aliasedToolName(toolCall.toolName, new Set(Object.keys(declared)));
            if (tool === undefined) return Promise.resolve(null);
            log.warn("a tool call named a proxy alias of a declared tool", { alias: toolCall.toolName, tool });
            return Promise.resolve({ ...toolCall, toolName: tool });
        },
        toolApproval: async ({ toolCall }) => {
            const refusal = calls.refusalOf({ toolName: toolCall.toolName, input: toolCall.input }, spec.mask);
            if (refusal !== undefined) {
                // A refused call does not run, thus its two events come from here.
                const shown = callShownOf(toolCall);
                await emitRejectedToolEvents(toolCall, shown, "error", shownRoot ? textToolValue(refusal) : undefined);
                return { type: "denied", reason: refusal };
            }
            let denial: string | undefined;
            try {
                denial = await userDenialOf(toolCall);
            } catch (err) {
                // The SDK keeps a failed approval to itself, thus a cancel or an abort reaches the series here.
                if (isFatalToolError(err)) failRun(err);
                throw err;
            }
            if (denial === undefined) return undefined;
            deniedByTheUser.set(toolCall.toolCallId, denial);
            const shown = callShownOf(toolCall);
            await emitRejectedToolEvents(toolCall, shown, "denied", undefined);
            return { type: "denied", reason: denial };
        },
        stopWhen: () => stops(),
        prepareStep: async () => {
            open = openStep();
            const before = target.beforeRequest?.();
            preparing = before;
            await before;
            if (route.current() !== active) {
                active = route.current();
                stepModel = modelOf(active);
            }
            // The override holds for one step only, thus each step after a move gives the model again.
            if (stepModel.model === model) return { messages: requestView() };
            const { settings } = stepModel.bound;
            return {
                messages: requestView(),
                model: stepModel.model,
                maxOutputTokens: settings.maxOutputTokens,
                reasoning: settings.reasoning,
                providerOptions: mergeProviderOptions(settings.providerOptions, agent.providerOptions),
            };
        },
        onChunk: async ({ chunk }) => {
            switch (chunk.type) {
                case "text-delta":
                    open.text += chunk.text;
                    await target.onText?.(chunk.text);
                    return;
                case "tool-call":
                    if (chunk.providerExecuted !== true)
                        open.calls.push({ type: "tool-call", toolCallId: chunk.toolCallId, toolName: chunk.toolName, input: chunk.input });
                    return;
                case "file": {
                    const removed = interruptLengthOf(chunk.file.mediaType, Buffer.from(chunk.file.base64, "base64").toString("utf8"));
                    if (removed === undefined) return;
                    open.text = "";
                    await opts.inbox?.superseded?.(removed);
                    return;
                }
                case "custom": {
                    const preempted = preemptedMessagesOf(chunk);
                    if (preempted !== undefined) await opts.inbox?.adopt?.(preempted);
                    return;
                }
                default:
                    return;
            }
        },
        onError: ({ error }) => {
            failure ??= error;
        },
        onStepEnd: async (step) => {
            const ended = open;
            const { preempted } = ended;
            open = openStep();
            const loopStep = loopStepOf(step, deniedByTheUser);
            const retryModel = retryModelOf(step, loopStep, route);
            if (retryModel !== undefined) {
                // The SDK runs no tool of a declined reply, thus the series ends here. The text of the reply stays as an
                // interrupted reply, because the display of the round takes its text from the recorded messages.
                const kept = declinedReplyOf(step);
                messages.push(...preempted);
                if (kept !== undefined) messages.push(kept);
                declined = { model: retryModel, continued: kept !== undefined, rawFinishReason: loopStep.rawFinishReason };
                for (const { toolCallId } of loopStep.calls) target.declinedCallIds.add(toolCallId);
                const declinedStep: LoopStep = { ...loopStep, calls: [] };
                seriesSteps.push(declinedStep);
                target.steps.push(declinedStep);
                recordModelRefusal({ agentId: target.metricAgentId, outcome: "retry", model: step.model.modelId, fallbackModel: retryModel });
                await opts.emit({ type: "data-model-refusal", source, data: { id: step.response.id, outcome: "fallback", model: retryModel } });
                await opts.emit({ type: "iteration", source, index: seriesSteps.length - 1, final: false });
                return;
            }
            messages.push(...preempted, ...recordedMessagesOf(step, loopStep));
            foldRecords(ended);
            seriesSteps.push(loopStep);
            target.steps.push(loopStep);
            if (loopStep.calls.length > 0) log.debug("iteration", { iteration: seriesSteps.length - 1, tools: loopStep.calls.map((call) => call.toolName) });
            const refusal = refusalOf(step, loopStep);
            if (refusal !== undefined) {
                recordModelRefusal({
                    agentId: target.metricAgentId,
                    outcome: refusal.outcome,
                    model: step.model.modelId,
                    fallbackModel: refusal.outcome === "fallback" ? refusal.model : undefined,
                });
                await opts.emit({ type: "data-model-refusal", source, data: refusal });
            }
            const servedBy = fallbackModelOf(step.providerMetadata);
            if (servedBy !== undefined && servedBy !== "" && loopStep.finishReason !== "content-filter") await route.moveTo(servedBy);
            await opts.emit({ type: "iteration", source, index: seriesSteps.length - 1, final: !continuesAfter(loopStep) || stops() });
        },
    });
    await result.consumeStream({
        onError: (error) => {
            failure ??= error;
        },
    });
    // An abort ends the stream while the work before a request can still run, for example a compaction that
    // writes its round. The series ends after that work, thus the run never writes a round beside it.
    await preparing?.catch(() => undefined);
    // A call that ends after the cut did its work, thus its record and its result belong to the reply. After a cancel,
    // the recovery owns the calls.
    if (!isWorkflowCancellation(fatal) && !isWorkflowCancellation(failure)) await endOfCalls(running, opts.signal, canceled.signal);
    if (canceled.signal.aborted) failRun(canceled.signal.reason);

    // The messages that a preempt took are taken in the inbox, thus a request that did not complete keeps them too.
    messages.push(...open.preempted);
    // `onStepEnd` folds the records of a complete step only. After a cancel, the recovery owns the rest of the run.
    if (!isWorkflowCancellation(fatal) && !isWorkflowCancellation(failure)) foldRecords(open);
    const callerAborted = opts.signal.aborted;
    // A tool that met a failure of the host ends the series as a failed request, thus the work pauses on it.
    const hostFailure = failureRank(fatal) === HOST_FAILURE_RANK ? (firstHostFailureOf(open) ?? fatalHostFailureOf(fatal)) : undefined;
    if (hostFailure !== undefined) {
        answerUnansweredToolCalls(messages, startIndex);
        return { kind: "failed", failure: hostFailure, partial: await recordedPartialReply(agent.id, open, target.onText) };
    }
    if (fatal !== undefined && !(callerAborted && errorNameOf(fatal) === "AbortError")) {
        messages.push(...openStepMessages(open));
        answerUnansweredToolCalls(messages, startIndex);
        throw toThrowable(fatal);
    }
    if (callerAborted) {
        // An interrupted turn keeps whatever the model wrote before the cut, but never an empty shell.
        const [reply, ...results] = openStepMessages(open);
        if (reply !== undefined) messages.push(markInterruptedMessage(reply), ...results);
        answerUnansweredToolCalls(messages, startIndex);
        return { kind: "aborted" };
    }
    // DBOS refuses the record of a request that ran during the cancel, and the SDK gives that refusal as a failed request.
    if (isWorkflowCancellation(failure)) throw toThrowable(failure);
    if (failure !== undefined && !isFatalToolError(failure)) {
        const refusal = spec.endsOnRequestRefusal === true ? requestRefusalOf(failure) : undefined;
        answerUnansweredToolCalls(messages, startIndex);
        if (refusal !== undefined) return { kind: "refused", refusal };
        return { kind: "failed", failure, partial: await recordedPartialReply(agent.id, open, target.onText) };
    }

    if (declined !== undefined) return { kind: "declined", ...declined };
    const last = seriesSteps.at(-1);
    if (last === undefined) throw new Error(`The run of the agent "${agent.id}" ended with no completed request.`);
    if (!continuesAfter(last)) return { kind: "reply", finishReason: last.finishReason, rawFinishReason: last.rawFinishReason };
    if (endsAtDenial(last)) return { kind: "denied" };
    if (target.stopWhen?.(target.steps) === true) return { kind: "stopped" };
    if (target.capWhen?.() === true) {
        log.warn("run stopped early by the host policy", { iterations: seriesSteps.length });
        return { kind: "early-cap" };
    }
    return { kind: "capped" };
}

/**
 * The partial reply of a failed series. A live series in a workflow body records it in a step: a replayed failed
 * model step rejects with no parts, thus a recovery during the pause that follows takes the reply from the record.
 * A replay also gives the text of the recorded reply to the display, which got no delta from the replayed call.
 */
async function recordedPartialReply(agentId: string, open: OpenStep, onText: LoopOptions["onText"]): Promise<LoopMessage[]> {
    const streamed = openStepMessages(open);
    if (onText === undefined || !DBOS.isInWorkflow() || DBOS.isInStep()) return streamed;
    if (!(await DBOS.patch(PARTIAL_REPLY_PATCH))) return streamed;
    const partial = await DBOS.runStep(() => Promise.resolve(streamed), { name: partialStepName(agentId) });
    const recorded = partialReplyText(partial);
    if (open.text.length === 0 && recorded.length > 0) await onText(recorded);
    return partial;
}

const HOST_FAILURE_RANK = 1;

/**
 * Which of the failures of one reply ends the run: a cancel of the workflow, then a failure with no wait, for example a
 * step that is not stored or a refused access, then a failure of the host that the work waits for. The cut stops the
 * calls beside it, thus an `AbortError` comes last.
 */
function failureRank(err: unknown): number {
    if (isWorkflowCancellation(err)) return 3;
    if (errorNameOf(err) === "AbortError") return 0;
    const hostFailure = fatalHostFailureOf(err);
    const waits = hostFailure !== undefined && !(hostFailure instanceof AccessRefused && !hostFailure.suspend);
    return waits ? HOST_FAILURE_RANK : 2;
}

/** The first failure of the host in the order of the calls, from the stored steps. Thus a replay gives the same pause. */
function firstHostFailureOf(open: OpenStep): HostFailure | AccessRefused | undefined {
    for (const { toolCallId } of open.calls) {
        const step = open.settled.get(toolCallId);
        if (step !== undefined && "kind" in step && step.kind === "host_failed") return hostErrorOf(step);
    }
    return undefined;
}

/** How long a stop waits for the calls that already run. A tool that ignores the abort must not hold the stop of a person. */
const STOPPED_CALLS_GRACE_MS = 5_000;

/**
 * Wait until each running call ended. After the abort of the caller, wait at most {@link STOPPED_CALLS_GRACE_MS}. A cancel
 * of the workflow ends the wait at once.
 */
async function endOfCalls(running: ReadonlySet<Promise<unknown>>, signal: AbortSignal, canceled: AbortSignal): Promise<void> {
    if (running.size === 0 || canceled.aborted) return;
    const waited = new AbortController();
    const grace = async (): Promise<void> => {
        if (!signal.aborted) await once(signal, "abort", { signal: waited.signal });
        await sleep(STOPPED_CALLS_GRACE_MS, undefined, { signal: waited.signal });
    };
    try {
        // The end of the wait aborts the timer, and that is the one rejection of the grace.
        await Promise.race([Promise.all(running), grace().catch(() => undefined), once(canceled, "abort", { signal: waited.signal }).catch(() => undefined)]);
    } finally {
        waited.abort();
    }
}

/** What the step in flight streamed so far. An exit that cuts the step keeps it, because `onStepEnd` does not run. */
type OpenStep = {
    text: string;
    readonly calls: ToolCallPart[];
    /** The ids of the calls that started. */
    readonly started: Set<string>;
    /** What the step of each settled call recorded, by the id of the call. */
    readonly settled: Map<string, SettledStep>;
    /** The messages that a preempt took for the request of the step. They go before its reply. */
    readonly preempted: LoopMessage[];
};

function openStep(): OpenStep {
    return { text: "", calls: [], started: new Set(), settled: new Map(), preempted: [] };
}

/**
 * The reply of a cut step and the results of its calls that started. A call that met a failure of the host gets none
 * here, thus it reads as not run. A step with no text and no call gives nothing.
 */
function openStepMessages(open: OpenStep): LoopMessage[] {
    if (open.text.length === 0 && open.calls.length === 0) return [];
    if (open.calls.length === 0) return [{ role: "assistant", content: open.text }];
    const text = open.text.length > 0 ? [{ type: "text" as const, text: open.text }] : [];
    const messages: LoopMessage[] = [{ role: "assistant", content: [...text, ...open.calls] }];
    const results = open.calls.flatMap(({ toolCallId, toolName }): ToolResultPart[] => {
        const step = open.settled.get(toolCallId);
        if (step === undefined) return open.started.has(toolCallId) ? [stoppedResult({ toolCallId, toolName })] : [];
        return "kind" in step ? [] : [{ type: "tool-result", toolCallId, toolName, output: modelViewOf(step) }];
    });
    if (results.length > 0) messages.push({ role: "tool", content: results });
    return messages;
}

/** The harness view of one completed step: each tool call of the reply, with its output when it ran. */
function loopStepOf(step: StepResult<ToolSet>, deniedByTheUser: ReadonlyMap<string, string>): LoopStep {
    const outputs = new Map<string, unknown>();
    for (const result of step.toolResults) outputs.set(result.toolCallId, result.output);
    const answered = new Set<string>(outputs.keys());
    const refused = new Set<string>();
    for (const part of step.content) {
        if (part.type === "tool-error") answered.add(part.toolCallId);
        if (part.type === "tool-approval-response" && !part.approved) {
            answered.add(part.toolCall.toolCallId);
            if (!deniedByTheUser.has(part.toolCall.toolCallId)) refused.add(part.toolCall.toolCallId);
        }
    }
    const calls = step.toolCalls
        .filter((call) => call.providerExecuted !== true)
        .map((call): LoopToolCall => {
            const parsed = outputs.has(call.toolCallId) ? ToolCallOutputSchema.safeParse(outputs.get(call.toolCallId)) : undefined;
            const denial = deniedByTheUser.get(call.toolCallId);
            return {
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                input: call.input,
                output: denial === undefined ? (parsed?.success === true ? parsed.data : undefined) : { outcome: "denied", reason: denial },
                refused: refused.has(call.toolCallId),
                answered: answered.has(call.toolCallId),
            };
        });
    return { finishReason: step.finishReason, rawFinishReason: step.rawFinishReason, calls };
}

/**
 * The refusal of one step, when the provider declined its request. A reply that ends with the content filter
 * stopped, also after a fallback hop, because a chain whose last model declined reports that hop too. A hop that
 * names no model gives the served model of the response, as the usage record does.
 */
function refusalOf(step: StepResult<ToolSet>, loopStep: LoopStep): ModelRefusal | undefined {
    if (loopStep.finishReason === "content-filter") return { id: step.response.id, outcome: "stopped" };
    const servedBy = fallbackModelOf(step.providerMetadata);
    if (servedBy === undefined) return undefined;
    return { id: step.response.id, outcome: "fallback", model: servedBy === "" ? step.response.modelId : servedBy };
}

/**
 * The model that answers a declined step again: the recommended model of the refusal, or else the refusal fallback
 * model of the provider. `undefined` when the step was not declined, when a fallback model already declined it too, or
 * when the run cannot move to the model.
 */
function retryModelOf(step: StepResult<ToolSet>, loopStep: LoopStep, route: ModelRoute): string | undefined {
    if (loopStep.finishReason !== "content-filter" || fallbackModelOf(step.providerMetadata) !== undefined) return undefined;
    const modelId = recommendedModelOf(step.providerMetadata) ?? route.current().refusalFallbackModel;
    if (modelId === undefined || route.providerFor(modelId) === undefined) return undefined;
    return modelId;
}

/** The text of a declined reply as an interrupted reply, with no thinking and no tool call. `undefined` for a reply with no text. */
function declinedReplyOf(step: StepResult<ToolSet>): LoopMessage | undefined {
    if (step.text.trim().length === 0) return undefined;
    const reply: AssistantModelMessage = { role: "assistant", content: [{ type: "text", text: step.text }] };
    const inputTokens = step.usage.inputTokens;
    return markInterruptedMessage(inputTokens === undefined ? reply : withRequestInputTokens(reply, inputTokens));
}

/**
 * The parts of a reply without each reasoning part before the last `fallback` part. The provider documents this
 * record of a fallback reply: the declining model wrote the thinking before the switch, and the fallback model reads
 * only its own thinking after it. The `fallback` part keeps its position, because the API checks the thinking around it.
 */
function withoutReasoningBeforeFallback<T extends { readonly type: string; readonly kind?: string }>(parts: readonly T[]): T[] {
    let boundary = -1;
    for (const [index, part] of parts.entries()) if (isFallbackPart(part)) boundary = index;
    return parts.filter((part, index) => index >= boundary || (part.type !== "reasoning" && part.type !== "reasoning-file"));
}

/** The parts of a reply after its last interrupt marker. An interrupt stopped each request before the marker, and only the request after it answers. */
function afterLastInterrupt<T extends { readonly type: string; readonly mediaType?: string }>(parts: readonly T[]): readonly T[] {
    let last = -1;
    for (const [index, part] of parts.entries()) if (part.type === "file" && part.mediaType === INTERRUPT_MEDIA_TYPE) last = index;
    return last === -1 ? parts : parts.slice(last + 1);
}

/** The custom part that carries the messages of a preempt. The loop puts the messages before the reply, and the reply keeps no copy. */
function isPreemptPart(part: { readonly type: string; readonly kind?: string }): boolean {
    return part.type === "custom" && part.kind === PREEMPT_PART_KIND;
}

/**
 * The messages of one step as the transcript records them. The request after
 * them sends them as they are recorded, thus the record is the prefix of the
 * next request.
 *
 * - The assistant message holds the input tokens of its request, which the
 *   budget checks read, and it holds no thinking from before a fallback switch.
 * - A refusal of the policy reads as the error result of the call. A denial
 *   reads as a decision of the user, and the reload of a thread reports the
 *   outcome of each call from its result.
 * - The approval parts go: they describe the approval, and the wire drops them.
 */
function recordedMessagesOf(step: StepResult<ToolSet>, loopStep: LoopStep): LoopMessage[] {
    const refused = new Set(loopStep.calls.filter((call) => call.refused).map((call) => call.toolCallId));
    const inputTokens = step.usage.inputTokens;
    const recorded: LoopMessage[] = [];
    for (const message of step.response.messages) {
        if (message.role === "assistant") {
            const content =
                typeof message.content === "string"
                    ? message.content
                    : withoutReasoningBeforeFallback(
                          afterLastInterrupt(message.content).filter((part) => part.type !== "tool-approval-request" && !isPreemptPart(part)),
                      );
            if (content.length === 0) continue;
            const assistant: AssistantModelMessage = { ...message, content };
            recorded.push(inputTokens === undefined ? assistant : withRequestInputTokens(assistant, inputTokens));
            continue;
        }
        const content = message.content.flatMap((part) => {
            if (part.type === "tool-approval-response") return [];
            if (part.output.type === "execution-denied" && refused.has(part.toolCallId)) {
                return [{ ...part, output: { type: "error-text" as const, value: part.output.reason ?? "" } }];
            }
            return [part];
        });
        if (content.length > 0) recorded.push({ role: "tool", content });
    }
    return recorded;
}

function mergeProviderOptions(base: ProviderOptions | undefined, extra: ProviderOptions | undefined): ProviderOptions | undefined {
    if (extra === undefined) return base;
    if (base === undefined) return extra;
    const merged: Record<string, ProviderOptions[string]> = { ...base };
    for (const [namespace, options] of Object.entries(extra)) merged[namespace] = { ...base[namespace], ...options };
    return merged;
}

/**
 * Drop empty text parts — and messages left with no content at all — before
 * the request. The Anthropic Messages API rejects any request containing an
 * empty text block, and a stored thread can hold one.
 */
function sanitizeMessages(messages: readonly ModelMessage[]): ModelMessage[] {
    const out: ModelMessage[] = [];
    for (const m of messages) {
        if (typeof m.content === "string") {
            if (m.content !== "") out.push(m);
            continue;
        }
        // The filtered parts are a subset of this message's own content, so the
        // switch recovers the role-to-content correlation that `filter` loses.
        switch (m.role) {
            case "assistant": {
                const parts = m.content.filter((p) => p.type !== "text" || p.text !== "");
                if (parts.length > 0) out.push({ ...m, content: parts });
                break;
            }
            case "user": {
                const parts = m.content.filter((p) => p.type !== "text" || p.text !== "");
                if (parts.length > 0) out.push({ ...m, content: parts });
                break;
            }
            case "tool": {
                if (m.content.length > 0) out.push(m);
                break;
            }
            case "system":
                break;
        }
    }
    return out;
}
