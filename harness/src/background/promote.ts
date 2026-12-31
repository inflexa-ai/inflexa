/**
 * The promote of a tool call to a background call.
 *
 * A call runs in its durable step as before. Its work runs from the start in a context with no DBOS state, a snapshot
 * of the async context that this module takes at load. The emits of the work go through the context of the step until
 * the promote, and to the channel of the call after it. When a message of the user promotes the call, or the call
 * starts in the background, the call writes its row, and the step returns the placeholder, which DBOS records as the result of the step. The work continues in
 * this process, and its end writes its terminal state and its inbox item in one transaction.
 *
 * Without the snapshot, the work keeps the context of its ended step. A write of the work then lands in the stream of
 * the turn after the record of the step, or it fails on the owner check of the workflow after the turn ended.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { setTimeout as sleep } from "node:timers/promises";

import type { ChatFrame, EventSource } from "../contracts/chat-events.js";
import { toChatFrame } from "../contracts/chat-frame.js";
import type { InboxItemInput, ItemPayload } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import type { SignalListener } from "../inbox/signals.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { addChatUsage, hasReportedUsage, type AgentRunUsage } from "../loop/metrics.js";
import type { EmitFn } from "../loop/types.js";
import type { Querier } from "../state/db.js";
import type { BackgroundSummary, ToolContext } from "../tools/define-tool.js";
import { excerptOf, keptTextOf } from "../loop/tool-output.js";
import { currentRootTurn, withRootTurn } from "../loop/turn-credentials.js";
import type { ProvFact } from "../provenance/event-map.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import { writesFiles } from "../provenance/turn-call.js";
import { createToolOutputStore } from "../state/tool-outputs.js";
import { putCallPart } from "./call-parts.js";
import {
    DEFAULT_CALL_LEASE_MS,
    endCall,
    endChildCall,
    insertCall,
    insertChildCall,
    renewLease,
    shortIdOf,
    sweepInterrupted,
    cancelChildCall,
    interruptChildCalls,
    liveChildCalls,
    type AlsoOfEndedCalls,
    type CallState,
    type EndedCall,
    type ProcessIdentity,
} from "./call-rows.js";
import { placeholderText, type CallEndKind } from "./kinds.js";

/** The statuses of a workflow that can still end a call. */
const LIVE_WORKFLOW_STATUSES = new Set(["PENDING", "ENQUEUED"]);

/** The context of module load: outside any workflow and any step. */
const outside = AsyncLocalStorage.snapshot();

/**
 * The promote of the calls of a turn. A promote holds until the next step boundary clears it: a call that waits for
 * the call lock starts after the promote, and it moves to the background at once too.
 */
export type PromoteHub = {
    promote(turnId: string): void;
    clear(turnId: string): void;
    /** Resolves at the promote of the turn, at once when the promote holds, or when the signal aborts. */
    wait(turnId: string, signal: AbortSignal): Promise<void>;
};

export function createPromoteHub(): PromoteHub {
    const promoted = new Set<string>();
    const waiters = new Map<string, Set<() => void>>();
    return {
        promote(turnId) {
            promoted.add(turnId);
            for (const wake of [...(waiters.get(turnId) ?? [])]) wake();
        },
        clear(turnId) {
            promoted.delete(turnId);
        },
        wait(turnId, signal) {
            return new Promise<void>((resolve) => {
                if (promoted.has(turnId) || signal.aborted) {
                    resolve();
                    return;
                }
                const set = waiters.get(turnId) ?? new Set<() => void>();
                waiters.set(turnId, set);
                const done = (): void => {
                    set.delete(done);
                    if (set.size === 0 && waiters.get(turnId) === set) waiters.delete(turnId);
                    signal.removeEventListener("abort", done);
                    resolve();
                };
                set.add(done);
                signal.addEventListener("abort", done, { once: true });
            });
        },
    };
}

/** A call that moved to the background: the step records this, and the model reads the placeholder. */
export type Backgrounded = { readonly kind: "backgrounded"; readonly callId: string; readonly shortId: string; readonly text: string };

/** How the end of a call reads: the summary of an ok output, or the text of an error. */
export type WorkEnd = { readonly outcome: "ok"; readonly summary: BackgroundSummary } | { readonly outcome: "error"; readonly error: string };

export type BackgroundCallsDeps = {
    readonly pool: Querier & Connectable;
    readonly registry: KindRegistry;
    /** The executor of this process and its incarnation. DBOS knows the executor only after its launch. */
    readonly identity: () => ProcessIdentity;
    readonly signals?: () => SignalListener;
    /** The lease of a live call. Absent: {@link DEFAULT_CALL_LEASE_MS}. */
    readonly leaseMs?: number;
    /** The time limit of a background call. Absent: a call has no time limit. */
    readonly deadlineMs?: number;
    /** Starts a turn for an item that wakes a free thread. Absent: the item waits for the next turn. */
    readonly wake?: (threadId: string) => Promise<void>;
    /** Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "recordIn">;
    readonly logger?: Logger;
};

/**
 * Keeps a gap for each ended call that had no process, when its tool writes files: such a call can have a file with no fact.
 * The gaps have no order, thus each other writer of a gap of a call must keep it alone in its transaction, else the two
 * transactions can wait for each other.
 */
export function keepGapsOf(provRecorder: Pick<ProvFactKeeper, "recordIn"> | undefined): AlsoOfEndedCalls | undefined {
    return (
        provRecorder &&
        ((client, calls) =>
            provRecorder.recordIn(
                client,
                calls.flatMap(({ tool, analysisId, threadId, turnId, toolCallId }): ProvFact[] =>
                    // Only the loop of a chat turn has background calls, thus none of them is in a run.
                    writesFiles(tool) && analysisId !== null
                        ? [{ type: "call_interrupted", analysisId, threadId, turnId, runId: null, callId: toolCallId }]
                        : [],
                ),
            ))
    );
}

/** The facts of the turn of a call. */
export type TurnOfCall = { readonly turnId: string; readonly threadId: string; readonly rootSource: EventSource };

export type BackgroundCalls = {
    readonly promotes: PromoteHub;
    /**
     * Settle one call of a turn, inside its step. The work runs outside the step, and a promote of the turn moves it to
     * the background. `endOf` reads the settled work for the notification of a promoted call. A call that starts in the
     * background moves at once, with no promote.
     */
    settle<S>(args: {
        readonly turn: TurnOfCall;
        readonly tool: string;
        readonly toolCallId: string;
        readonly ctx: ToolContext;
        readonly startsInBackground?: boolean;
        readonly work: (ctx: ToolContext) => Promise<S>;
        readonly endOf: (settled: S) => Promise<WorkEnd>;
    }): Promise<S | Backgrounded>;
    /** Stop a call of this process. False when no call of this process has the id. */
    stopHere(callId: string): boolean;
    /** Mark each call with no process, and each promoted child whose workflow ended with no end, as `interrupted`. Gives the count of the calls. */
    sweep(): Promise<number>;
    /**
     * Wait for the calls of this process to end, up to the time. On a host with a provenance log, a write that is still there
     * then ends with no record, because its file can have no fact after the stop of the recorder. The next sweep ends its row,
     * with its gap.
     */
    drain(timeoutMs: number): Promise<void>;
    /** The promote of a call of a tool that starts a child workflow. */
    forChild(args: { readonly turn: TurnOfCall; readonly tool: string; readonly toolCallId: string; readonly cut: ChildCut }): ChildPromotion;
    /**
     * End the call of a child, inside its workflow. Gives `direct` when the parent waits for the result, else ends the
     * row of the promoted call with its item, and wakes the thread after the commit.
     */
    endChild(
        end: { readonly call: ChildCall; readonly childWorkflowId: string; readonly usage?: AgentRunUsage } & WorkEnd,
    ): Promise<"direct" | "promoted" | "promoted-wake">;
    /** End the row of a child whose call stopped in its turn, when a promote wrote one. */
    cancelChild(callId: string): Promise<void>;
    /** Wake the thread of an item that a promoted child put, outside each DBOS context. */
    wake(threadId: string): Promise<void>;
};

/**
 * The end of the wait of a tool call whose sub-agent moved to the background. The adapter of the loop gives the model
 * the placeholder of the call. It is no failure, thus nothing logs it.
 */
export class BackgroundedCallSignal extends Error {
    constructor(readonly backgrounded: Backgrounded) {
        super("The call moved to the background.");
        this.name = "BackgroundedCallSignal";
    }
}

/** A message on the topic of a call whose sub-agent runs as a child workflow. The first message decides the call. */
export type ChildCallMessage<E> =
    | { readonly kind: "done"; readonly end: E }
    | { readonly kind: "failed"; readonly error: string }
    | { readonly kind: "promote"; readonly shortId: string }
    | { readonly kind: "stopped" };

/** The call of a sub-agent, as its child workflow carries it. */
export type ChildCall = {
    readonly callId: string;
    readonly parentId: string;
    readonly topic: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly toolCallId: string;
    readonly tool: string;
    readonly cut: ChildCut;
};

/**
 * The cut of the result of a promoted child, as the adapter cuts a tool result: the cap of the tool, and the reference
 * of the kept text. No reference: the loop keeps no text.
 */
export type ChildCut = { readonly cap: number; readonly analysisId: string; readonly ref?: string };

/** The promote of a tool call that runs a sub-agent, as the tool context gives it. */
export type ChildPromotion = {
    readonly turn: TurnOfCall;
    readonly tool: string;
    readonly toolCallId: string;
    readonly cut: ChildCut;
    /** Resolves at the promote of the turn, or when the signal aborts. */
    whenPromoted(signal: AbortSignal): Promise<void>;
    /**
     * Write the row of the call and send the promote to the parent, outside each DBOS context. A child that ended first
     * keeps its row, and then nothing is sent.
     */
    promote(call: ChildCall, childWorkflowId: string): Promise<void>;
};

/** The topic of a call on its parent workflow. */
export function callTopicOf(toolCallId: string): string {
    return `call:${toolCallId}`;
}

/** Run a function outside each DBOS context, as a host does. */
export function runOutside<T>(run: () => T): T {
    return outside(run);
}

/** The target of the signals of a call: its stop from a different process. */
export function signalTargetOfCall(callId: string): string {
    return `call:${callId}`;
}

type StopReason = "user" | "deadline" | "swept";

export function createBackgroundCalls(deps: BackgroundCallsDeps): BackgroundCalls {
    const logger = (deps.logger ?? createNoopLogger()).named("harness.background");
    const promotes = createPromoteHub();
    const leaseMs = deps.leaseMs ?? DEFAULT_CALL_LEASE_MS;
    const outputs = createToolOutputStore(deps.pool);
    // The calls of this process that can still stop, and the end of each one.
    const live = new Map<string, { readonly controller: AbortController; readonly ended: Promise<void> }>();
    let isDrained = false;

    const itemOf = (
        kind: CallEndKind,
        call: { readonly callId: string; readonly threadId: string },
        payload: ItemPayload,
        payloadRef?: string,
    ): InboxItemInput => deps.registry.itemOf(kind, { threadId: call.threadId, source: `call:${call.callId}`, payload, payloadRef });

    /** The continuation of a promoted call: the lease, the stop, and the end. It runs outside each DBOS context. */
    const continueCall = async (call: {
        readonly callId: string;
        readonly shortId: string;
        readonly tool: string;
        readonly threadId: string;
        readonly incarnation: string;
        readonly controller: AbortController;
        readonly usage: AgentRunUsage;
        readonly ended: Promise<WorkEnd | "thrown" | "none">;
    }): Promise<void> => {
        const settled = new AbortController();
        const isSettled = (): boolean => settled.signal.aborted;
        const renew = (async () => {
            while (!isSettled()) {
                await sleep(leaseMs / 3, undefined, { signal: settled.signal }).catch(() => undefined);
                if (isSettled()) return;
                const renewed = await renewLease(deps.pool, call.callId, call.incarnation, leaseMs);
                if (renewed.isErr()) logger.warn("the lease of a background call did not renew", { callId: call.callId, op: renewed.error.op });
                else if (!renewed.value) {
                    // A sweep or a stop ended the row, thus the work stops too. Its end then writes nothing.
                    call.controller.abort("swept" satisfies StopReason);
                    return;
                }
            }
        })();
        const unsubscribe = await deps
            .signals?.()
            .subscribe(signalTargetOfCall(call.callId), (signal) => {
                if (signal.kind === "stop") call.controller.abort("user");
            })
            .catch((error: unknown) => {
                logger.warn("a background call could not listen for its stop", { callId: call.callId, ...logger.errorFields(error) });
                return undefined;
            });
        const end = await call.ended;
        // The reason is the state at the end of the work: a stop during the last renewal does not cancel a call that ended.
        const reason: unknown = call.controller.signal.aborted ? call.controller.signal.reason : undefined;
        settled.abort();
        unsubscribe?.();
        await renew;
        if (end === "none") return;
        const usage = hasReportedUsage(call.usage) ? { ...call.usage } : undefined;
        const base: ItemPayload = { callId: call.callId, shortId: call.shortId, tool: call.tool };
        if (usage !== undefined) base.usage = usage;
        let state: Exclude<CallState, "running">;
        let item: InboxItemInput;
        if (reason === "user" || reason === "deadline") {
            state = "canceled";
            item = itemOf("call.canceled", call, { ...base, reason });
        } else if (end === "thrown" || end.outcome === "error") {
            state = "failed";
            item = itemOf("call.failed", call, { ...base, error: end === "thrown" ? "The call stopped on an internal error." : end.error });
        } else {
            state = "done";
            item = itemOf("call.done", call, { ...base, summary: end.summary.text }, end.summary.ref);
        }
        const written = await endCall(deps.pool, {
            callId: call.callId,
            incarnation: call.incarnation,
            state,
            reason: typeof reason === "string" ? reason : undefined,
            usage,
            item,
        });
        if (written.isErr()) {
            logger.error("the end of a background call did not land", { callId: call.callId, op: written.error.op });
            return;
        }
        // The wake comes after the commit, thus a turn that it starts finds the item.
        if (written.value && item.wake) await deps.wake?.(call.threadId);
    };

    return {
        promotes,

        async settle({ turn, tool, toolCallId, ctx, startsInBackground, work, endOf }) {
            const callId = `${turn.turnId}:${toolCallId}`;
            const controller = new AbortController();
            let promoted = false;
            // Before the promote, a stop of the turn stops the call. After it, the call has its own life.
            const onTurnStop = (): void => {
                if (!promoted) controller.abort(ctx.signal.reason);
            };
            if (ctx.signal.aborted) onTurnStop();
            else ctx.signal.addEventListener("abort", onTurnStop, { once: true });
            const inStep = AsyncLocalStorage.snapshot();
            // An emit before the promote goes to the stream of the step, and the step waits for it before its result.
            // An emit after the promote goes to the channel of the call. The flag decides at the call of the emit, thus
            // no emit goes to both or to neither.
            const stepEmits: Promise<void>[] = [];
            let partSeq = 0;
            const emit: EmitFn = (event) => {
                if (promoted) {
                    const frame: ChatFrame | null = toChatFrame(event, turn.rootSource);
                    if (frame === null) return;
                    const seq = partSeq++;
                    return putCallPart(deps.pool, turn.threadId, callId, seq, frame).match(
                        () => undefined,
                        (error) => logger.warn("a part of a background call did not land", { callId, op: error.op }),
                    );
                }
                const write = Promise.resolve(inStep(() => ctx.emit(event)));
                stepEmits.push(write.catch(() => undefined));
                return write;
            };
            const usage: AgentRunUsage = {};
            const workCtx: ToolContext = { ...ctx, signal: controller.signal, emit, turnUsage: usage };
            // The work leaves the contexts of DBOS, and it keeps its root turn: its acts and its children name that turn.
            const rootTurnId = currentRootTurn() ?? turn.turnId;
            const running = outside(() => withRootTurn(rootTurnId, () => work(workCtx)));
            const stopWaiting = new AbortController();
            const promote = (startsInBackground === true ? Promise.resolve() : promotes.wait(turn.turnId, stopWaiting.signal)).then(() => "promote" as const);
            const first = await Promise.race([running.then((settled) => ({ settled })), promote])
                .finally(() => stopWaiting.abort())
                .catch((error: unknown) => {
                    ctx.signal.removeEventListener("abort", onTurnStop);
                    throw error;
                });
            if (first !== "promote") {
                ctx.signal.removeEventListener("abort", onTurnStop);
                if (ctx.turnUsage !== undefined) addChatUsage(ctx.turnUsage, usage);
                return first.settled;
            }
            promoted = true;
            await Promise.all(stepEmits);
            const identity = deps.identity();
            const deadlineAt = deps.deadlineMs === undefined ? undefined : new Date(Date.now() + deps.deadlineMs);
            // The row lands before the placeholder: a crash after it leaves a row that the sweep finds.
            const inserted = await insertCall(deps.pool, {
                callId,
                threadId: turn.threadId,
                turnId: turn.turnId,
                toolCallId,
                tool,
                identity,
                leaseMs,
                deadlineAt,
            });
            if (inserted.isErr()) {
                // With no row, a promote has no record of the call, thus the step waits for the work as before.
                logger.warn("a background call got no row, thus the call stays in its turn", { callId, op: inserted.error.op });
                promoted = false;
                const settled = await running;
                if (ctx.turnUsage !== undefined) addChatUsage(ctx.turnUsage, usage);
                return settled;
            }
            const shortId = inserted.value;
            if (deps.deadlineMs !== undefined) {
                const deadline = AbortSignal.timeout(deps.deadlineMs);
                deadline.addEventListener("abort", () => controller.abort("deadline" satisfies StopReason), { once: true });
            }
            // The end reads the output outside each DBOS context, as the work runs.
            const hasNoEnd = (): boolean => isDrained && deps.provRecorder !== undefined && writesFiles(tool);
            const ended = running.then(
                // The end can keep a long text, thus a call with no end stops before it.
                async (settled) => (hasNoEnd() ? ("none" as const) : await outside(() => endOf(settled))),
                (error: unknown) => {
                    if (hasNoEnd()) return "none" as const;
                    logger.warn("a background call threw", { callId, ...logger.errorFields(error) });
                    return "thrown" as const;
                },
            );
            const continued = outside(() =>
                continueCall({ callId, shortId, tool, threadId: turn.threadId, incarnation: identity.incarnation, controller, usage, ended }),
            ).catch((error: unknown) => logger.error("a background call did not end", { callId, ...logger.errorFields(error) }));
            const entry = { controller, ended: continued.finally(() => live.delete(callId)) };
            live.set(callId, entry);
            return { kind: "backgrounded", callId, shortId, text: placeholderText(tool, shortId) };
        },

        stopHere(callId) {
            const call = live.get(callId);
            if (call === undefined) return false;
            call.controller.abort("user" satisfies StopReason);
            return true;
        },

        async sweep() {
            const identity = deps.identity();
            const interruptedItem = (call: EndedCall): InboxItemInput =>
                itemOf("call.interrupted", call, { callId: call.callId, shortId: call.shortId, tool: call.tool });
            const swept = await sweepInterrupted(deps.pool, identity, interruptedItem, keepGapsOf(deps.provRecorder));
            if (swept.isErr()) {
                logger.warn("the sweep of the background calls failed", { op: swept.error.op });
                return 0;
            }
            const children = await liveChildCalls(deps.pool);
            if (children.isErr()) {
                logger.warn("the sweep of the promoted children failed", { op: children.error.op });
                return swept.value.length;
            }
            if (children.value.length === 0) return swept.value.length;
            const statuses = await outside(() =>
                DBOS.listWorkflows({ workflowIDs: children.value.map((child) => child.childWorkflowId), loadInput: false, loadOutput: false }),
            );
            const ended = new Set(statuses.filter((status) => !LIVE_WORKFLOW_STATUSES.has(status.status)).map((status) => status.workflowID));
            const stale = children.value.filter((child) => ended.has(child.childWorkflowId)).map((child) => child.callId);
            const interrupted = await interruptChildCalls(deps.pool, stale, interruptedItem);
            if (interrupted.isErr()) {
                logger.warn("the sweep of the promoted children failed", { op: interrupted.error.op });
                return swept.value.length;
            }
            return swept.value.length + interrupted.value.length;
        },

        async cancelChild(callId) {
            const canceled = await cancelChildCall(deps.pool, callId);
            if (canceled.isErr()) logger.warn("the row of a stopped sub-agent did not end", { callId, op: canceled.error.op });
        },

        forChild({ turn, tool, toolCallId, cut }) {
            return {
                turn,
                tool,
                toolCallId,
                cut,
                whenPromoted: (signal) => promotes.wait(turn.turnId, signal),
                promote: (call, childWorkflowId) =>
                    outside(async () => {
                        const inserted = await insertChildCall(deps.pool, {
                            callId: call.callId,
                            threadId: call.threadId,
                            turnId: call.turnId,
                            toolCallId: call.toolCallId,
                            tool: call.tool,
                            childWorkflowId,
                            executorId: deps.identity().executorId,
                        });
                        if (inserted.isErr()) {
                            logger.warn("a promote of a sub-agent got no row, thus the call stays in its turn", { callId: call.callId, op: inserted.error.op });
                            return;
                        }
                        if (inserted.value === undefined) return;
                        const message: ChildCallMessage<never> = { kind: "promote", shortId: inserted.value };
                        await DBOS.send(call.parentId, message, call.topic, `promote:${call.callId}`);
                    }),
            };
        },

        async endChild(end) {
            const { call } = end;
            const usage = hasReportedUsage(end.usage ?? {}) ? { ...end.usage } : undefined;
            const base: ItemPayload = { callId: call.callId, shortId: shortIdOf(call.callId), tool: call.tool };
            if (usage !== undefined) base.usage = usage;
            const text = end.outcome === "ok" ? end.summary.text : end.error;
            // The excerpt does not depend on the put of the kept text, thus a rerun of the step gives the same item.
            const kept = text.length <= call.cut.cap || call.cut.ref === undefined ? undefined : { ref: call.cut.ref, content: keptTextOf(text) };
            const shown = text.length <= call.cut.cap ? text : excerptOf(text, kept && { ref: kept.ref, keptLength: kept.content.length }, call.cut.cap);
            const item =
                end.outcome === "ok"
                    ? itemOf("call.done", call, { ...base, summary: shown }, kept?.ref ?? end.summary.ref)
                    : itemOf("call.failed", call, { ...base, error: shown }, kept?.ref);
            const ended = unwrapOrThrow(
                await endChildCall(deps.pool, {
                    call: { ...call, childWorkflowId: end.childWorkflowId, executorId: deps.identity().executorId },
                    state: end.outcome === "ok" ? "done" : "failed",
                    usage,
                    item,
                }),
            );
            if (ended === "direct") return ended;
            if (kept !== undefined) {
                const put = await outputs.put({
                    analysisId: call.cut.analysisId,
                    ref: kept.ref,
                    toolName: call.tool,
                    toolCallId: call.toolCallId,
                    content: kept.content,
                    totalLength: text.length,
                    threadId: call.threadId,
                });
                if (put.isErr()) logger.warn("the result of a background call was not kept", { callId: call.callId, ref: kept.ref, errorType: put.error.type });
            }
            return item.wake ? "promoted-wake" : ended;
        },

        wake(threadId) {
            return outside(async () => {
                await deps.wake?.(threadId);
            });
        },

        async drain(timeoutMs) {
            const ends = [...live.values()].map((call) => call.ended);
            if (ends.length > 0) await Promise.race([Promise.all(ends), sleep(timeoutMs)]);
            isDrained = true;
        },
    };
}
