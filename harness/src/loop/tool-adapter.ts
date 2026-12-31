/**
 * The adapter from a harness `Tool` to an AI SDK tool.
 *
 * Each call runs as one durable step inside a workflow (`durableTools`), and
 * directly outside one. The step output is one plain JSON value, the
 * `ToolCallOutput`: the outcome of the call, its value or its excerpt, the
 * call record, and the pictures. Thus a replay gets back each fact that the
 * loop reads later, and the tool body does not run again.
 *
 * The adapter never throws for a failed call: the failure becomes an error
 * output that the model reads. A fatal error leaves the call, for example the
 * cancel of the workflow, and the loop then ends the run with it. A failure of
 * the host ends the series, and the work pauses.
 *
 * The model reads the view that `toModelOutput` builds from the output. It never
 * reads the call record.
 */

import type { AnsweredBy } from "../provenance/answered-by.js";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { durableTools } from "@dbos-inc/vercel-ai";
import { jsonSchema, tool as aiTool, type ModelMessage, type ToolSet, type UIMessageStreamWriter } from "ai";
import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import { err } from "neverthrow";
import { z } from "zod";

import type { ToolCallValue } from "../contracts/chat-events.js";
import { analysisScopeOf, type AgentSession } from "../auth/types.js";
import { stripNulCharacters } from "../input-sanitization.js";
import type { TurnFiles } from "../execution/turn-files.js";
import type { Logger } from "../lib/logger.js";
import { ResultError, toThrowable } from "../lib/result.js";
import { errorMessageOf, errorNameOf, errorOf } from "../lib/thrown.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { textOf } from "../lib/unknown-text.js";
import { describeZodIssueShapes } from "../lib/zod-issue-shape.js";
import { hintForZodIssue, repairToolInput } from "../lib/zod-issues.js";
import { classifyProviderError } from "../providers/errors.js";
import type { ProviderCapabilities } from "../providers/types.js";
import { AccessRefused, CredentialRefused, fatalHostFailureOf, HostOutage, type HostFailure } from "../catalog/sign-in.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { BackgroundedCallSignal, type Backgrounded, type BackgroundCalls, type TurnOfCall, type WorkEnd } from "../background/promote.js";
import {
    isToolError,
    readToolCallRecord,
    readToolResultImages,
    type Tool,
    type ToolContext,
    type ToolError,
    type ToolResultImage,
    defineTool,
} from "../tools/define-tool.js";
import { aliasedToolName } from "./tool-name-repair.js";
import { recordKeyFor } from "./accounting.js";
import { createCallLock, type CallLock, type CallTicket } from "./call-lock.js";
import type { AgentRunUsage } from "./metrics.js";
import { computeDetail, computeResultDetail, type ToolCallDetail } from "./tool-detail.js";
import type { ToolOutcome } from "../contracts/chat-events.js";
import { excerptOf, keptTextOf, TOOL_RESULT_CAP, toolOutputRef, type ToolOutputStore } from "./tool-output.js";
import { errorToolValue, makeToolCallValue } from "./tool-value.js";
import type { EmitFn, EventSource } from "./types.js";

const ToolResultImageSchema = z.object({ base64: z.string(), mediaType: z.string(), label: z.string().optional() });

const JsonSchema = z.json();

type Json = z.infer<typeof JsonSchema>;

/**
 * The output of one tool call, as its step records it.
 *
 * - `ok`: the value that the tool gave, or the excerpt of a value longer than
 *   the cap. A cut value keeps only its excerpt. `record` is the call record,
 *   and `images` are the pictures that the wire of the run carries.
 * - `error`: the text that the model reads, already cut when it is long. `record` is there when the call changed
 *   something before it failed.
 * - `denied`: the user rejected the approval that the tool asked for.
 * - `backgrounded`: a message of the user, or the `background` field of the call, moved the call to the background.
 *   `text` is the placeholder, and the end of the call comes as an item of the inbox.
 */
export const ToolCallOutputSchema = z.discriminatedUnion("outcome", [
    z.object({
        outcome: z.literal("ok"),
        value: JsonSchema.optional(),
        excerpt: z.string().optional(),
        record: JsonSchema.optional(),
        images: z.array(ToolResultImageSchema).optional(),
    }),
    z.object({ outcome: z.literal("error"), text: z.string(), record: JsonSchema.optional() }),
    z.object({ outcome: z.literal("denied"), reason: z.string() }),
    z.object({ outcome: z.literal("backgrounded"), callId: z.string(), shortId: z.string(), text: z.string() }),
]);

export type ToolCallOutput = z.infer<typeof ToolCallOutputSchema>;

/**
 * A call that met a failure of the host, as its step records it. The failure is no output that the model reads: it ends
 * the series, and the work pauses. The step records it as a value and not as an error, because `record` must come back
 * on a replay too.
 */
const HostFailedCallSchema = z.object({
    kind: z.literal("host_failed"),
    failure: z.discriminatedUnion("name", [
        z.object({ name: z.literal("AccessRefused"), reason: z.string(), suspend: z.boolean() }),
        z.object({ name: z.literal("CredentialRefused"), message: z.string() }),
        z.object({ name: z.literal("HostOutage"), message: z.string(), code: z.string() }),
    ]),
    record: JsonSchema.optional(),
});

type HostFailedCall = z.infer<typeof HostFailedCallSchema>;

export function hostErrorOf({ failure }: HostFailedCall): HostFailure | AccessRefused {
    switch (failure.name) {
        case "AccessRefused":
            return new AccessRefused(failure.reason, failure.suspend);
        case "CredentialRefused":
            return new CredentialRefused(failure.message);
        case "HostOutage":
            return new HostOutage(failure.message, { code: failure.code });
        default: {
            const exhaustive: never = failure;
            throw new Error(`unhandled failure of the host: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** What the step of a call records when the reply was cut before the call got its turn. */
const NotStartedCallSchema = z.object({ kind: z.literal("not_started") });

type NotStartedCall = z.infer<typeof NotStartedCallSchema>;

/** What the step of a call records. */
const SettledStepSchema = z.union([ToolCallOutputSchema, HostFailedCallSchema, NotStartedCallSchema]);

export type SettledStep = z.infer<typeof SettledStepSchema>;

/** The facts of a run that each tool call of the run reads. */
export type ToolRunContext = {
    readonly session: AgentSession;
    readonly source: EventSource;
    readonly emit: EmitFn;
    readonly turnUsage: AgentRunUsage;
    /** The model that wrote a call of the run. */
    readonly answeredByOf: (toolCallId: string) => AnsweredBy;
    /** The workflow of the loop. The body gives it, because a call that can move to the background runs outside the context of DBOS. */
    readonly turnId?: string;
    readonly capabilities: ProviderCapabilities;
    readonly turnFiles?: TurnFiles;
    /** Keeps the text of each cut result. Absent: the run cuts, and it keeps nothing. */
    readonly store?: ToolOutputStore;
    readonly invocationId?: string;
    readonly log: Logger;
    /** Ends the run with a fatal error of a tool call. */
    readonly fail: (err: unknown) => void;
    /** Cuts the reply at once: no other call starts. Only `fail` selects how the run ends, after the step of the call is stored. */
    readonly cutReply: (err: unknown) => void;
    /** Takes each call of a reply, also one that waits for its turn. `ended` resolves after its `settled` or `fail`. */
    readonly called: (ended: Promise<unknown>) => void;
    /** Takes the id of a call whose body starts, or whose step has no result on a replay. */
    readonly started: (toolCallId: string) => void;
    /** Takes what the step of a call recorded, on the first run and on each replay. */
    readonly settled: (toolCallId: string, step: SettledStep) => void;
    /** The messages that a preempt took for the request of the running reply. The SDK gives a tool the messages before them. */
    readonly preempted: () => readonly ModelMessage[];
    /**
     * Receives the chunks that a tool step writes through `toolWriter()` of the library. A chunk that is not
     * transient is checkpointed with the step, and a replay of the step gives it again.
     */
    readonly writer?: UIMessageStreamWriter;
    /** The background calls of the turn of the run. Absent: no call of the run moves to the background. */
    readonly background?: { readonly calls: BackgroundCalls; readonly turn: TurnOfCall };
    /** See {@link ToolContext.childReplies}. */
    readonly childReplies?: boolean;
};

/**
 * The input of a recorded call as the call itself read it. A stringified
 * argument gets the repair of the call, thus a selector of the outcome reads
 * the value that the tool checked.
 */
export function recordedInputOf<T>(schema: z.ZodType<T>, raw: unknown): T | undefined {
    const parsed = schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    const repaired = schema.safeParse(repairToolInput(raw, parsed.error));
    return repaired.success ? repaired.data : undefined;
}

/** The reason of the cut of a reply. It names no cause, thus a call that rejects with it does not count as a call that met the cause. */
export function cutReply(): DOMException {
    return new DOMException("The reply was cut.", "AbortError");
}

/** A cancel of the run or of its workflow is control flow, never a result that the model reads. */
export function isFatalToolError(err: unknown): boolean {
    return errorNameOf(err) === "AbortError" || isWorkflowCancellation(err);
}

/**
 * The AI SDK tools of a run. Inside a workflow each call is a durable step
 * named `<tool>.<toolCallId>`. A throw from a call is fatal by construction,
 * because the adapter turns each other failure into an output.
 */
/**
 * The tool of a name that the agent does not declare. A recovery can meet such a name: the first run called a tool
 * that left the agent before the recovery, for example the tool of a removed MCP server. The call keeps its durable
 * step, thus a recorded call replays its recorded result, and a new call gets an error result.
 */
function unavailableTool(name: string): Tool {
    return defineTool({
        id: name,
        description: `The tool ${name} is not available.`,
        inputSchema: z.record(z.string(), z.json()),
        view: "none",
        describeCall: "none",
        execute: () => Promise.resolve(err({ error: `The tool ${name} is not available now. Continue with the tools that you have.`, retryable: false })),
    });
}

/**
 * The AI SDK tools of a run. Inside a workflow each call is a durable step
 * named `<tool>.<toolCallId>`. A throw from a call is fatal by construction,
 * because the adapter turns each other failure into an output.
 *
 * A call of a name that the agent does not declare runs as the step of an unavailable tool. The DBOS replay matches a
 * step by its position and its name, thus a recorded call of a tool that left the agent must keep its step. A name
 * that is an alias of a declared tool stays unknown, thus the repair of the loop maps it to the declared tool.
 */
export function adaptTools(tools: readonly Tool[], run: ToolRunContext): ToolSet {
    // A hand-made `Tool` skips the check of `defineTool`, and a quiet call that moves to the background or asks would hide its outcome.
    const loud = tools.find((tool) => tool.quiet === true && (tool.inline !== true || tool.approval !== undefined));
    if (loud !== undefined) throw new Error(`the quiet tool ${loud.id} must be inline and cannot ask an approval`);
    const callLock = createCallLock();
    const declared = adaptToolSet(tools, run, callLock);
    const declaredIds = new Set(tools.map((tool) => tool.id));
    const unavailable = new Map<string, ToolSet[string]>();
    const fallbackOf = (name: string | symbol): ToolSet[string] | undefined => {
        if (typeof name !== "string" || aliasedToolName(name, declaredIds) !== undefined) return undefined;
        let made = unavailable.get(name);
        if (made === undefined) {
            made = adaptToolSet([unavailableTool(name)], run, callLock)[name];
            if (made !== undefined) unavailable.set(name, made);
        }
        return made;
    };
    // The proxy adds no key: the request declares only the tools of the agent, thus the prefix of the request stays
    // the same. Only a lookup of an unknown name reaches the fallback.
    return new Proxy(declared, {
        get: (target, name, receiver): unknown => {
            const value: unknown = Reflect.get(target, name, receiver);
            return Object.hasOwn(target, name) ? value : (fallbackOf(name) ?? value);
        },
        has: (target, name) => Object.hasOwn(target, name) || fallbackOf(name) !== undefined,
        getOwnPropertyDescriptor: (target, name) => {
            const own = Reflect.getOwnPropertyDescriptor(target, name);
            if (own !== undefined) return own;
            const fallback = fallbackOf(name);
            return fallback === undefined ? undefined : { value: fallback, writable: false, enumerable: false, configurable: true };
        },
    });
}

function adaptToolSet(tools: readonly Tool[], run: ToolRunContext, callLock: CallLock): ToolSet {
    const set: ToolSet = {};
    // The AI SDK starts the calls in the order of the reply, with the same awaits before each `execute`. The durable step
    // of a call then awaits again before it runs the call. Thus each call takes its place in the lock synchronously at
    // the start of its `execute`, and that place keeps the order of the reply.
    const tickets = new Map<string, CallTicket>();
    const byId = new Map(tools.map((tool) => [tool.id, tool]));
    for (const harnessTool of tools) {
        set[harnessTool.id] = aiTool({
            description: harnessTool.description,
            // No validation here: the call validates its input, thus a failure keeps
            // the repair of a stringified argument and the hints of the harness.
            inputSchema: jsonSchema(
                harnessTool.backgroundable === true && run.background !== undefined ? withBackgroundField(harnessTool.jsonSchema) : harnessTool.jsonSchema,
            ),
            execute: (input: unknown, options: ToolCallOptions): Promise<ToolCallOutput | HostFailedCall | NotStartedCall> =>
                runToolCall(harnessTool, input, options, run, callLock, tickets.get(options.toolCallId)),
            toModelOutput: ({ output }: { readonly output: ToolCallOutput | HostFailedCall | NotStartedCall }): ToolResultOutput => {
                if ("kind" in output) throw new Error("a call of a cut reply gives the model no output");
                return modelViewOf(output);
            },
        });
    }
    // A call that starts a child workflow runs in the body, because a step cannot start a workflow.
    const inBody = Object.fromEntries(tools.filter((tool) => tool.startsWorkflow === true).map((tool) => [tool.id, false as const]));
    const durable = durableTools(set, { tools: inBody, writer: run.writer });
    const guarded: ToolSet = {};
    for (const [name, definition] of Object.entries(durable)) {
        const execute = definition.execute;
        if (execute === undefined) {
            guarded[name] = definition;
            continue;
        }
        guarded[name] = {
            ...definition,
            execute: async (input: unknown, options: Parameters<typeof execute>[1]): Promise<unknown> => {
                const ticket = byId.get(name)?.concurrent === true ? undefined : callLock.reserve();
                if (ticket !== undefined) tickets.set(options.toolCallId, ticket);
                const { promise: ended, resolve: end } = Promise.withResolvers<undefined>();
                run.called(ended);
                try {
                    const settled = SettledStepSchema.parse(await execute(input, options));
                    run.settled(options.toolCallId, settled);
                    if ("kind" in settled) throw settled.kind === "not_started" ? cutReply() : hostErrorOf(settled);
                    return settled;
                } catch (err) {
                    run.started(options.toolCallId);
                    run.fail(err);
                    throw err;
                } finally {
                    // A step that replays from its record runs no call, thus its place is given up here.
                    ticket?.release();
                    tickets.delete(options.toolCallId);
                    end(undefined);
                }
            },
        };
    }
    return guarded;
}

/** What the model reads of one output. */
export function modelViewOf(output: ToolCallOutput): ToolResultOutput {
    switch (output.outcome) {
        case "ok": {
            const images = output.images ?? [];
            if (images.length > 0) {
                return {
                    type: "content",
                    value: [
                        { type: "text", text: output.excerpt ?? JSON.stringify(output.value ?? null) },
                        ...images.flatMap(({ base64, mediaType, label }) => [
                            ...(label === undefined ? [] : [{ type: "text" as const, text: label }]),
                            { type: "file" as const, mediaType, data: { type: "data" as const, data: base64 } },
                        ]),
                    ],
                };
            }
            return output.excerpt === undefined ? { type: "json", value: output.value ?? null } : { type: "text", value: output.excerpt };
        }
        case "error":
            return { type: "error-text", value: output.text };
        case "denied":
            return { type: "execution-denied", reason: output.reason };
        case "backgrounded":
            return { type: "text", value: output.text };
    }
}

/** The outcome that an event and a counter report for one output. */
export function outcomeOf(output: ToolCallOutput): ToolOutcome {
    return output.outcome;
}

/** Hand each call record to its tool, in the order of the calls. A throw is logged, because the call has settled already. */
export function foldCallRecords(
    tools: readonly Tool[],
    calls: readonly { readonly toolName: string; readonly toolCallId: string; readonly by: AnsweredBy; readonly record: unknown }[],
    session: AgentSession,
    log: Logger,
): void {
    const byId = new Map(tools.map((t) => [t.id, t]));
    for (const call of calls) {
        if (call.record === undefined) continue;
        const tool = byId.get(call.toolName);
        if (tool?.foldCallRecord === undefined) continue;
        try {
            tool.foldCallRecord(call.record, call.by, session, call.toolCallId);
        } catch (err) {
            log.error("a tool call record did not fold", { tool: tool.id, toolCallId: call.toolCallId, ...log.errorFields(err) });
        }
    }
}

/** The input field of a backgroundable tool that starts its call in the background. */
const BACKGROUND_FIELD = "background";

function withBackgroundField(schema: Record<string, unknown>): Record<string, unknown> {
    const properties = parseUnknownRecord(schema.properties) ?? {};
    return {
        ...schema,
        properties: {
            ...properties,
            [BACKGROUND_FIELD]: {
                type: "boolean",
                description:
                    "true: the call continues in the background, and its result comes later as a notification. Use it for long work whose result you do not need in this turn.",
            },
        },
    };
}

/** The input of a backgroundable tool with no `background` field, and the value of the field. */
function splitBackground(raw: unknown): { readonly input: unknown; readonly background: boolean } {
    const record = parseUnknownRecord(raw);
    if (record === undefined || !(BACKGROUND_FIELD in record)) return { input: raw, background: false };
    const { [BACKGROUND_FIELD]: background, ...input } = record;
    return { input, background: background === true };
}

type ToolCallOptions = { readonly toolCallId: string; readonly abortSignal?: AbortSignal; readonly messages: readonly ModelMessage[] };

async function runToolCall(
    tool: Tool,
    rawInput: unknown,
    options: ToolCallOptions,
    run: ToolRunContext,
    callLock: CallLock,
    ticket: CallTicket | undefined,
): Promise<ToolCallOutput | HostFailedCall | NotStartedCall> {
    const { toolCallId } = options;
    const { input, background: startsInBackground } = tool.backgroundable === true ? splitBackground(rawInput) : { input: rawInput, background: false };
    const quiet = tool.quiet === true;
    const detail = quiet ? undefined : computeDetail(tool, input, run.log);
    // Only a root call shows values: no reader shows the values of a sub-agent call or of a nested call of a script.
    const showsValues = !quiet && run.source.callPath.length <= 1;
    // The emit and the call start before the first await: a call that runs in the body of a workflow takes its
    // function ids in the order of the calls, thus a replay gives each call its own child.
    const shownInput = showsValues ? viewInputValue(tool, input, run.log) : undefined;
    const emit: EmitFn = quiet ? () => Promise.resolve() : run.emit;
    const started = emit({
        type: "tool-started",
        source: run.source,
        toolUseId: toolCallId,
        name: tool.id,
        ...detailField(detail),
        input: shownInput,
    });
    const ctx: ToolContext = {
        invocationId: toolCallId,
        by: run.answeredByOf(toolCallId),
        session: run.session,
        signal: options.abortSignal ?? new AbortController().signal,
        emit: run.emit,
        messages: [...options.messages, ...run.preempted()],
        callLock,
        turnUsage: run.turnUsage,
        childReplies: run.childReplies,
        background:
            run.background === undefined || tool.startsWorkflow !== true
                ? undefined
                : run.background.calls.forChild({
                      turn: run.background.turn,
                      tool: tool.id,
                      toolCallId,
                      cut: {
                          cap: tool.resultCap ?? TOOL_RESULT_CAP,
                          analysisId: analysisScopeOf(run.session.scope).analysisId,
                          ref: run.store === undefined ? undefined : toolOutputRef(recordKeyFor(run.session, run.invocationId, toolCallId)),
                      },
                  }),
    };
    // The duration of a call starts when the call gets its turn.
    let startedAt = performance.now();
    const background = run.background;
    // A call can move to the background only inside its step, because the step records its placeholder.
    const promotable = background !== undefined && tool.inline !== true && tool.startsWorkflow !== true && DBOS.isInStep();
    const work = (ctx: ToolContext): Promise<SettledCall | HostFailedCall | Backgrounded> => {
        if (!promotable) return settleCall(tool, input, ctx, run, showsValues);
        // The end of a promoted call runs outside the step, where the key of a kept text has no workflow, thus the
        // step names the reference first.
        const keptRef = run.store === undefined ? undefined : toolOutputRef(recordKeyFor(run.session, run.invocationId, toolCallId));
        return background.calls.settle({
            turn: background.turn,
            tool: tool.id,
            toolCallId,
            ctx,
            startsInBackground,
            work: (workCtx) => settleCall(tool, input, workCtx, run, showsValues),
            endOf: (settled) => {
                if (!("kind" in settled)) return endOfCall(settled.output, tool, toolCallId, run, keptRef);
                const error = settled.kind === "host_failed" ? "The call stopped on an internal error." : "The call moved to the background two times.";
                return Promise.resolve({ outcome: "error" as const, error });
            },
        });
    };
    // The signal of the call can hold the cut before the cancel of the workflow comes, and it then aborts no second time.
    const canceled = DBOS.isInStep() ? DBOS.stepStatus?.cancelSignal : undefined;
    const settle = async (): Promise<SettledCall | HostFailedCall | NotStartedCall | Backgrounded> => {
        startedAt = performance.now();
        if (canceled?.aborted === true) throw toThrowable(canceled.reason);
        if (ctx.signal.aborted) {
            if (isWorkflowCancellation(ctx.signal.reason)) throw toThrowable(ctx.signal.reason);
            return { kind: "not_started" };
        }
        canceled?.addEventListener("abort", () => run.cutReply(canceled.reason), { once: true });
        run.started(toolCallId);
        // The end of this body gives the turn to the next call, and the step of this call is recorded only later. Thus the
        // failure cuts the reply here, before the next call can start.
        try {
            const done = await work({ ...ctx, turn: run.turnId === undefined ? undefined : { turnId: run.turnId, atMs: Date.now() } });
            if ("kind" in done && done.kind === "host_failed") run.cutReply(hostErrorOf(done));
            return done;
        } catch (err) {
            run.cutReply(err);
            throw err;
        }
    };
    // A concurrent call settles before its first `await`, thus a call that starts a workflow starts its child in order.
    const settling = tool.concurrent === true ? settle() : (ticket ?? callLock.reserve()).run(settle);
    // One wait reads the two, thus a failed emit leaves no rejection of the call unread.
    const [, done] = await Promise.all([started, settling]);
    if ("kind" in done) {
        if (done.kind === "host_failed" || done.kind === "not_started") return done;
        const placeholder: ToolCallOutput = { outcome: "backgrounded", callId: done.callId, shortId: done.shortId, text: done.text };
        await emit({
            type: "tool-finished",
            source: run.source,
            toolUseId: toolCallId,
            name: tool.id,
            outcome: "backgrounded",
            ...detailField(detail),
            durationMs: Math.round(performance.now() - startedAt),
            input: shownInput,
            backgroundCallId: done.callId,
        });
        return placeholder;
    }
    const settled = done;
    // The values come from the output before the cut for the model, thus a host shows the start and the end of the whole text.
    const shownError = showsValues && settled.output.outcome === "error" ? viewErrorValue(tool, settled.output.text) : undefined;
    const output = await cutLongOutput(settled.output, tool, toolCallId, run);
    await emit({
        type: "tool-finished",
        source: run.source,
        toolUseId: toolCallId,
        name: tool.id,
        outcome: output.outcome,
        ...detailField(settled.detail ?? detail),
        durationMs: Math.round(performance.now() - startedAt),
        input: shownInput,
        result: settled.result,
        error: shownError,
    });
    return output;
}

type SettledCall = {
    readonly output: ToolCallOutput;
    /** The line that the result hook of the tool made of its ok value. */
    readonly detail?: ToolCallDetail;
    /** The value that the result member of the view made of the ok value. */
    readonly result?: ToolCallValue;
};

async function settleCall(
    tool: Tool,
    input: unknown,
    ctx: ToolContext,
    run: ToolRunContext,
    showsValues: boolean,
): Promise<SettledCall | HostFailedCall | Backgrounded> {
    const parsed = tool.inputSchema.safeParse(input);
    let data: unknown;
    if (parsed.success) {
        data = parsed.data;
    } else {
        // A complete JSON argument can arrive as a string behind function-call
        // markup or a code fence. Repair only makes the schema reachable — the
        // repaired value is validated in full, and the tool's own semantic checks
        // still run, so nothing here weakens validation.
        const repairedInput = repairToolInput(input, parsed.error);
        const repaired = repairedInput === undefined ? undefined : tool.inputSchema.safeParse(repairedInput);
        if (repaired?.success !== true) {
            // The Zod text can quote the input, thus the log gets only the shape of the failure.
            run.log.warn("tool call rejected", { tool: tool.id, toolCallId: ctx.invocationId, issues: describeZodIssueShapes(parsed.error, tool.inputSchema) });
            return { output: errorOutput(`input validation failed: ${formatZodIssues(parsed.error, input)}`) };
        }
        data = repaired.data;
    }

    try {
        const execute = (): ReturnType<Tool["execute"]> => tool.execute(data, ctx);
        // A tool that starts a workflow runs in the body, where the order of the calls must stay, and it reads no file.
        const result = await (run.turnFiles === undefined || tool.startsWorkflow === true ? execute() : run.turnFiles.ofCall(ctx, tool.id, execute));
        if (result.isErr()) {
            logToolFailure(tool, ctx.invocationId, result.error, run.log);
            return { output: errorOutput(toolErrorContent(result.error), result.error) };
        }
        // The one place a result description runs: the ok value in hand, the
        // input already validated, and the guard inside the compute.
        return {
            output: okOutput(tool.id, result.value, run),
            detail: tool.quiet === true ? undefined : computeResultDetail(tool, data, result.value, run.log),
            result: showsValues ? viewResultValue(tool, data, result.value, run.log) : undefined,
        };
    } catch (err) {
        if (isFatalToolError(err)) throw err;
        const hostFailure = fatalHostFailureOf(err);
        if (hostFailure !== undefined) {
            // The step records the message only, thus the causes of the failure are in this log.
            logToolFailure(tool, ctx.invocationId, err, run.log);
            const record = readToolCallRecord(err);
            return {
                kind: "host_failed",
                failure:
                    hostFailure instanceof AccessRefused
                        ? { name: hostFailure.name, reason: stripNulCharacters(hostFailure.reason), suspend: hostFailure.suspend }
                        : hostFailure instanceof HostOutage
                          ? { name: hostFailure.name, message: stripNulCharacters(hostFailure.message), code: hostFailure.code }
                          : { name: hostFailure.name, message: stripNulCharacters(hostFailure.message) },
                record: record === undefined ? undefined : jsonValue(record),
            };
        }
        // The child of the call continues in the background, and the model reads the placeholder.
        if (err instanceof BackgroundedCallSignal) return err.backgrounded;
        logToolFailure(tool, ctx.invocationId, err, run.log);
        return { output: errorOutput(toolErrorContent(err), err) };
    }
}

/**
 * The value of the output of a view member, or `undefined`. A value that breaks a rule or does not serialize gives no
 * value and logs one warning with the reason, as a member that throws does. A member that gives `undefined` gives no
 * value and no warning.
 */
function shownValue(tool: Tool, member: "input" | "result", output: unknown, log: Logger): ToolCallValue | undefined {
    const made = makeToolCallValue(output);
    if (made.isErr()) {
        log.warn(`the ${member} view of a tool gave a value that cannot show`, { tool: tool.id, reason: made.error });
        return undefined;
    }
    return made.value;
}

/**
 * The shown input of a call: the `input` member of the view of the tool, run on the input after the parse with the input
 * schema. The parse is inside the guard, because a schema with an async refinement throws on a synchronous parse. A
 * tool with no `input` member, an input that fails the parse, a member that throws, and a value that breaks a rule give
 * no value, and each of the last two logs one warning. A value never fails a call.
 */
export function viewInputValue(tool: Tool, rawInput: unknown, log: Logger): ToolCallValue | undefined {
    const view = tool.view;
    if (typeof view?.input !== "function") return undefined;
    try {
        const parsed = recordedInputOf(tool.inputSchema, rawInput);
        if (parsed === undefined) return undefined;
        return shownValue(tool, "input", view.input(parsed), log);
    } catch (err) {
        log.warn("the input view of a tool failed", { tool: tool.id, ...log.errorFields(err) });
        return undefined;
    }
}

/** The shown result of a call that ended `ok`: the `result` member of the view, run on the parsed input and the ok value. The guard is that of {@link viewInputValue}. */
function viewResultValue(tool: Tool, parsedInput: unknown, result: unknown, log: Logger): ToolCallValue | undefined {
    const view = tool.view;
    if (typeof view?.result !== "function") return undefined;
    try {
        return shownValue(tool, "result", view.result(parsedInput, result), log);
    } catch (err) {
        log.warn("the result view of a tool failed", { tool: tool.id, ...log.errorFields(err) });
        return undefined;
    }
}

/** The shown error of a call that ended `error`, when the view declares `error`. `text` is the error text that the model reads, before the cut. */
function viewErrorValue(tool: Tool, text: string): ToolCallValue | undefined {
    return tool.view?.error === true ? errorToolValue(text) : undefined;
}

const NOT_SEEN = "you did not get the picture of this result, because this connection to the model carries none; do not say how it looks";

/**
 * The ok output of a value. The JSON data loses each NUL, and the pictures leave
 * it. A wire that carries no picture in a tool result gets the text and {@link NOT_SEEN}, and
 * one warn with the count rides the log: base64 text floods the context, and the
 * model cannot see it.
 */
function okOutput(toolId: string, value: unknown, run: ToolRunContext): ToolCallOutput {
    const output: { -readonly [K in keyof Extract<ToolCallOutput, { outcome: "ok" }>]: Extract<ToolCallOutput, { outcome: "ok" }>[K] } = {
        outcome: "ok",
        value: jsonValue(value),
    };
    const record = readToolCallRecord(value);
    // The record crosses the step cache, thus the contract of a call record is plain JSON.
    if (record !== undefined) output.record = jsonValue(record);
    const images = readToolResultImages(value);
    if (images.length > 0) {
        if (run.capabilities.imageToolResults === true) {
            output.images = images.map(({ base64, mediaType, label }: ToolResultImage) => ({ base64, mediaType, label }));
        } else {
            const data = parseUnknownRecord(output.value);
            // Without this sentence, the model reads the data of a picture as a picture that it saw.
            if (data !== undefined) output.value = { ...data, notSeen: NOT_SEEN };
            run.log.warn("the wired provider carries no picture in a tool result, thus the pictures are dropped", {
                toolName: toolId,
                imageCount: images.length,
            });
        }
    }
    return output;
}

function errorOutput(text: string, failure?: unknown): ToolCallOutput {
    const record = readToolCallRecord(failure);
    // A thrown tool error routinely quotes stderr verbatim — as exposed to NUL as a success payload.
    const output = { outcome: "error", text: stripNulCharacters(text) } as const;
    return record === undefined ? output : { ...output, record: jsonValue(record) };
}

/**
 * The output with an excerpt in place of a text longer than the cap. The text
 * is kept first under a reference that a rerun of the call gives again, and the
 * excerpt does not depend on the outcome of the put. Thus a rerun gives the
 * same bytes.
 */
async function cutLongOutput(output: ToolCallOutput, tool: Tool, toolCallId: string, run: ToolRunContext, keptRef?: string): Promise<ToolCallOutput> {
    if (output.outcome === "denied" || output.outcome === "backgrounded") return output;
    const text = output.outcome === "ok" ? JSON.stringify(output.value ?? null) : output.text;
    const cap = tool.resultCap ?? TOOL_RESULT_CAP;
    if (text.length <= cap) return output;
    const toolName = tool.id;

    let kept: { readonly ref: string; readonly keptLength: number } | undefined;
    // The kept texts belong to an analysis, thus the profile of a source keeps none, and its cut results end at the cut.
    if (run.store !== undefined && run.session.scope.kind === "analysis") {
        const { session } = run;
        const scope = run.session.scope;
        const ref = keptRef ?? toolOutputRef(recordKeyFor(session, run.invocationId, toolCallId));
        const content = keptTextOf(text);
        // A run session carries the thread of the chat that started the run, but a run belongs to its analysis.
        const threadId = session.runFrame === undefined ? scope.threadId : undefined;
        const put = await run.store.put({
            analysisId: scope.analysisId,
            ref,
            toolName,
            toolCallId,
            content,
            totalLength: text.length,
            threadId,
        });
        if (put.isErr()) run.log.warn("tool output not kept", { toolName, toolCallId, ref, errorType: put.error.type });
        kept = { ref, keptLength: content.length };
    }
    const excerpt = excerptOf(text, kept, cap);
    if (output.outcome === "error") return { ...output, text: excerpt };
    const cut: { -readonly [K in keyof Extract<ToolCallOutput, { outcome: "ok" }>]: Extract<ToolCallOutput, { outcome: "ok" }>[K] } = {
        outcome: "ok",
        excerpt,
    };
    if (output.record !== undefined) cut.record = output.record;
    if (output.images !== undefined) cut.images = output.images;
    return cut;
}

/**
 * How the end of a background call reads. An ok output gives the summary that the tool declares, else the model view
 * of the output, cut to the cap of the tool, with the reference of the kept text.
 */
async function endOfCall(output: ToolCallOutput, tool: Tool, toolCallId: string, run: ToolRunContext, keptRef: string | undefined): Promise<WorkEnd> {
    switch (output.outcome) {
        case "ok": {
            if (tool.summarize !== undefined) return { outcome: "ok", summary: tool.summarize(output.value) };
            const cut = await cutLongOutput(output, tool, toolCallId, run, keptRef);
            if (cut.outcome !== "ok" || cut.excerpt === undefined) return { outcome: "ok", summary: { text: JSON.stringify(output.value ?? null) } };
            return { outcome: "ok", summary: { text: cut.excerpt, ref: keptRef } };
        }
        case "error":
            return { outcome: "error", error: output.text };
        case "denied":
            return { outcome: "error", error: output.reason };
        case "backgrounded":
            return { outcome: "error", error: "The call moved to the background two times." };
    }
}

/**
 * Log a tool failure. A `ToolError` is a failure that the tool modeled, thus its
 * own text is the account. Any other `Error` is a fault that the tool did not
 * model, and the log gets one warn.
 */
function logToolFailure(tool: Tool, toolCallId: string, failure: unknown, log: Logger): void {
    if (modeledToolError(failure) !== undefined) return;
    const failureError = errorOf(failure);
    if (failureError !== undefined) log.warn("tool call threw", { tool: tool.id, toolCallId, ...log.errorFields(failureError) });
}

/** The `ToolError` of a failure: the value itself, or the value that `unwrapOrThrow` wrapped in a `ResultError`. */
function modeledToolError(failure: unknown): ToolError | undefined {
    if (isToolError(failure)) return failure;
    return failure instanceof ResultError && isToolError(failure.value) ? failure.value : undefined;
}

/**
 * Normalize a tool's return value to plain JSON, stripping NUL from every string
 * it holds. The reviver sees values, not keys — a NUL in an object KEY would
 * still reach the row, but keys come from tool result types rather than scanned
 * bytes, so nothing produces one.
 */
function jsonValue(value: unknown): Json {
    // The stringify/parse round trip holds only JSON values, so the parse never
    // refuses; it moves the parser's `any` out of the tool-result field.
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the NUL-stripping reviver walks a value this code serialized one line above, not text of unknown shape; a schema proves nothing here.
    const serialized: unknown = JSON.parse(JSON.stringify(value ?? null), (_key, v: unknown) => (typeof v === "string" ? stripNulCharacters(v) : v));
    return JsonSchema.parse(serialized);
}

// NUL is stripped from the prose BEFORE it is serialized: past the stringify it
// is the six-character escape \u0000 — legitimate JSON text, and no longer
// distinguishable from an error that happens to quote that escape.
function toolErrorContent(value: unknown): string {
    const toolError = modeledToolError(value);
    if (toolError !== undefined) {
        return JSON.stringify({ error: stripNulCharacters(toolError.error), retryable: toolError.retryable });
    }
    const { retryable } = classifyProviderError(value);
    const error = stripNulCharacters(errorMessageOf(value) ?? textOf(value));
    return JSON.stringify({ error, retryable });
}

/** The prose of a rejected approval is the only account that the model gets of the denial. */
export function deniedReason(feedback: string | undefined): string {
    return feedback === undefined || feedback.length === 0
        ? "The user rejected this action."
        : `The user rejected this action with the following feedback: ${feedback}`;
}

/**
 * The optional `detail` field, present only when there is one. Spread rather
 * than assigned so an undescribed call emits an event with no `detail` key at
 * all, which is what the contract promises: absent, never empty.
 */
function detailField(detail: ToolCallDetail | undefined): { detail?: ToolCallDetail } {
    return detail === undefined ? {} : { detail };
}

function formatZodIssues(error: z.ZodError, input: unknown): string {
    return error.issues
        .map((issue) => {
            const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
            const hint = hintForZodIssue(issue, input);
            return hint === undefined ? `${path}: ${issue.message}` : `${path}: ${issue.message} — ${hint}`;
        })
        .join("; ");
}
