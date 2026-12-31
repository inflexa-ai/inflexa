/**
 * A sub-agent as a child workflow.
 *
 * Inside the body of a workflow, a tool that runs a sub-agent starts one child
 * workflow for each call, with the id `${workflowId}-${toolCallId}`. Each model
 * call and each tool call of the sub-agent is then a step of the child, thus a
 * recovery repeats no completed call, and two sub-agents of one reply run at the
 * same time. A replay of the caller finds the same child by its id.
 *
 * The child writes its frames to its own durable stream, and the stream of the
 * caller names the child, thus the reader of a turn merges the two. The child
 * gives its usage back in its result, and the caller adds it to the total of the
 * turn. Its input holds no credential of a request: the child of a chat turn
 * asks for the credential of its root turn, and the child of a run gets the
 * mandate that its run session carries.
 *
 * Outside a workflow, and inside a step, which cannot start a workflow, the tool
 * runs the body of the sub-agent in its own process.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { closeDurableStream } from "@dbos-inc/vercel-ai";

import type { AgentSession, AuthContext, Identity, Provenance, RunFrame, RunSession, Scope } from "../auth/types.js";
import type { ChatFrame, ChatPartFrame } from "../contracts/chat-events.js";
import type { PauseWaiter, WorkKind, PausePart } from "../contracts/chat-parts.js";
import { DATA_PROFILE_RUN_LITERAL } from "../contracts/data-profile.js";
import { createSubAgentActivityTracker } from "../contracts/subagent-activity.js";
import type { ToolContext } from "../tools/define-tool.js";
import { createCallLock } from "./call-lock.js";
import { CHAT_STREAM_KEY, createTurnStreamWriter, SUB_AGENT_DETACHED_PART, SUB_AGENT_STREAM_PART, subAgentWorkflowId } from "./chat-stream.js";
import {
    BackgroundedCallSignal,
    callTopicOf,
    runOutside,
    type BackgroundCalls,
    type ChildCall,
    type ChildCallMessage,
    type ChildPromotion,
    type WorkEnd,
} from "../background/promote.js";
import { placeholderText } from "../background/kinds.js";
import { errorMessageOf } from "../lib/thrown.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { addChatUsage, type AgentRunUsage } from "./metrics.js";
import { readAfterOutage, type BuildPause } from "../workflows/pause.js";
import type { LoopOptions } from "./run-loop.js";
import { credentialGuard, currentRootTurn, liveAuth, liveIdentity, turnCredentials, withRootTurn } from "./turn-credentials.js";

/** The options of the loop of a sub-agent that the place where it runs decides. */
export type SubAgentLoopOptions = Pick<
    LoopOptions,
    "signal" | "emit" | "toolWriter" | "invocationId" | "turnUsage" | "modelMiddleware" | "pause" | "turnFiles"
>;

/** One call of a sub-agent, as its body sees it. */
export type SubAgentCall<P> = {
    readonly payload: P;
    /** The context of the call, without the model of the caller: each call of the child names its own. Its session is the session of the caller. */
    readonly ctx: Omit<ToolContext, "by">;
    /** Spread these into the options of each loop of the body. */
    readonly loop: SubAgentLoopOptions;
    /** Run a read or a write of the body once: a step in a child workflow, a plain call in a process. */
    readonly durably: <T>(name: string, run: () => Promise<T>) => Promise<T>;
    /**
     * True when this run takes the new operations of a named change of the body. A child workflow that started
     * before the change replays its old operations, thus it gets false. A plain call in a process gets true.
     */
    readonly patched: (name: string) => Promise<boolean>;
    /** The pause of the work of the child, for the build of its agent. Absent in a process. */
    readonly pause?: BuildPause;
    /** The background call of the caller, when the call can move to the background. Absent in a process and in a run. */
    readonly call?: { readonly callId: string; readonly threadId: string };
};

/** The options of a sub-agent. */
export type SubAgentOptions<R> = {
    /** The text of the `call.done` item of a promoted call. Absent: the JSON of the result. */
    readonly summaryOf?: (result: R) => string;
};

export type SubAgentBody<P, R> = (call: SubAgentCall<P>) => Promise<R>;

/** The function that the tool of a sub-agent calls. */
export type SubAgent<P, R> = (payload: P, ctx: ToolContext) => Promise<R>;

/** Make the function of a sub-agent from its name and its body: {@link registerSubAgent}, or {@link inProcessSubAgent}. */
export type SubAgentRegistrar = <P, R>(name: string, body: SubAgentBody<P, R>, options?: SubAgentOptions<R>) => SubAgent<P, R>;

type SubAgentInput<P> = {
    readonly payload: P;
    readonly invocationId: string;
    readonly identity: Identity;
    readonly scope: Scope;
    readonly provenance: Provenance;
    readonly runFrame?: RunFrame;
    /** The mandate of a run session, which can go into a workflow input. A chat turn gives none. */
    readonly auth?: AuthContext;
    readonly rootTurnId?: string;
    /** The call of the child in a turn whose calls can move to the background. */
    readonly call?: ChildCall;
    /** Where a child whose call cannot move sends its end. Absent with `call`, which carries the same facts. */
    readonly replyTo?: Pick<ChildCall, "parentId" | "topic" | "callId">;
};

type ChildEnd<R> = {
    readonly result: R;
    /** The usage of the whole sub-agent, each of its own sub-agents included. */
    readonly turnUsage: AgentRunUsage;
    /** The last sub-agent activity of the call, for the display of the caller. */
    readonly activity?: ChatPartFrame;
};

/** The work that a child belongs to: the turn of a chat turn, or the run of a step or a synthesis. */
export type SubAgentWork = {
    readonly workId: string;
    readonly workKind: WorkKind;
    readonly analysisId: string;
    readonly threadId?: string;
    /** The user id of the person of the work: the `identity.user` of the child, which is the user of the turn or of the run session. */
    readonly userId: string;
    /** The run session of a child of a run, whose credential the pause suspends and the resume renews. */
    readonly runSession?: RunSession;
};

/** Gives the pause of a child, for its build and its loops, which writes its part through `emit`. The assembly gives it. */
export type SubAgentPauses = (work: SubAgentWork, waiter: PauseWaiter, emit: (part: PausePart) => Promise<void>) => BuildPause;

/** The work of a child, from its input. A data profile runs under one constant frame and starts no child, thus it gives none. */
function workOf(input: SubAgentInput<unknown>): SubAgentWork | undefined {
    if (input.scope.kind !== "analysis") return undefined;
    const { analysisId, threadId } = input.scope;
    if (input.rootTurnId !== undefined) return { workId: input.rootTurnId, workKind: "turn", analysisId, threadId, userId: input.identity.user };
    const runFrame = input.runFrame;
    if (runFrame === undefined || runFrame.runId === DATA_PROFILE_RUN_LITERAL) return undefined;
    const runSession =
        input.auth === undefined ? undefined : { identity: input.identity, scope: input.scope, provenance: input.provenance, runFrame, auth: input.auth };
    return { workId: runFrame.runId, workKind: "run", analysisId, userId: input.identity.user, runSession };
}

/**
 * Run a sub-agent in the process of its caller, with no workflow: its loops fold their usage into the total of the
 * caller. A tool factory that a test builds many times takes this registrar, because DBOS registers a name one time.
 */
export function inProcessSubAgent<P, R>(_name: string, body: SubAgentBody<P, R>): SubAgent<P, R> {
    return (payload, ctx) =>
        body({
            payload,
            ctx,
            loop: { signal: ctx.signal, emit: ctx.emit, invocationId: ctx.invocationId, turnUsage: ctx.turnUsage },
            durably: (_name, run) => run(),
            patched: () => Promise.resolve(true),
        });
}

/**
 * The background calls of the process, for the end of a promoted child. The chat turns of the runtime set them before
 * DBOS launches, the same as the host credential of the turns.
 */
let childCalls: BackgroundCalls | undefined;

export function setSubAgentCalls(calls: BackgroundCalls | undefined): void {
    childCalls = calls;
}

/**
 * The longest wait of a call for its child. The call makes one `recv` only: a second wait after a timeout would take
 * its function ids in an order that the timing decides.
 */
const CHILD_WAIT_SECONDS = 7 * 24 * 3600;

/** The statuses of a parent that still waits for the end of its child. */
const WAITING_STATUSES: ReadonlySet<string> = new Set(["PENDING", "ENQUEUED"]);

/**
 * Register a sub-agent as a child workflow, and give the function that its tool calls. Call it one time for each
 * process, before DBOS launches, because DBOS finds the workflow of a recovery by its registered name.
 */
export function registerSubAgent<P, R>(name: string, body: SubAgentBody<P, R>, pauses?: SubAgentPauses, options?: SubAgentOptions<R>): SubAgent<P, R> {
    const workflow = DBOS.registerWorkflow(
        async (input: SubAgentInput<P>): Promise<ChildEnd<R>> => {
            // A child of a chat turn reads the credential of its thread, thus a promoted child keeps it after its turn ended.
            const threadId = input.scope.kind === "analysis" ? input.scope.threadId : undefined;
            const key = input.rootTurnId === undefined || threadId === undefined ? undefined : { threadId, turnId: input.rootTurnId };
            const authOf = (): AuthContext | undefined => input.auth ?? (key === undefined ? undefined : turnCredentials.of(key));
            const session: AgentSession = {
                // The person and the organization belong to the credential, thus both come from the same entry of the cache.
                identity: key === undefined ? input.identity : liveIdentity(() => turnCredentials.identityOf(key.threadId) ?? input.identity),
                scope: input.scope,
                provenance: input.provenance,
                runFrame: input.runFrame,
                // The credential comes at each read, also through a copy of the session, thus a call after a resume of the
                // turn uses the credential that the resume put. A child with no credential makes no model call, thus no
                // adapter reads the empty value.
                auth: liveAuth(authOf),
            };
            // The input holds the provenance of the caller. The body of the sub-agent extends it.
            const caller = { agentId: input.provenance.agentId, callPath: [...input.provenance.callPath] };
            const tracker = createSubAgentActivityTracker();
            // The tracker reads the call of the caller first, thus the activity of the child belongs to that call.
            tracker.track({ type: "tool-started", toolUseId: input.invocationId, name, source: caller }, Date.now());
            let activity: ChatPartFrame | undefined;
            const observe = (frame: ChatFrame): void => {
                activity = tracker.track(frame, Date.now()) ?? activity;
            };
            const writer = createTurnStreamWriter(caller, observe);
            const work = workOf(input);
            const source = { agentId: name, callPath: [...caller.callPath, name] };
            const pause =
                pauses === undefined || work === undefined
                    ? undefined
                    : pauses(work, { kind: "sub-agent", agentId: name }, async (part) => {
                          await writer.emit({ type: "data-pause", source, data: part });
                      });
            // A recovered child replays its model calls, and the usage middleware adds each one again. Thus the total
            // covers the whole child, also after a crash.
            const turnUsage: AgentRunUsage = {};
            // A stop of the caller cancels the child workflow, thus the child has no signal of its own.
            const signal = new AbortController().signal;
            const run = async (): Promise<R> => {
                // A child that a recovery runs in a new process finds no credential in the cache. An async function of the
                // host fills the cache here, and the sync reads of the child take it there. The read is not durable.
                if (input.auth === undefined && key !== undefined) {
                    await readAfterOutage(pause, () => turnCredentials.resolve(key)).catch((failure: unknown) => {
                        if (isWorkflowCancellation(failure)) throw failure;
                    });
                }
                return await body({
                    payload: input.payload,
                    ctx: { invocationId: input.invocationId, session, signal, emit: writer.emit, callLock: createCallLock(), turnUsage },
                    // The text of a sub-agent reaches no surface, thus its model calls write no text to the stream.
                    loop: {
                        signal,
                        emit: writer.emit,
                        toolWriter: writer.toolWriter,
                        invocationId: input.invocationId,
                        turnUsage,
                        modelMiddleware: [credentialGuard(authOf)],
                        pause: pause?.afterFailure,
                    },
                    pause,
                    durably: (stepName, step) => DBOS.runStep(step, { name: stepName }),
                    patched: (patchName) => DBOS.patch(patchName),
                    call: input.call === undefined ? undefined : { callId: input.call.callId, threadId: input.call.threadId },
                });
            };
            const call = input.call;
            const childId = DBOS.workflowID;
            if (childId === undefined) throw new Error("A workflow body runs with no workflow id.");
            // The parent waits on the topic until its first message. The end goes there on each branch, thus a promote
            // that wrote its row but sent nothing does not keep the parent in its wait.
            const sent = { told: false };
            const reply = call ?? input.replyTo;
            const tell = async (message: ChildCallMessage<ChildEnd<R>>): Promise<void> => {
                if (reply === undefined) return;
                await DBOS.send(reply.parentId, message, reply.topic, `end:${reply.callId}`);
                sent.told = true;
            };
            /** Tell the call how the child ended: the parent waits for the result, or the inbox gets the item of the call. */
            const report = async (end: WorkEnd, message: ChildCallMessage<ChildEnd<R>>): Promise<void> => {
                const calls = childCalls;
                if (call === undefined || calls === undefined) {
                    await tell(message);
                    return;
                }
                const branch = await DBOS.runStep(() => calls.endChild({ call, childWorkflowId: childId, usage: turnUsage, ...end }), {
                    name: "sub-agent.end",
                });
                await tell(message);
                if (branch === "promoted-wake") await calls.wake(call.threadId);
            };
            try {
                let result: R;
                try {
                    result = input.rootTurnId === undefined ? await run() : await withRootTurn(input.rootTurnId, run);
                } catch (err) {
                    if (!isWorkflowCancellation(err)) {
                        const error = errorMessageOf(err) ?? "The sub-agent stopped on an error.";
                        await report({ outcome: "error", error }, { kind: "failed", error });
                    }
                    throw err;
                }
                await writer.settle();
                await closeDurableStream(CHAT_STREAM_KEY, "stop");
                const end: ChildEnd<R> = { result, turnUsage, activity };
                await report({ outcome: "ok", summary: { text: options?.summaryOf?.(result) ?? JSON.stringify(result ?? null) } }, { kind: "done", end });
                return end;
            } catch (err) {
                // A child that ends on an error with no message sent, also when its end step throws, still ends the wait of its parent.
                if (!sent.told && !isWorkflowCancellation(err)) {
                    await tell({ kind: "failed", error: errorMessageOf(err) ?? "The sub-agent stopped on an error." });
                } else if (!sent.told && reply !== undefined) {
                    // A cancel by id cancels the child and not its parent, which still waits on the topic of the call. A
                    // canceled workflow refuses each DBOS call, thus the end goes from outside its context. A parent that
                    // is canceled too gets nothing: a recovery resumes both, and the resumed child sends the end. A stop of
                    // the parent sent its own message first, and the one recv of the parent took that one.
                    await runOutside(async () => {
                        const parent = await DBOS.getWorkflowStatus(reply.parentId);
                        if (parent === null || !WAITING_STATUSES.has(parent.status)) return;
                        const canceled: ChildCallMessage<never> = { kind: "failed", error: "The sub-agent was canceled." };
                        await DBOS.send(reply.parentId, canceled, reply.topic, `end:${reply.callId}`);
                    }).catch(() => undefined);
                }
                throw err;
            }
        },
        { name: `sub-agent.${name}` },
    );
    const inProcess = inProcessSubAgent(name, body);

    return async (payload, ctx) => {
        if (!DBOS.isInWorkflow() || DBOS.isInStep()) return inProcess(payload, ctx);
        const parentId = DBOS.workflowID;
        if (parentId === undefined) throw new Error("A workflow body runs with no workflow id.");
        const childId = subAgentWorkflowId(parentId, ctx.invocationId);
        const { auth, ...session } = ctx.session;
        const input: SubAgentInput<P> = {
            payload,
            invocationId: ctx.invocationId,
            identity: session.identity,
            scope: session.scope,
            provenance: session.provenance,
            runFrame: session.runFrame,
            // Only the mandate of a run can go into a workflow input. The credential of a request never does.
            auth: session.runFrame === undefined ? undefined : auth,
            rootTurnId: currentRootTurn(),
        };
        // A call waits on the topic of the call, and a call in a turn whose calls can move to the background also waits
        // for the promote. A workflow that started before the body recorded its `recv` waits for the result of its child.
        const promotion = childCalls === undefined ? undefined : ctx.background;
        if (promotion === undefined && ctx.childReplies !== true) return waitForResult(childId, input, ctx);
        return waitForMessage(childId, parentId, input, ctx, promotion);
    };

    async function waitForResult(childId: string, input: SubAgentInput<P>, ctx: ToolContext): Promise<R> {
        // The start and the wait take their function ids before the first await, thus the parallel calls of one
        // reply keep their order on a replay, and each call finds its own child.
        const started = DBOS.startWorkflow(workflow, { workflowID: childId })(input);
        const ended = DBOS.getResult<ChildEnd<R>>(childId);
        const named = ctx.emit({ type: SUB_AGENT_STREAM_PART, data: { workflowId: childId } });
        const stop = (): void => {
            // A failed cancel leaves the child to run to its end, and the wait below then reads its result.
            started.then(() => DBOS.cancelWorkflow(childId, { cancelChildren: true })).catch(() => undefined);
        };
        ctx.signal.addEventListener("abort", stop, { once: true });
        try {
            // One wait reads the three, thus a cancel that ends the start or the name leaves no rejection unread.
            const [, end] = await Promise.all([started, ended, named]);
            if (end === null) throw new Error(`The sub-agent ${name} gave no result.`);
            return await takeEnd(end, ctx);
        } catch (err) {
            // A stop of the turn cancels the child, and the turn reads the stop, not the cancel of the child.
            if (ctx.signal.aborted) throw ctx.signal.reason ?? new DOMException("The turn was stopped.", "AbortError");
            throw err;
        } finally {
            ctx.signal.removeEventListener("abort", stop);
        }
    }

    async function takeEnd(end: ChildEnd<R>, ctx: ToolContext): Promise<R> {
        if (ctx.turnUsage !== undefined) addChatUsage(ctx.turnUsage, end.turnUsage);
        if (end.activity !== undefined) await ctx.emit({ type: end.activity.type, data: end.activity });
        return end.result;
    }

    async function waitForMessage(
        childId: string,
        parentId: string,
        input: SubAgentInput<P>,
        ctx: ToolContext,
        promotion: ChildPromotion | undefined,
    ): Promise<R> {
        const topic = callTopicOf(ctx.invocationId);
        const callId = `${parentId}:${ctx.invocationId}`;
        const call: ChildCall | undefined =
            promotion === undefined
                ? undefined
                : {
                      callId,
                      parentId,
                      topic,
                      threadId: promotion.turn.threadId,
                      turnId: promotion.turn.turnId,
                      toolCallId: ctx.invocationId,
                      tool: promotion.tool,
                      cut: promotion.cut,
                  };
        // The start and the wait take their function ids before the first await, thus the parallel calls of one
        // reply keep their order on a replay. The one `recv` takes the first message of the topic: the end of the
        // child, the promote of the turn, or the stop. It records the message in the same transaction, thus a replay
        // takes the same branch.
        const started = DBOS.startWorkflow(workflow, { workflowID: childId })(
            call === undefined ? { ...input, replyTo: { parentId, topic, callId } } : { ...input, call },
        );
        const received = DBOS.recv<ChildCallMessage<ChildEnd<R>>>(topic, CHILD_WAIT_SECONDS);
        const named = ctx.emit({ type: SUB_AGENT_STREAM_PART, data: { workflowId: childId } });
        const stop = (): void => {
            // A failed cancel leaves the child to run to its end, and its end then gives the message.
            started.then(() => DBOS.cancelWorkflow(childId, { cancelChildren: true })).catch(() => undefined);
            const message: ChildCallMessage<never> = { kind: "stopped" };
            void runOutside(() => DBOS.send(parentId, message, topic, `stop:${childId}`)).catch(() => undefined);
        };
        ctx.signal.addEventListener("abort", stop, { once: true });
        const stopWaiting = new AbortController();
        if (promotion !== undefined && call !== undefined) {
            void promotion
                .whenPromoted(stopWaiting.signal)
                .then(() => (stopWaiting.signal.aborted ? undefined : promotion.promote(call, childId)))
                .catch(() => undefined);
        }
        try {
            // One wait reads the three, thus a cancel that ends the start or the name leaves no rejection unread.
            const [, message] = await Promise.all([started, received, named]);
            stopWaiting.abort();
            if (message === null) throw new Error(`The sub-agent ${name} gave no result in its time.`);
            switch (message.kind) {
                case "done":
                    return await takeEnd(message.end, ctx);
                case "failed":
                    throw new Error(message.error);
                case "stopped":
                    // A promote can write its row after the stop: the row then ends here, and no item goes out.
                    if (childCalls !== undefined && call !== undefined) {
                        const calls = childCalls;
                        await DBOS.runStep(() => calls.cancelChild(callId), { name: "sub-agent.cancel-row" });
                    }
                    throw ctx.signal.reason ?? new DOMException("The turn was stopped.", "AbortError");
                case "promote":
                    // Only the promotion of the call sends a promote.
                    if (promotion === undefined) throw new Error(`The sub-agent ${name} got a promote with no promotion.`);
                    // The child continues, and its end puts the item of the call. The read of the turn stops its merge here.
                    await ctx.emit({ type: SUB_AGENT_DETACHED_PART, data: { workflowId: childId } });
                    throw new BackgroundedCallSignal({
                        kind: "backgrounded",
                        callId,
                        shortId: message.shortId,
                        text: placeholderText(promotion.tool, message.shortId),
                    });
                default: {
                    const exhaustive: never = message;
                    throw new Error(`unknown message of a call: ${JSON.stringify(exhaustive)}`);
                }
            }
        } catch (err) {
            // A stop of the turn cancels the child, and the turn reads the stop, not the cancel of the child.
            if (ctx.signal.aborted && !(err instanceof BackgroundedCallSignal))
                throw ctx.signal.reason ?? new DOMException("The turn was stopped.", "AbortError");
            throw err;
        } finally {
            stopWaiting.abort();
            ctx.signal.removeEventListener("abort", stop);
        }
    }
}
