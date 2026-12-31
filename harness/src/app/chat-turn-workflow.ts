/**
 * The chat turn as a DBOS workflow.
 *
 * The host opens a turn in its request: the harness checks the thread, resolves
 * the agent, claims the thread for the turn, and starts the workflow. The
 * workflow input holds ids and settings, the sanitized user text, and no
 * credential. The live credential stays in the memory of the process, and the
 * function of the host gives it to a turn that a recovery runs in a new process.
 *
 * The body prepares the opening in one step, reads the view of the thread up to
 * the last row before the turn, and runs the turn of `chat-turn.ts` with the
 * transport of a workflow: each model call and each tool call is a step, each
 * write of the turn is a step with a key, and the frames go to the durable
 * stream of the workflow. A host reads them with `read`.
 */

import type { TurnAgent } from "../agents/turn-agent.js";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { closeDurableStream } from "@dbos-inc/vercel-ai";
import { z } from "zod";

import type { TokenUsageRollup } from "../contracts/usage.js";
import type { ChatErrorEvent, ChatFrame, EventSource, FinishEvent } from "../contracts/chat-events.js";
import { attachedOf, type TurnReference } from "../contracts/turn-references.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { createConversationDisplayRecorder } from "../memory/conversation-display-recorder.js";
import { createThreadHistory } from "../memory/thread-history.js";
import { createThreadStore, type ThreadType } from "../memory/thread-store.js";
import { createPostgresMemory } from "../memory/postgres-memory.js";
import type { PromptCachePolicy } from "../providers/types.js";
import { closeOpenTurnRecords, recordThreadProject, releaseThreadOfTurn } from "../state/active-turns.js";
import {
    claimThreadForUser,
    claimThreadForWake,
    DEFAULT_WAKE_CAP_PER_HOUR,
    releaseThread,
    releaseThreadWith,
    holdWakeItem,
    holdWakeItems,
    threadsWithWakeItems,
} from "../inbox/claim.js";
import { inboxItemOf, messageAuthorOf, messageReferencesOf, withTurnStart, type TurnOrigin } from "../memory/ai-sdk-message-storage.js";
import type { LoopMessage } from "../loop/types.js";
import { createInboxHub, createInterruptHub, type InboxHub, type InterruptHub } from "../inbox/hub.js";
import { firstItemKind, hasNewItems, putItem, readItemState, returnUnstoredItems, withdrawItem, type ItemPayload, type WithdrawCause } from "../inbox/items.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { defaultKindRegistry, type KindRegistry } from "../inbox/kinds.js";
import { sendSignal, type SignalListener } from "../inbox/signals.js";
import {
    createThreadWatches,
    readThread,
    readThreadCursor,
    type ReadThreadOptions,
    type ThreadCursor,
    type ThreadEvent,
    type ThreadWatches,
} from "./thread-stream.js";
import { readAttention, type Attention } from "./attention.js";
import { instancesOf, runAgentsOfThread, stepInstancesOfRuns, type AgentInstance } from "../state/agent-instances.js";
import type { RunAgentTurns } from "../agents/run-agent-turn.js";
import { createTurnInbox } from "./turn-inbox.js";
import { chatFrameOfPart, readCallParts } from "../background/call-parts.js";
import { backgroundOf, type BackgroundItem } from "../background/descriptor.js";
import { endCall, PROCESS_INCARNATION, promotedChildrenOf, readCall as readCallRow, type CallEnd, type CallState } from "../background/call-rows.js";
import { createBackgroundCalls, keepGapsOf, runOutside, signalTargetOfCall, type BackgroundCalls } from "../background/promote.js";
import { setSubAgentCalls } from "../loop/sub-agent.js";
import { clearPausesOfWork } from "../state/paused-work.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { buildPausing, readAfterOutage, workPause, type InPlacePause } from "../workflows/pause.js";
import type { WaitTimes } from "../workflows/wait-in-place.js";
import type { AskReply } from "../tools/approval/contract.js";
import type { AnswerOutcome } from "../tools/approval/queries.js";
import { DEFAULT_ASK_WAIT_SECONDS, sendAskAnswer, workflowApproval } from "../tools/approval/workflow-approval.js";
import { stepUuid } from "../tools/workspace/edit-file.js";
import {
    openScopeRefusal,
    openThread,
    readLastActivityAt,
    readTurnContext,
    runOpenTurn,
    userTextOf,
    type ChatTurnOutcome,
    type ChatTurnRan,
    type ChatTurnRefusal,
    type ChatTurnSession,
    type RunChatTurnDeps,
    type TurnTransport,
} from "./chat-turn.js";
import { CHAT_STREAM_KEY, createTurnStreamWriter, readChatTurn, type TurnFrame } from "../loop/chat-stream.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import { credentialGuard, liveAuth, liveIdentity, turnCredentials, withRootTurn, type CredentialFor } from "../loop/turn-credentials.js";
import { assembleMessages, loadHistoryView, memoryOrgGuard, reauthorizeMemoryCards, sanitizedUserMessage } from "./message-assembly.js";
import { canonicalTurnReferences, parseStoredTurnReferences, sanitizeTurnReferences } from "./turn-references.js";
import { analysisScopeOf, type AuthContext, type Identity, type RequestSession } from "../auth/types.js";
import { followScopeProject } from "./analysis-project.js";
import { getAnalysisProject } from "../state/outputs.js";
import { HostOutage, hostFailureOf } from "../catalog/sign-in.js";

/** The name of the turn workflow. */
export const CHAT_TURN_WORKFLOW = "chat-turn";

/** The input of a turn workflow: ids and settings, with no history and no credential. */
export type ChatTurnInput = {
    readonly turnId: string;
    readonly analysisId: string;
    readonly projectId: string;
    readonly threadId: string;
    readonly threadType: ThreadType;
    /** The user text after the sanitization of the opening. */
    readonly userText: string;
    /** Sanitized typed references attached to the opening user message. */
    readonly references?: readonly TurnReference[];
    readonly userId: string;
    /** Organization id of the person who opened the turn (`session.identity.org`). Absent on wake turns. */
    readonly orgId?: string;
    readonly author?: string;
    readonly startedAtMs: number;
    readonly promptCache?: PromptCachePolicy;
    /** The inbox item of the user message. Absent in the input of a turn that started before the inbox. */
    readonly openingItemId?: string;
    /** What started the turn. Absent: a message of a person. A wake turn whose first item is a message of a person has `user`. */
    readonly origin?: TurnOrigin;
    /**
     * True for a wake turn: an item of the inbox opens it, with no user message in its input, and `userText` is empty.
     * Absent in the input of a wake turn that started before the flag, whose origin is `notification`.
     */
    readonly wake?: boolean;
};

/** How a turn workflow ended. */
export type ChatTurnEnd = {
    readonly status: "done" | "aborted" | "failed";
    /** The text of a failure. */
    readonly reason?: string;
    /**
     * The machine code of a failure: `provider` or `internal`. A turn with no workflow also gives the suspend reason of
     * the host, `credential`, or `outage`, because only a workflow can pause on them.
     */
    readonly code?: string;
    readonly durationMs: number;
    /** True when the opening of the turn landed. */
    readonly opened: boolean;
    /** The stop reason of the root loop of a turn that ran to its end, for example `content-filter`. */
    readonly finishReason?: string;
    /** The word of the endpoint for the stop, when the provider captured one. */
    readonly rawFinishReason?: string;
    readonly turnUsage?: TokenUsageRollup;
    /** The final text of a run that returned. */
    readonly fallbackText?: string;
    /** True when rows of the turn or its close did not land. */
    readonly storeFailed?: boolean;
};

/**
 * The hook of the host at the start of a turn, a turn of a person and a wake turn alike. The process that runs the turn
 * calls it at least once, and once for each process that runs the turn, before the first model request. A throw at
 * the first call fails the turn before its open, and the turn writes no row. A recovery keeps the answer of the first
 * call. A `HostOutage` is no answer: the turn waits and calls the hook again.
 */
export type OnTurnStarted = (turn: {
    readonly analysisId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly origin: TurnOrigin;
}) => void | Promise<void>;

/** The values of a turn that a host opens. */
export type OpenChatTurnRequest = {
    readonly analysisId: string;
    readonly threadId: string;
    /**
     * The id of the user message, which the host makes. It is the id of the inbox item of the message, and a second
     * open with the same id changes nothing and gives the result of the first open.
     */
    readonly messageId: string;
    readonly userInput: string;
    /** Optional typed references attached to this user message apart from `userInput`. */
    readonly references?: readonly TurnReference[];
    /** Who sent the user message. */
    readonly author?: string;
    /** When the host got the message. Absent counts from the open. */
    readonly startedAtMs?: number;
    readonly promptCache?: PromptCachePolicy;
};

export type ChatTurnStart =
    | { readonly kind: "started"; readonly turnId: string; readonly itemId: string; readonly agent: TurnAgent }
    | ChatTurnRefusal
    /** A turn runs on the thread. The message is in the inbox of the thread, and that turn takes it at its next boundary. */
    | { readonly kind: "queued"; readonly turnId: string; readonly itemId: string };

/** The chat turns of a runtime, as a host uses them. */
export type ChatTurns = {
    /**
     * Open a turn and start its workflow. A refusal comes back before the turn writes a row. A thread with a turn that
     * runs gets the message through its inbox, and the open gives `queued`.
     */
    open(session: ChatTurnSession, request: OpenChatTurnRequest): Promise<ChatTurnStart>;
    /**
     * The frames of a turn from its start or from an offset, live, until the turn ends. A second read gives the same
     * frames. Each frame carries the offset of its record, and a read from that offset gives the frame again.
     */
    read(turnId: string, options?: { readonly offset?: number }): AsyncGenerator<TurnFrame>;
    /**
     * Interrupt the model request in flight of a turn, at any point before its first tool call, when the inbox of the
     * thread holds a new item. The turn takes the items and sends the request again in the same recorded step, and the
     * text of the interrupted request goes. The tools of the turn continue. A turn of a different process gets the
     * interrupt through its signal, and the result is then `sent`.
     */
    interrupt(turnId: string): Promise<TurnInterrupt>;
    /** Stop a turn. The turn closes as `aborted`. */
    stop(turnId: string): Promise<void>;
    /** Answer an ask. The turn that waits for it gets the answer, in the process that runs it. */
    answer(askId: string, reply: AskReply): Promise<AnswerOutcome>;
    /** How a turn ended, when its workflow ends. `null` for a turn whose workflow was canceled or failed. */
    outcome(turnId: string): Promise<ChatTurnEnd | null>;
    /**
     * Stop one background call. The stop of a turn keeps its background calls, thus this is the only stop of a call.
     * The call ends as `canceled`, and the inbox of its thread gets a `call.canceled` item that wakes nothing.
     */
    stopCall(callId: string): Promise<CallStop>;
    /** The frames of a background call after its promote, live, until the call ends. A second read gives the same frames. */
    readCall(callId: string): AsyncGenerator<ChatFrame>;
    /**
     * Withdraw a message of a person that no turn took yet, for example a queued message that the person takes back. A
     * message that a turn took gives `not_new`, and an id that names no message of the thread gives `not_found`.
     */
    withdraw(threadId: string, messageId: string): Promise<MessageWithdraw>;
    /** The running background items of a thread, then the items that ended in the last 24 hours, the newest start first. */
    backgroundOf(threadId: string): Promise<BackgroundItem[]>;
    /**
     * The events of a thread across its turns, live, until the signal aborts: each turn with its frames, the delivery
     * state of each inbox item, and each change of a background call. Each event carries the cursor after it.
     */
    readThread(threadId: string, options: ReadThreadOptions): AsyncGenerator<ThreadEvent>;
    /**
     * The cursor after the latest turn record of a thread. A client reads it before the page of the thread, and it opens
     * the stream with it, thus it misses no turn that ended between the page and the stream.
     */
    threadCursor(threadId: string): Promise<ThreadCursor>;
    /** Why the thread waits for a person: an approval, or a message that waits for a turn. `null`: it waits for nobody. */
    attentionOf(threadId: string): Promise<Attention | null>;
    /**
     * The agent instances of a thread: the handle, the kind, the thread of each one, and its state. Then the run agents
     * of the runs that the thread launched and the run agents of the running runs, each with its run and its steps as children.
     */
    instancesOf(threadId: string): Promise<InstanceView[]>;
};

/**
 * An agent instance of a thread, as a host lists it. A run agent carries its run, and its step instances as children.
 * A step whose turn waits for the answer of its ask has the state `asking`.
 */
export type InstanceView = Pick<AgentInstance, "handle" | "kind" | "threadId" | "state" | "generation" | "lastActiveAt"> & {
    readonly runId?: string;
    /** The ended steps of the run of a run agent against the steps of its plan. */
    readonly steps?: { readonly ended: number; readonly total: number };
    readonly children?: readonly InstanceView[];
};

/** `sent`: a different process runs the turn, and it decides. The stream of the thread shows the result. */
export type TurnInterrupt = { readonly kind: "interrupted" } | { readonly kind: "sent" } | { readonly kind: "no_request" } | { readonly kind: "not_found" };

export type MessageWithdraw = { readonly kind: "withdrawn" } | { readonly kind: "not_new" } | { readonly kind: "not_found" };

export type CallStop = { readonly kind: "stopped" } | { readonly kind: "ended"; readonly state: CallState } | { readonly kind: "not_found" };

/** The parts of a call that one read of its channel gives at most. */
const CALL_PART_PAGE = 100;
/** The wait between two reads of the channel of a call that runs. */
const CALL_PART_POLL_MS = 250;

export type ChatTurnWorkflowDeps = RunChatTurnDeps & {
    /**
     * The credential of a turn that the process did not open, for example after a restart. A host with one fixed
     * credential gives it for each turn. Absent, or `undefined` for a turn: the turn pauses with the cause `credential`
     * before its next model call, until a resume gives a credential.
     */
    readonly credentialFor?: CredentialFor;
    /** The delays of the timer of an outage. Absent: the default of the pause. */
    readonly pauseRetryDelaysMs?: readonly number[];
    readonly waitTimes?: WaitTimes;
    /** How long a turn waits for the answer of an ask. Absent: {@link DEFAULT_ASK_WAIT_SECONDS}. */
    readonly askWaitSeconds?: number;
    /** The listener of the signals from other processes. Absent: a message reaches only a turn of this process at once. */
    readonly signals?: () => SignalListener;
    /** The kinds of the inbox. Absent: the kinds of the harness. */
    readonly inboxKinds?: KindRegistry;
    /** The watches of the threads, which the assembly shares with `wait`. Absent: the turns make their own. */
    readonly watches?: ThreadWatches;
    /** The lease of a background call. Absent: the default of the background calls. */
    readonly backgroundLeaseMs?: number;
    /** The time limit of a background call. Absent: a background call has no time limit. */
    readonly backgroundDeadlineMs?: number;
    /** The cap of the wake turns of a thread in each hour. Absent: {@link DEFAULT_WAKE_CAP_PER_HOUR}. */
    readonly wakeCapPerHour?: number;
    /** See {@link OnTurnStarted}. Absent: each turn starts. */
    readonly onTurnStarted?: OnTurnStarted;
    /** Keeps the start of each conversation, and the gap of each background call with no process. Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "record" | "recordIn">;
    /** The wake turns of the run agents. Absent: an item that wakes a run agent thread starts no turn. */
    readonly runAgentTurns?: RunAgentTurns;
};

/** The wait of a wake turn before its first take, thus a burst of items gives one turn. */
const WAKE_COALESCE_MS = 300;

/** The cause of a resend of a withdrawn message, for each cause of the withdraw. */
const WITHDRAW_CAUSE_TEXT: Readonly<Record<WithdrawCause, string>> = {
    stop: "A stop of its turn withdrew the message.",
    host: "The host withdrew the message.",
    refused: "The host refused the start of the turn of the message.",
    failed_open: "An earlier open of the message failed.",
};

/** The patch of the turn body that calls the turn-start hook. A turn that started before it replays with no call. */
const TURN_STARTED_PATCH = "turn-started-hook";

/** The step that records the answer of the host at the start of a turn. */
const TURN_STARTED_STEP = "chat-turn.started";

/** The first steps of a turn, which include the step of its start. */
const START_STEPS = 5;

/** Whether the host let the turn start. Before that, the turn did no work. */
async function passedStart(turnId: string): Promise<boolean> {
    const steps = await DBOS.listWorkflowSteps(turnId, { limit: START_STEPS });
    return steps?.some((step) => step.name === TURN_STARTED_STEP && (step.output ?? null) === null && step.error === null) === true;
}

/** The patch of the turn body that takes the inbox. A turn that started before it replays with no take. */
const THREAD_INBOX_PATCH = "thread-inbox";

/** The patch of the turn body that emits `message-start` for every user message in a wake burst. */
const WAKE_BURST_USER_FRAMES_PATCH = "wake-burst-user-frames";

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["PENDING", "ENQUEUED"]);

/** The claims of one wake at most. Each pass that finds an ended turn abandons one item. */
const WAKE_CLAIM_PASSES = 10;

/** The part of the stored input of a turn workflow that the stop of a turn reads. */
const StoredTurnInputSchema = z.tuple([z.looseObject({ threadId: z.string(), openingItemId: z.string().optional(), wake: z.boolean().optional() })]);

/** The chat turns of a runtime, and the background calls of their process, which the runtime sweeps and drains. */
export type RegisteredChatTurns = ChatTurns & {
    readonly background: BackgroundCalls;
    /** Claim each thread with a new item that wakes, for the items of a claim that a crash cut. Gives the count of the threads. */
    readonly wakeWaiting: () => Promise<number>;
    /** Start a wake turn on a free thread whose inbox holds an item that wakes. Run it outside each DBOS context. */
    readonly wakeThread: (threadId: string) => Promise<void>;
};

/** The wakes of the boot sweep that run at the same time. */
const WAKE_SWEEP_WIDTH = 4;

/**
 * Register the turn workflow and give the chat turns of the runtime. Call it before DBOS launches, because DBOS
 * finds the workflow of a recovery by its registered name.
 */
export function registerChatTurns(deps: ChatTurnWorkflowDeps): RegisteredChatTurns {
    const logger = (deps.logger ?? createNoopLogger()).named("harness.chat");
    // The live credential of each turn that this process opened, and the stop of each turn that this process runs.
    const controls = new Map<string, AbortController>();
    turnCredentials.setHostCredential(deps.credentialFor, deps.logger);
    const hub = createInboxHub();
    const interrupts = createInterruptHub();
    // The thread of each turn that this process runs.
    const threadsOfTurns = new Map<string, string>();
    const watches = deps.watches ?? createThreadWatches(deps.signals);
    const kinds = deps.inboxKinds ?? defaultKindRegistry();
    const background = createBackgroundCalls({
        pool: deps.pool,
        registry: kinds,
        identity: () => ({ executorId: DBOS.executorID, incarnation: PROCESS_INCARNATION }),
        signals: deps.signals,
        leaseMs: deps.backgroundLeaseMs,
        deadlineMs: deps.backgroundDeadlineMs,
        logger: deps.logger,
        wake: (threadId) => wakeThread(threadId),
        provRecorder: deps.provRecorder,
    });
    setSubAgentCalls(background);
    // A message of the user reaches the turn: the request before its first token starts again, and each running call
    // that can move goes to the background.
    const messageFor = (turnId: string): void => {
        hub.notify(turnId);
        background.promotes.promote(turnId);
    };

    const workflow = DBOS.registerWorkflow(
        async (input: ChatTurnInput): Promise<ChatTurnEnd> => {
            const controller = new AbortController();
            let unsubscribe: (() => void) | undefined;
            try {
                controls.set(input.turnId, controller);
                threadsOfTurns.set(input.turnId, input.threadId);
                // A message or an interrupt from another process reaches the turn through the listener of this process.
                unsubscribe = await deps
                    .signals?.()
                    .subscribe(signalTargetOfTurn(input.turnId), (signal) =>
                        signal.kind === "interrupt" ? interrupts.interrupt(input.turnId) : messageFor(input.turnId),
                    );
                return await withRootTurn(input.turnId, () =>
                    runTurnWorkflow({ ...deps, hub, interrupts, kinds, background, wakeThread, cancelTurn }, input, controller.signal),
                );
            } finally {
                unsubscribe?.();
                background.promotes.clear(input.turnId);
                controls.delete(input.turnId);
                threadsOfTurns.delete(input.turnId);
                interrupts.clear(input.turnId);
            }
        },
        { name: CHAT_TURN_WORKFLOW },
    );

    /**
     * The result of an earlier open of the same message: its turn when the open started one, or the turn that took the
     * message. `undefined` for a message that is still new, thus the open continues with the claim, as the first open
     * did. An id that names a message of a different thread or with a different text is in use.
     */
    const resentOpen = async (request: {
        readonly turnId: string;
        readonly itemId: string;
        readonly threadId: string;
        readonly text: string;
        readonly references?: readonly TurnReference[];
    }): Promise<{ readonly kind: "started"; readonly turnId: string; readonly itemId: string } | ChatTurnStart | undefined> => {
        const { turnId, itemId } = request;
        const state = await readItemState(deps.pool, itemId);
        if (state.isErr()) return { kind: "prepare_failed", cause: state.error };
        if (state.value === null) return { kind: "prepare_failed", cause: new Error("the message was withdrawn during open") };
        const storedRefs = parseStoredTurnReferences(state.value.references);
        if (
            state.value.threadId !== request.threadId ||
            state.value.text !== request.text ||
            canonicalTurnReferences(storedRefs) !== canonicalTurnReferences(request.references)
        ) {
            return { kind: "message_id_in_use" };
        }
        if ((await DBOS.getWorkflowStatus(turnId)) !== null) return { kind: "started", turnId, itemId };
        if (state.value.state === "new") return undefined;
        if (state.value.state === "withdrawn") return { kind: "prepare_failed", cause: new Error(WITHDRAW_CAUSE_TEXT[state.value.withdrawnCause ?? "stop"]) };
        return { kind: "queued", turnId: state.value.takenByTurn ?? turnId, itemId };
    };

    const stillRuns = async (turnId: string): Promise<boolean> => {
        const status = await DBOS.getWorkflowStatus(turnId);
        return status !== null && ACTIVE_STATUSES.has(status.status);
    };

    /** End a turn from outside its body: the cancel ends the workflow and its sub-agents, and the harness closes its records. */
    async function cancelTurn(turnId: string): Promise<void> {
        const status = await DBOS.getWorkflowStatus(turnId);
        if (status === null || !ACTIVE_STATUSES.has(status.status)) return;
        const input = StoredTurnInputSchema.safeParse(status.input);
        // A wake turn that did not pass its start waits for the host, and the next item would start the next waiting turn.
        // The hold comes before the cancel, because a wake can claim the thread of a canceled turn. A failed hold fails the
        // stop, and the turn waits on.
        if (input.success && input.data[0].wake === true && !(await passedStart(turnId))) {
            unwrapOrThrow(await holdWakeItems(deps.pool, input.data[0].threadId, turnId));
        }
        // A promoted child continues after the stop of its turn, thus the cancel of the turn leaves its children, and
        // each child that the call table does not name gets its own cancel.
        await DBOS.cancelWorkflow(turnId);
        const children = await DBOS.listWorkflows({ parentWorkflowID: turnId, status: ["PENDING", "ENQUEUED"], loadInput: false, loadOutput: false });
        const promoted = new Set(
            unwrapOrThrow(
                await promotedChildrenOf(
                    deps.pool,
                    children.map((child) => child.workflowID),
                ),
            ),
        );
        await Promise.all(
            children.filter((child) => !promoted.has(child.workflowID)).map((child) => DBOS.cancelWorkflow(child.workflowID, { cancelChildren: true })),
        );
        const cleared = await clearPausesOfWork(deps.pool, turnId);
        if (cleared.isErr()) logger.warn("the pauses of a canceled turn did not clear", { turnId, op: cleared.error.op });
        if (!input.success) return;
        const [{ threadId, openingItemId }] = input.data;
        // A stop before the first take finds the message of the turn new, and a wake must not run it again.
        if (openingItemId !== undefined) {
            const withdrawn = await withdrawItem(deps.pool, threadId, openingItemId, { cause: "stop" });
            if (withdrawn.isErr()) logger.warn("the message of a canceled turn was not withdrawn", { turnId, op: withdrawn.error.op });
        }
        const closed = await closeOpenTurnRecords(deps.pool, threadId);
        if (closed.isErr()) logger.warn("the record of a canceled turn did not close", { turnId, op: closed.error.op });
        // A cancel between the take and the store of the items loses them, thus they return to the inbox.
        const returned = await returnUnstoredItems(deps.pool, threadId, turnId);
        if (returned.isErr()) logger.warn("the items of a canceled turn did not return", { turnId, op: returned.error.op });
        await releaseThreadOfTurn(deps.pool, threadId, turnId).unwrapOr(undefined);
        // The canceled turn never reaches its own wake, thus the items that wait claim the free thread here.
        await wakeThread(threadId);
    }

    /**
     * Start a wake turn for the items of a free thread. The claim reads the credential of the thread and the cap of
     * the hour first. It runs outside each DBOS context, thus the turn is no child of the work that woke it.
     */
    async function wakeThread(threadId: string): Promise<void> {
        const known = await createThreadStore(deps.pool).getThread(threadId);
        const threadType = known.isOk() ? known.value?.threadType : undefined;
        // A step has one turn, the workflow of its step, thus nothing wakes it.
        if (threadType === "step") return;
        // A run agent runs under the session of its run, thus its thread needs no credential of the host.
        let credential = threadType === "run";
        try {
            if (!credential) credential = (await turnCredentials.resolve({ threadId }, { hostFirst: true })) !== undefined;
        } catch (error) {
            logger.warn("the credential of a thread could not be read", { threadId, ...logger.errorFields(error) });
            // The turn reads the credential again and waits out the outage. Only a turn that starts can wait: the id of a
            // wake turn comes from its item, thus a turn that ended cannot start again for the same item.
            credential = hostFailureOf(error) instanceof HostOutage;
        }
        const hasCredential = (): boolean => credential;
        let turnId: string | undefined;
        for (let pass = 0; pass < WAKE_CLAIM_PASSES && turnId === undefined; pass += 1) {
            const claim = await claimThreadForWake(deps.pool, {
                threadId,
                capPerHour: deps.wakeCapPerHour ?? DEFAULT_WAKE_CAP_PER_HOUR,
                hasCredential,
                stillRuns,
            });
            if (claim.isErr()) {
                logger.warn("the wake of a thread failed", { threadId, op: claim.error.op });
                return;
            }
            if (claim.value.kind !== "claimed") return;
            const claimed = claim.value.turnId;
            const status = await DBOS.getWorkflowStatus(claimed);
            if (status === null || ACTIVE_STATUSES.has(status.status)) {
                turnId = claimed;
                continue;
            }
            // The wake turn of the item ended before it took the item, thus the item waits for a person and the claim runs again.
            logger.warn("the item of an ended wake turn waits for the next turn of a person", { threadId, turnId: claimed });
            const held = await holdWakeItem(deps.pool, threadId, claim.value.itemId).andThen(() => releaseThread(deps.pool, threadId, claimed, "always"));
            if (held.isErr()) {
                logger.warn("the item of an ended wake turn was not held", { threadId, turnId: claimed, op: held.error.op });
                return;
            }
        }
        if (turnId === undefined) return;
        const thread = await createThreadStore(deps.pool).getThread(threadId);
        if (thread.isErr() || thread.value === null) {
            await releaseThread(deps.pool, threadId, turnId, "always").unwrapOr(undefined);
            return;
        }
        if (thread.value.threadType === "run") {
            try {
                if (deps.runAgentTurns === undefined) throw new Error("The runtime runs no run agent.");
                await deps.runAgentTurns.start({ threadId, turnId, analysisId: thread.value.analysisId });
            } catch (cause) {
                logger.warn("a turn of a run agent did not start", { threadId, turnId, ...logger.errorFields(cause) });
                await releaseThread(deps.pool, threadId, turnId, "always").unwrapOr(undefined);
            }
            return;
        }
        // A wake turn takes its scope from the current analysis project when recorded, falling back to the thread project.
        // A thread with no project holds its items until the next turn of a person.
        let projectId = thread.value.projectId;
        if (projectId === null) {
            logger.warn("the items of a thread with no project wait for the next turn of a person", { threadId, turnId });
            await releaseThread(deps.pool, threadId, turnId, "always").unwrapOr(undefined);
            return;
        }
        const currentProject = await getAnalysisProject(deps.pool, thread.value.analysisId);
        if (currentProject.isErr()) {
            logger.warn("the current project of an analysis could not be read for a wake turn", {
                threadId,
                turnId,
                analysisId: thread.value.analysisId,
                op: currentProject.error.op,
            });
            await releaseThread(deps.pool, threadId, turnId, "always").unwrapOr(undefined);
            return;
        }
        if (currentProject.value !== null) projectId = currentProject.value;
        // The turn takes its items in the order of the take, thus the first of them names the origin of the turn.
        const opener = await firstItemKind(deps.pool, threadId);
        if (opener.isErr()) logger.warn("the first item of a wake turn could not be read", { threadId, turnId, op: opener.error.op });
        const cachedIdentity = turnCredentials.identityOf(threadId);
        const input: ChatTurnInput = {
            turnId,
            analysisId: thread.value.analysisId,
            projectId,
            threadId,
            threadType: thread.value.threadType,
            userText: "",
            userId: cachedIdentity?.user ?? thread.value.userId,
            orgId: cachedIdentity?.org,
            startedAtMs: Date.now(),
            origin: opener.isOk() && opener.value === "user.message" ? "user" : "notification",
            wake: true,
        };
        try {
            await DBOS.startWorkflow(workflow, { workflowID: turnId })(input);
        } catch (cause) {
            logger.warn("a wake turn did not start", { threadId, turnId, ...logger.errorFields(cause) });
            await releaseThread(deps.pool, threadId, turnId, "always").unwrapOr(undefined);
        }
    }

    return {
        background,
        wakeThread,
        async wakeWaiting() {
            const threads = await threadsWithWakeItems(deps.pool);
            if (threads.isErr()) {
                logger.warn("the read of the threads with items that wake failed", { op: threads.error.op });
                return 0;
            }
            const woken = await allWithConcurrency(
                threads.value.map((threadId) => async () => {
                    try {
                        await wakeThread(threadId);
                        return true;
                    } catch (error) {
                        logger.warn("the wake of a waiting thread failed", { threadId, ...logger.errorFields(error) });
                        return false;
                    }
                }),
                WAKE_SWEEP_WIDTH,
            );
            return woken.filter(Boolean).length;
        },
        async open(session, request) {
            const scopeRefused = openScopeRefusal(session.scope, request.analysisId);
            if (scopeRefused !== undefined) return { kind: "scope_refused", reason: scopeRefused };
            const checkedRefs = sanitizeTurnReferences(request.references);
            if (checkedRefs.isErr()) return { kind: "invalid_references", reason: checkedRefs.error };
            const references = checkedRefs.value;
            const scope = analysisScopeOf(session.scope);
            const { projectId } = scope;
            const startedAtMs = request.startedAtMs ?? Date.now();
            let threadType: ThreadType;
            try {
                const opened = await openThread(deps, request, session);
                if (opened.kind !== "ok") return opened;
                threadType = opened.threadType;
            } catch (cause) {
                return { kind: "prepare_failed", cause };
            }
            const agent = deps.agents.forThread(threadType);
            if (agent.isErr()) return { kind: "agent_unresolved", threadType };
            // Record the project on the thread as a fallback when no analysis project row exists yet.
            const recorded = await recordThreadProject(deps.pool, request.threadId, projectId);
            if (recorded.isErr()) return { kind: "prepare_failed", cause: recorded.error };
            await followScopeProject(deps.pool, scope, logger);

            const itemId = request.messageId;
            const turnId = turnIdOfMessage(request.threadId, itemId);
            const userText = userTextOf(sanitizedUserMessage(request.userInput));
            // The message goes into the inbox before the claim. Thus a turn that releases the thread at the same time
            // finds the message, or the claim finds a free thread.
            const payload: ItemPayload = { messageId: itemId, text: userText };
            if (request.author !== undefined) payload.author = request.author;
            if (references !== undefined) payload.references = references;
            const item = kinds.itemOf("user.message", {
                threadId: request.threadId,
                source: "user",
                payload,
            });
            const put = await putItem(deps.pool, item);
            if (put.isErr()) return { kind: "prepare_failed", cause: put.error };
            const resent = put.value === "duplicate";
            if (resent) {
                const earlier = await resentOpen({ turnId, itemId, threadId: request.threadId, text: userText, references });
                if (earlier !== undefined) return earlier.kind === "started" ? { ...earlier, agent: agent.value } : earlier;
            }
            // An open that fails after the put takes its message back, thus no later turn takes it. The id is free again,
            // thus the host can open the message again with the same id.
            const withdraw = async (): Promise<void> => {
                const withdrawn = await withdrawItem(deps.pool, request.threadId, itemId, { cause: "failed_open", freeId: true });
                if (withdrawn.isErr()) logger.warn("the message of a failed open stayed in the inbox", { threadId: request.threadId, op: withdrawn.error.op });
            };
            const claim = await claimThreadForUser(deps.pool, { threadId: request.threadId, turnId, userId: session.identity.user, stillRuns });
            if (claim.isErr()) {
                await withdraw();
                return { kind: "prepare_failed", cause: claim.error };
            }
            if (claim.value.kind === "no_thread") {
                await withdraw();
                return { kind: "not_found" };
            }
            if (claim.value.kind === "held") {
                const holder = claim.value.turnId;
                // The holder got the message of a resend at the first open.
                if (resent) return { kind: "queued", turnId: holder, itemId };
                // A turn of this process gets the message here. The signal reaches a turn of a different process. A
                // signal to a turn of this process would come back after a preempt ended the promote, and promote again.
                if (controls.has(holder)) {
                    messageFor(holder);
                    return { kind: "queued", turnId: holder, itemId };
                }
                const sent = await sendSignal(deps.pool, { target: signalTargetOfTurn(holder), kind: "message", payload: { itemId } });
                if (sent.isErr()) logger.warn("the signal of a queued message did not land", { turnId: holder, op: sent.error.op });
                return { kind: "queued", turnId: holder, itemId };
            }

            turnCredentials.put(request.threadId, session);
            const input: ChatTurnInput = {
                turnId,
                analysisId: request.analysisId,
                projectId,
                threadId: request.threadId,
                threadType,
                userText,
                references,
                userId: session.identity.user,
                orgId: session.identity.org,
                author: request.author,
                startedAtMs,
                promptCache: request.promptCache,
                openingItemId: itemId,
            };
            try {
                await DBOS.startWorkflow(workflow, { workflowID: turnId })(input);
            } catch (cause) {
                await withdraw();
                await releaseThread(deps.pool, request.threadId, turnId, "always").unwrapOr(undefined);
                return { kind: "prepare_failed", cause };
            }
            return { kind: "started", turnId, itemId, agent: agent.value };
        },

        read(turnId, options) {
            return readChatTurn(turnId, { offset: options?.offset });
        },

        async stop(turnId) {
            const controller = controls.get(turnId);
            if (controller !== undefined) {
                controller.abort(new DOMException("The user stopped the turn.", "AbortError"));
                return;
            }
            // No process of this host runs the turn.
            await cancelTurn(turnId);
        },

        async stopCall(callId) {
            const row = unwrapOrThrow(await readCallRow(deps.pool, callId));
            if (row === null) return { kind: "not_found" };
            if (row.state !== "running") return { kind: "ended", state: row.state };
            const canceledItem = kinds.itemOf("call.canceled", {
                threadId: row.threadId,
                source: `call:${callId}`,
                payload: { callId, shortId: row.shortId, tool: row.tool, reason: "user" },
            });
            if (row.class === "child") {
                // DBOS runs the child, thus the stop cancels it and ends its row here. The canceled child writes nothing.
                if (row.childWorkflowId !== undefined) await DBOS.cancelWorkflow(row.childWorkflowId, { cancelChildren: true });
                unwrapOrThrow(await endCall(deps.pool, { callId, incarnation: row.incarnation, state: "canceled", reason: "user", item: canceledItem }));
                return { kind: "stopped" };
            }
            if (background.stopHere(callId)) return { kind: "stopped" };
            if (row.leaseLive) {
                // A different process runs the call, and its listener gives it the stop.
                unwrapOrThrow(await sendSignal(deps.pool, { target: signalTargetOfCall(callId), kind: "stop" }));
                return { kind: "stopped" };
            }
            // No process holds the call, thus the stop ends its row here.
            const end: CallEnd = { callId, incarnation: row.incarnation, state: "canceled", reason: "user", item: canceledItem };
            unwrapOrThrow(await endCall(deps.pool, end, keepGapsOf(deps.provRecorder)));
            return { kind: "stopped" };
        },

        async *readCall(callId) {
            let seq = -1;
            for (;;) {
                const row = unwrapOrThrow(await readCallRow(deps.pool, callId));
                const parts = unwrapOrThrow(await readCallParts(deps.pool, callId, seq, CALL_PART_PAGE));
                for (const part of parts) {
                    seq = part.seq;
                    const frame = chatFrameOfPart(part.frame);
                    if (frame !== undefined) yield frame;
                }
                if (parts.length === CALL_PART_PAGE) continue;
                if (row === null || row.state !== "running") return;
                await sleep(CALL_PART_POLL_MS);
            }
        },

        async interrupt(turnId) {
            const local = threadsOfTurns.get(turnId);
            const status = local === undefined ? await DBOS.getWorkflowStatus(turnId) : null;
            const input = StoredTurnInputSchema.safeParse(status?.input);
            const threadId = local ?? (status !== null && ACTIVE_STATUSES.has(status.status) && input.success ? input.data[0].threadId : undefined);
            if (threadId === undefined) return { kind: "not_found" };
            if (!unwrapOrThrow(await hasNewItems(deps.pool, threadId))) return { kind: "no_request" };
            if (local !== undefined) return interrupts.interrupt(turnId) ? { kind: "interrupted" } : { kind: "no_request" };
            unwrapOrThrow(await sendSignal(deps.pool, { target: signalTargetOfTurn(turnId), kind: "interrupt" }));
            return { kind: "sent" };
        },

        async withdraw(threadId, messageId) {
            // The message that opened a turn stays new until the first take of the turn, and the turn holds it already.
            if ((await DBOS.getWorkflowStatus(turnIdOfMessage(threadId, messageId))) !== null) return { kind: "not_new" };
            const state = unwrapOrThrow(await readItemState(deps.pool, messageId));
            if (state === null || state.threadId !== threadId || state.kind !== "user.message") return { kind: "not_found" };
            if (state.state !== "new") return { kind: "not_new" };
            // A turn can take the message between the read and the withdraw, and then the withdraw changes nothing.
            return unwrapOrThrow(await withdrawItem(deps.pool, threadId, messageId, { cause: "host" })) ? { kind: "withdrawn" } : { kind: "not_new" };
        },

        async instancesOf(threadId) {
            const view = ({ handle, kind, threadId: instanceThreadId, state, generation, lastActiveAt }: AgentInstance): InstanceView => ({
                handle,
                kind,
                threadId: instanceThreadId,
                state,
                generation,
                lastActiveAt,
            });
            const own = unwrapOrThrow(await instancesOf(deps.pool, threadId)).map(view);
            const thread = unwrapOrThrow(await createThreadStore(deps.pool).getThread(threadId));
            if (thread === null) return own;
            // The run agents of the runs that the thread launched, and those of the running runs, each with its steps.
            const runAgents = unwrapOrThrow(await runAgentsOfThread(deps.pool, { analysisId: thread.analysisId, threadId }));
            const steps = unwrapOrThrow(
                await stepInstancesOfRuns(
                    deps.pool,
                    runAgents.map((agent) => agent.instance.threadId),
                ),
            );
            return [
                ...own,
                ...runAgents.map((agent) => ({
                    ...view(agent.instance),
                    runId: agent.runId,
                    steps: { ended: agent.stepsEnded, total: agent.stepsTotal },
                    children: steps.filter((step) => step.parentThreadId === agent.instance.threadId).map(view),
                })),
            ];
        },

        async attentionOf(threadId) {
            return unwrapOrThrow(await readAttention(deps.pool, kinds, threadId));
        },

        async threadCursor(threadId) {
            return readThreadCursor(deps.pool, threadId);
        },

        readThread(threadId, options) {
            return readThread({ pool: deps.pool, kinds, watches }, threadId, options);
        },

        async backgroundOf(threadId) {
            return unwrapOrThrow(await backgroundOf(deps.pool, threadId));
        },

        async answer(askId, reply) {
            if (deps.askGateway === undefined) return "not_found";
            return sendAskAnswer(deps.askGateway, askId, reply);
        },

        async outcome(turnId) {
            try {
                return await DBOS.retrieveWorkflow<ChatTurnEnd>(turnId).getResult();
            } catch (err) {
                // The stop of a turn in a different process cancels its workflow, and the stop closes its records.
                logger.debug("a chat turn ended with no outcome", { turnId, ...logger.errorFields(err) });
                return null;
            }
        },
    };
}

/** The turn that the message of an open starts. A second open of the same message on the same thread names the same turn. */
export function turnIdOfMessage(threadId: string, messageId: string): string {
    return stepUuid(`turn:${threadId}:${messageId}`);
}

/** The target of the signals of a turn: a message for it from an open in another process. */
function signalTargetOfTurn(turnId: string): string {
    return `turn:${turnId}`;
}

type TurnWorkflowDeps = ChatTurnWorkflowDeps & {
    readonly hub: InboxHub;
    readonly interrupts: InterruptHub;
    readonly kinds: KindRegistry;
    readonly background: BackgroundCalls;
    readonly wakeThread: (threadId: string) => Promise<void>;
    readonly cancelTurn: (turnId: string) => Promise<void>;
};

async function runTurnWorkflow(deps: TurnWorkflowDeps, input: ChatTurnInput, signal: AbortSignal): Promise<ChatTurnEnd> {
    // The sync reads of the turn, its tools, and its background calls take the credential from the cache of the process.
    // A host whose function is async fills that cache here. The read is not durable, thus a recovery reads it again.
    const key = { threadId: input.threadId, turnId: input.turnId };
    const pauseScope = {
        pool: deps.pool,
        workId: input.turnId,
        workKind: "turn",
        waiter: { kind: "turn" },
        analysisId: input.analysisId,
        threadId: input.threadId,
        userId: input.userId,
        retryDelaysMs: deps.pauseRetryDelaysMs,
        waitTimes: deps.waitTimes,
        logger: deps.logger,
    } as const;
    // A wait in place emits no part.
    const startPause = workPause({ ...pauseScope, emit: () => Promise.resolve() });
    let credential: AuthContext | undefined;
    let stopped = false;
    try {
        credential = await readAfterOutage(startPause, turnCredentials.reader(key, { hostFirst: isWakeTurn(input) }), signal);
    } catch (error) {
        if (isWorkflowCancellation(error)) throw error;
        stopped = isStop(error, signal);
        const logger = (deps.logger ?? createNoopLogger()).named("harness.chat");
        if (!stopped) logger.warn("the credential of a turn could not be read", { ...key, ...logger.errorFields(error) });
    }
    const turnAgent = deps.agents.forThread(input.threadType);
    if (turnAgent.isErr()) throw new Error(`No agent is registered for the thread type "${input.threadType}".`);
    const fallbackIdentity: Identity = { user: input.userId, org: input.orgId ?? "" };
    const session: ChatTurnSession = {
        // The identity comes at each read, also through a copy of the session, thus a resume that replaces the
        // credential also updates the principal for memory reads, writes, and provider-level re-authorization.
        identity: liveIdentity(() => turnCredentials.identityOf(input.threadId) ?? fallbackIdentity),
        scope: { kind: "analysis", analysisId: input.analysisId, projectId: input.projectId, threadId: input.threadId },
        // The credential comes at each read, also through a copy of the session, thus a call after a resume uses the
        // credential that the resume put. A turn with no credential makes no model call, thus no adapter reads the
        // empty value.
        auth: liveAuth(() => turnCredentials.of({ threadId: input.threadId, turnId: input.turnId })),
    };
    const rootSource: EventSource = { agentId: turnAgent.value.id, callPath: [turnAgent.value.id] };
    const woken = isWakeTurn(input);
    // The hook runs in the body, thus each process that runs the turn calls it. The step records the answer of the
    // first call, thus a recovery takes the branch of the first run, whatever the hook gives then. A refused turn does no
    // work before this point, because the cache can still hold a credential that the host took away.
    if (await DBOS.patch(TURN_STARTED_PATCH)) {
        // The host can take the credential away after the claim of a wake. The turn of a person can start with none.
        const answer = stopped
            ? STOPPED_AT_START
            : woken && credential === undefined
              ? refusedAtStart("The thread has no credential.")
              : await turnStartRefusal(deps, input, startPause, signal);
        const refusal = await DBOS.runStep(() => Promise.resolve(answer), { name: TURN_STARTED_STEP });
        if (refusal !== undefined) return refuseTurn(deps, input, rootSource, refusal);
        if (answer === STOPPED_AT_START) {
            // The step replays the start of an earlier process, thus the turn is open. A replay can record no new operation
            // here, thus the close runs outside the workflow, as for a turn of no process.
            await runOutside(() => deps.cancelTurn(input.turnId));
            throw new Error("A person stopped the turn while it waited for the host.");
        }
    }
    const history = createThreadHistory(deps.pool, deps.logger);

    const opening = await DBOS.runStep(
        async () => {
            const endSeq = unwrapOrThrow(await history.latestSeq(input.threadId)) ?? -1;
            const memory =
                deps.memory ??
                createPostgresMemory({
                    pool: deps.pool,
                    observer: deps.observer,
                    usageRecorder: deps.usageRecorder,
                    logger: deps.logger,
                });
            const agentSession: RequestSession = { ...session, provenance: rootSource };
            const orgId = agentSession.identity.org.trim() || undefined;
            const assembled = await assembleMessages({
                threadId: input.threadId,
                threadType: input.threadType,
                analysisId: input.analysisId,
                userId: agentSession.identity.user,
                orgId,
                session: agentSession,
                userInput: input.userText,
                references: input.references,
                ...(await readTurnContext(deps, session, input)),
                history,
                memory,
                logger: deps.logger,
                throughSeq: endSeq,
            });
            const thread = unwrapOrThrow(await createThreadStore(deps.pool).getThread(input.threadId));
            // Each turn says the start again, because a host can make a conversation with its own store.
            if (deps.provRecorder !== undefined && thread?.threadType === "conversation") {
                const { analysisId, threadId, userId, createdAt } = thread;
                unwrapOrThrow(
                    await deps.provRecorder.record([
                        { type: "session_created", analysisId, threadId, kind: "conversation", userId, atMs: createdAt.getTime() },
                    ]),
                );
            }
            return {
                endSeq,
                userMessage: assembled.userMessage,
                contextRecords: assembled.contextRecords,
                model: thread?.model ?? null,
                lastActivityAt: await readLastActivityAt(deps.pool, input.threadId),
            };
        },
        { name: "chat-turn.prepare" },
    );
    // The rows up to the turn never change, thus a replay reads the same view, and no checkpoint holds the thread.
    // Re-authorize any stored or checkpointed `memory-card` preference blocks against the live session's organization
    // outside the prepare step so org changes or revocations across recovery never replay stale preferences.
    const liveAgentSession: RequestSession = { ...session, provenance: rootSource };
    const liveOrgId = liveAgentSession.identity.org.trim() || undefined;
    const rawView = await loadHistoryView({ threadId: input.threadId, threadType: input.threadType, history, logger: deps.logger, throughSeq: opening.endSeq });
    const view = reauthorizeMemoryCards(rawView, liveOrgId, input.userId);
    const liveContextRecords = reauthorizeMemoryCards(opening.contextRecords, liveOrgId, input.userId);

    const userText = userTextOf(opening.userMessage);
    const author = input.author === undefined ? {} : { author: input.author };
    const attached = attachedOf(input.references ?? []);
    const references = attached.length > 0 ? { references: attached } : {};
    const recorder = createConversationDisplayRecorder({
        userText,
        ...author,
        ...references,
        agentId: turnAgent.value.id,
        sink: () => undefined,
        // The user message of a turn takes the id of its inbox item, thus a client merges the live frame and the stored row by that id.
        messageIds: { user: input.openingItemId ?? stepUuid(`${input.turnId}:user`), assistant: (index) => stepUuid(`${input.turnId}:assistant:${index}`) },
    });
    const writer = createTurnStreamWriter(rootSource, (frame) => recorder.observe(frame));
    // A wake turn writes no user message: its first frame is the assistant message, and it carries the origin.
    if (!woken) {
        await writer.write({
            type: "message-start",
            messageId: recorder.userMessageId(),
            role: "user",
            text: userText,
            ...author,
            ...references,
            origin: "user",
            source: rootSource,
        });
    }
    const inboxOn = await DBOS.patch(THREAD_INBOX_PATCH);
    const inbox = inboxOn
        ? createTurnInbox({
              pool: deps.pool,
              threadId: input.threadId,
              turnId: input.turnId,
              openingItemId: input.openingItemId,
              registry: deps.kinds,
              recorder,
              writer,
              rootSource,
              hub: deps.hub,
              promotes: deps.background.promotes,
              interrupts: deps.interrupts,
          })
        : undefined;
    let wakeOpening: readonly LoopMessage[] | undefined;
    // A message of a person that waited after a stop opens the next turn, thus that turn is a turn of the user.
    let byPerson = false;
    if (woken && inbox !== undefined) {
        // The items of a burst arrive close together, thus the turn waits a little before its first take.
        await DBOS.sleepms(WAKE_COALESCE_MS);
        const [first, ...rest] = await inbox.takeOpening();
        const opener = first === undefined ? undefined : inboxItemOf(first);
        byPerson = opener?.kind === "user.message";
        wakeOpening = first === undefined ? [] : [withTurnStart(first, byPerson ? "user" : "notification"), ...rest];
        recorder.openWith(wakeOpening);
        const emitAllUserOpeners = await DBOS.patch(WAKE_BURST_USER_FRAMES_PATCH);
        for (const [index, msg] of wakeOpening.entries()) {
            if (!emitAllUserOpeners && index > 0) break;
            const item = inboxItemOf(msg);
            if (item?.kind !== "user.message") continue;
            const wakeRefs = messageReferencesOf(msg);
            await writer.write({
                type: "message-start",
                messageId: item.id,
                role: "user",
                text: typeof msg.content === "string" ? msg.content : "",
                author: messageAuthorOf(msg),
                references: wakeRefs,
                origin: index === 0 ? "user" : undefined,
                source: rootSource,
            });
        }
    }
    const assistantOrigin = woken && !byPerson ? "notification" : undefined;
    await writer.write({
        type: "message-start",
        messageId: recorder.assistantMessageId(),
        role: "assistant",
        origin: assistantOrigin,
        source: rootSource,
    });

    const turnPause = workPause({
        ...pauseScope,
        emit: async (part) => {
            await writer.emit({ type: "data-pause", source: rootSource, data: part });
        },
    });
    const transport: TurnTransport = {
        signal,
        emit: writer.emit,
        onText: (delta) => recorder.observe({ type: "text-delta", text: delta, source: rootSource }),
        chatStream: CHAT_STREAM_KEY,
        toolWriter: writer.toolWriter,
        recorder,
        durably: (name, write) => DBOS.runStep(write, { name }),
        groupKey: (index) => `${input.turnId}:${index}`,
        announce: (messageId, first) =>
            writer.write({ type: "message-start", messageId, role: "assistant", origin: first ? assistantOrigin : undefined, source: rootSource }),
        modelMiddleware: [
            credentialGuard(() => turnCredentials.of({ threadId: input.threadId, turnId: input.turnId })),
            memoryOrgGuard({ session: liveAgentSession }),
            ...(inbox === undefined ? [] : [inbox.preempt]),
        ],
        passMiddleware: [
            credentialGuard(() => turnCredentials.of({ threadId: input.threadId, turnId: input.turnId })),
            memoryOrgGuard({ session: liveAgentSession }),
        ],
        inboxFor: inbox === undefined ? undefined : (run) => inbox.forRun(run),
        background: inbox === undefined ? undefined : { calls: deps.background, turn: { turnId: input.turnId, threadId: input.threadId, rootSource } },
        release: inbox === undefined ? undefined : (client, mode) => releaseThreadWith(client, input.threadId, input.turnId, mode),
        items: inbox === undefined ? undefined : { turnId: input.turnId, openingItemId: input.openingItemId },
        turnId: input.turnId,
        approve:
            deps.askGateway === undefined
                ? undefined
                : workflowApproval({
                      gateway: deps.askGateway,
                      workflowId: input.turnId,
                      scopeNow: () => ({ analysisId: input.analysisId, orgId: session.identity.org, userId: input.userId, threadId: input.threadId }),
                      stepPrefix: "chat-turn",
                      emitPart: async (part) => {
                          await writer.emit({ type: "data-ask", data: part });
                      },
                      signal,
                      waitSeconds: deps.askWaitSeconds ?? DEFAULT_ASK_WAIT_SECONDS,
                  }),
        pause: turnPause.afterFailure,
    };
    // The tools of the turn come from the catalog of the moment. A recovery builds them again from the catalog of
    // its own moment, thus it uses the tools that are available then. A failure of the host pauses the turn.
    // A person answers the chat agent, thus a server that needs a sign-in leaves its tools out, and the build gives no need.
    const agent = await buildPausing({
        pause: turnPause,
        signal,
        build: async () => ({ agent: await turnAgent.value.forTurn({ analysisId: input.analysisId, session }) }),
    }).catch(async (failure: unknown) => {
        // A stop during the build leaves the body before the turn can close itself. A replay can record no new operation
        // here, thus the close runs outside the workflow, as for a turn of no process.
        if (signal.aborted && !isWorkflowCancellation(failure)) await runOutside(() => deps.cancelTurn(input.turnId));
        throw failure;
    });
    const ran = await runOpenTurn(
        deps,
        { analysisId: input.analysisId, threadId: input.threadId, userInput: input.userText },
        {
            kind: "ok",
            threadType: input.threadType,
            // A turn that started before the prepare step recorded the model replays a stored result with no `model` key.
            model: opening.model ?? null,
            // A turn whose prepare step recorded no time has no cold start. The hard cap still applies when its patch gives a policy.
            lastActivityAt: opening.lastActivityAt ?? null,
            history: view,
            userMessage: opening.userMessage,
            contextRecords: liveContextRecords,
            opening: wakeOpening,
        },
        agent,
        { session, author: input.author, startedAtMs: input.startedAtMs, promptCache: input.promptCache },
        transport,
    );

    const { outcome } = ran;
    await writer.write(endFrameOf(ran, rootSource));
    await writer.settle();
    await closeDurableStream(CHAT_STREAM_KEY, outcome.status === "done" ? "stop" : outcome.status === "aborted" ? "aborted" : "error");
    // A sub-agent that a stop canceled in its pause leaves its row, thus the end of the turn clears each row of the turn.
    await DBOS.runStep(async () => unwrapOrThrow(await clearPausesOfWork(deps.pool, input.turnId)), { name: "chat-turn.clear-pauses" });
    // The close released the thread already. A turn whose close did not land releases it here.
    await DBOS.runStep(
        async () =>
            inboxOn
                ? void unwrapOrThrow(await releaseThread(deps.pool, input.threadId, input.turnId, "always"))
                : unwrapOrThrow(await releaseThreadOfTurn(deps.pool, input.threadId, input.turnId)),
        { name: "chat-turn.release" },
    );
    // A stop or a failure released the thread with items that wait, thus they claim it for a wake turn. The claim of a
    // replay finds the thread held or idle, and it starts nothing more.
    if (inboxOn) await runOutside(() => deps.wakeThread(input.threadId));
    return chatTurnEndOf(ran);
}

/** Whether the inbox opens the turn. A wake turn that started before the flag has the origin `notification`. */
function isWakeTurn(input: ChatTurnInput): boolean {
    return input.wake === true || input.origin === "notification";
}

/** The outcome of a turn that ends before its open. */
type StartRefusal = Exclude<ChatTurnOutcome, { readonly status: "done" }>;

const STOPPED_AT_START: StartRefusal = { status: "aborted" };

/** Whether a read of the start failed because a person stopped the turn in its wait. */
function isStop(failure: unknown, signal: AbortSignal): boolean {
    return signal.aborted && failure === signal.reason;
}

function refusedAtStart(reason: string): StartRefusal {
    return { status: "failed", reason, code: TURN_START_REFUSED, cause: undefined };
}

/** The answer of the turn-start hook of the host, after each outage of the host: `undefined` when the turn can start. */
async function turnStartRefusal(deps: TurnWorkflowDeps, input: ChatTurnInput, pause: InPlacePause, signal: AbortSignal): Promise<StartRefusal | undefined> {
    const { onTurnStarted } = deps;
    if (onTurnStarted === undefined) return undefined;
    const turn = { analysisId: input.analysisId, threadId: input.threadId, turnId: input.turnId, origin: input.origin ?? "user" };
    try {
        await readAfterOutage(pause, async () => await onTurnStarted(turn), signal);
        return undefined;
    } catch (cause) {
        if (isWorkflowCancellation(cause)) throw cause;
        if (isStop(cause, signal)) return STOPPED_AT_START;
        const logger = (deps.logger ?? createNoopLogger()).named("harness.chat");
        logger.warn("the host refused the start of a turn", { threadId: input.threadId, turnId: input.turnId, ...logger.errorFields(cause) });
        return refusedAtStart("The host refused the start of the turn.");
    }
}

/**
 * End a turn before its open, because the host refused it or a person stopped it: the turn wrote no row. The message of
 * a person goes out of the inbox, and the items of a wake turn wait for the next turn of a person, thus no wake starts
 * the ended turn again.
 */
async function refuseTurn(deps: TurnWorkflowDeps, input: ChatTurnInput, rootSource: EventSource, outcome: StartRefusal): Promise<ChatTurnEnd> {
    const stopped = outcome.status === "aborted";
    const writer = createTurnStreamWriter(rootSource, () => undefined);
    await DBOS.runStep(
        async () => {
            if (isWakeTurn(input)) unwrapOrThrow(await holdWakeItems(deps.pool, input.threadId, input.turnId));
            else if (input.openingItemId !== undefined)
                unwrapOrThrow(await withdrawItem(deps.pool, input.threadId, input.openingItemId, { cause: stopped ? "stop" : "refused" }));
            // The list of the work also deletes a row of an ended workflow, thus a failed delete must not keep the thread held.
            const cleared = await clearPausesOfWork(deps.pool, input.turnId);
            if (cleared.isErr()) {
                const logger = (deps.logger ?? createNoopLogger()).named("harness.chat");
                logger.warn("the pauses of a refused turn did not clear", { turnId: input.turnId, op: cleared.error.op });
            }
        },
        { name: "chat-turn.refused" },
    );
    const ran: ChatTurnRan = {
        kind: "ran",
        outcome,
        opened: false,
        durationMs: Date.now() - input.startedAtMs,
    };
    await writer.write(endFrameOf(ran, rootSource));
    await writer.settle();
    await closeDurableStream(CHAT_STREAM_KEY, stopped ? "aborted" : "error");
    await DBOS.runStep(async () => void unwrapOrThrow(await releaseThread(deps.pool, input.threadId, input.turnId, "always")), { name: "chat-turn.release" });
    return chatTurnEndOf(ran);
}

/** The code of a turn that the turn-start hook of the host refused. */
export const TURN_START_REFUSED = "turn_start_refused";

/** The last frame of a turn that ran: `error` for a failed turn, else `finish` with the stop reason of the turn. */
export function endFrameOf(ran: ChatTurnRan, rootSource: EventSource): ChatErrorEvent | FinishEvent {
    const { outcome } = ran;
    switch (outcome.status) {
        case "failed":
            return { type: "error", message: outcome.reason, reason: outcome.code, source: rootSource };
        case "done":
            return { type: "finish", source: rootSource, finishReason: outcome.finish.reason, turnUsage: ran.turnUsage };
        // An abort that cut the run before its end leaves no finish of the loop.
        case "aborted":
            return { type: "finish", source: rootSource, finishReason: "aborted", turnUsage: ran.turnUsage };
        default: {
            const exhaustive: never = outcome;
            throw new Error(`unhandled turn outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** How a turn that ran ended, as a host reads it. */
export function chatTurnEndOf(ran: ChatTurnRan): ChatTurnEnd {
    const { outcome } = ran;
    const finish = outcome.status === "failed" ? undefined : outcome.finish;
    return {
        status: outcome.status,
        reason: outcome.status === "failed" ? outcome.reason : undefined,
        code: outcome.status === "failed" ? outcome.code : undefined,
        durationMs: ran.durationMs,
        opened: ran.opened,
        finishReason: finish?.reason,
        rawFinishReason: finish?.rawFinishReason,
        turnUsage: ran.turnUsage,
        fallbackText: ran.fallbackText,
        storeFailed: ran.storeError === undefined ? undefined : true,
    };
}
