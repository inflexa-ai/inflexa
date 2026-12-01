import { randomUUIDv7 } from "bun";
import type { Result, ResultAsync } from "neverthrow";
import { createEffect, createSignal, on } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import {
    applyChatFrame,
    checkChatPart,
    isKnownPartFrame,
    type ChatEvent,
    type ChatFrame,
    type ChatMessage,
    type ChatPartFrame,
    type MessagePart,
    type MessageStartEvent,
    type PausePart,
    type TokenUsageRollup,
    type ToolCallPart,
    supersededFileReferences,
} from "@inflexa-ai/harness/contracts/index.js";

import {
    MAX_TRANSCRIPT_TURNS,
    type BackgroundItem,
    type BackgroundList,
    type InterruptTurnResponse,
    type MessageList,
    type SendMessageResponse,
    type ThreadAttention,
    type ThreadItemState,
    type ThreadStreamEvent,
    type ThreadSummary,
    type ThreadTurnOrigin,
    type ThreadTurnOutcome,
    type TurnSummary,
    type WithdrawResponse,
} from "../../api/conversation.ts";
import { describeClientError, streamRetryDelayMs, type ClientError } from "../../client/api.ts";
import {
    abortTurn,
    fetchBackground,
    fetchEndedTurn,
    fetchMessages,
    fetchThread,
    interruptTurn,
    sendMessage,
    streamThread,
    withdrawMessage,
} from "../../client/conversation.ts";
import { readChatTail } from "../../lib/chat_tail.ts";
import { getLogger } from "../../lib/log.ts";
import { runAfter, sleepUntilAbort } from "../../lib/timer.ts";
import {
    isKnownPart,
    isSubAgentEvent,
    readFileReference,
    readPlanCard,
    readPresentation,
    subAgentActivityLabel,
} from "../../modules/harness/chat_printer.ts";
import { leaderSeq, sequenceLabel } from "../keymap.ts";
import { closeAgentView } from "./agent_view.ts";
import {
    agentInstances,
    agentTargetOf,
    clearAgentInstances,
    DEFAULT_AGENTS_OPTS,
    isAgentTool,
    refreshAgentInstances,
    type AgentsOpts,
} from "./agents.ts";
import { clearTurnAsks, pushAsk, settleAsk } from "./asks.ts";
import { clearBackground, setBackgroundItems, upsertBackgroundItem } from "./background.ts";
import { clearTurnPause, notePausePart, pausePartOf } from "./pauses.ts";
import { refreshReportChildren } from "./report_children.ts";
import { bootState } from "./boot.ts";
import { notify } from "./notice.ts";
import { chatStatus, setChatStatus, setModelRetry } from "./status.ts";
import { publishThreadRow } from "./thread.ts";
import type {
    LiveToolCallPart,
    MessageDelivery,
    OpenableEntry,
    Part,
    PlanCardStepView,
} from "../../types/session.ts";

// The chat's hot state — the message list, the in-flight streaming buffer, and the last error —
// held here (not inside `app.tsx`) so the holder of the state is decoupled from its renderer, the
// same split as `status.ts`. The `Chat` component (`tui/components/chat.tsx`) renders it and drives
// the load on session/boot changes; the `Sidebar` reads `messageCount`; `app.tsx` only composes
// them. The transcript arrives two ways, BOTH writing this store directly: `loadMessages` mounts the
// transcript that the server replays, then the stream of the open thread (`openConversation`) is the one
// writer of the live state. It feeds each frame through `applyServerFrame`, which builds the live message
// with the shared translation path of the harness. `send` only posts a message. One chat screen is mounted
// at a time, so a module singleton is correct. The coarse activity state stays in `status.ts`.

/**
 * One message as the store holds it: the harness message, whose parts can carry the screen state of
 * the live turn (see {@link Part}). A reload mounts the replayed harness messages unchanged.
 *
 * A `system` message is not a turn: the harness gives that role to a record of out-of-band work on
 * the thread (an analysis run's outcome, in an older thread), and to the divider of a compaction. The
 * record is stored under the `user` role for the wire format, and it renders as neither party's turn,
 * because it would otherwise read as something the reader said and be offered to them as retractable.
 * The live turn writes `durationMs`, `usage`, and `interrupted` at settlement, and a reload reads back
 * the values that the turn stored.
 */
export type UIMessage = Omit<ChatMessage, "parts"> & {
    parts: Part[];
    delivery?: MessageDelivery;
    /** The turn of an assistant message that the stream of the thread wrote. A reload gives none. */
    turnId?: string;
    /** True when a message of this client waited long enough in the inbox to offer "send now". */
    sendNow?: true;
    /** What started the turn of an assistant message, when a person did not: a wake turn names `notification`. */
    origin?: Exclude<ThreadTurnOrigin, "user">;
};

// The most-recent MESSAGES the UI mounts. Layout cost scales with mounted message count (the
// scrollbox clips painting, not layout), so we cap what's mounted rather than virtualize — 200
// messages ≈ 100 exchanges, comfortably more than a screenful. Older turns stay in the pg thread;
// just not mounted.
//
// One unit throughout: the live store shifts once it exceeds this (`pushUserMessage` /
// `startAssistantTurn`), and `loadMessages` slices the replayed transcript to the same count. The
// server pages the transcript by whole turns, and the loader reads pages until it holds this many
// messages. A page holds an unknown count of messages, so the cap is not a page size and this is free
// to move.
const MESSAGE_CAP = 200;

const [messages, setMessages] = createStore<UIMessage[]>([]);
const [streamText, setStreamText] = createSignal("");
const [streamPartId, setStreamPartId] = createSignal<string | null>(null);
const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
// The detail lines behind the current failure banner, kept so the "turn error details" dialog can
// render the whole cause that the one-line banner collapses. The server sends them in the summary of
// the turn, and a refusal or a lost stream gives the one line of its client error. Cleared on every
// new turn.
const [lastTurnFailure, setLastTurnFailure] = createSignal<string[] | null>(null);
// Why the open thread waits for a person, from the stream of the thread. `null`: it waits for nobody.
const [threadAttention, setThreadAttention] = createSignal<ThreadAttention | null>(null);

/** Why the open thread waits for a person, or `null` — read reactively for the session rail. */
export const openThreadAttention = threadAttention;

/** The conversation's messages — read in a tracking scope to react to appends/edits. */
export { messages };
/** The live streaming text for the in-flight part — read reactively. */
export { streamText };
/** The id of the part currently streaming, or `null` — read reactively. */
export { streamPartId };
/** The last chat error to surface as a banner, or `null` — read reactively. */
export { errorMsg };
/** The detail lines of the last failed turn, or `null` — read reactively for the details dialog. */
export { lastTurnFailure };

// The text of the banner when a state of the server raised it: no server answers, or the server drains or has
// no runtime. Such a banner says nothing about the conversation, thus the ready edge of the boot clears it
// (`watchServerStateErrors`). Compared by text, thus a later banner of a different cause is never cleared.
let serverStateBanner: string | null = null;

/** Raise a banner that a state of the server caused, and record it for the clear at the ready edge. */
function setServerStateError(text: string): void {
    setErrorMsg(text);
    serverStateBanner = text;
}

/** True when `e` says that no server answers, or that the server drains or has no runtime. */
function isServerStateError(e: ClientError): boolean {
    return (
        e.type === "unreachable" ||
        (e.type === "http" && (e.body.error === "unavailable" || e.body.error === "draining"))
    );
}

/**
 * Clear the banner and the error state at each `ready` edge of the boot when a state of the server raised them.
 * A failure of the model stays. Call once from `App`, inside its reactive owner.
 */
export function watchServerStateErrors(): void {
    createEffect(
        on(
            () => bootState().phase,
            (phase) => {
                if (phase !== "ready") return;
                const banner = serverStateBanner;
                serverStateBanner = null;
                if (banner === null || errorMsg() !== banner) return;
                setErrorMsg(null);
                setLastTurnFailure(null);
                if (chatStatus() === "error") setChatStatus("idle");
            },
        ),
    );
}

/** The current message count — the `Sidebar` reads this; reactive on the store length. */
export function messageCount(): number {
    return messages.length;
}

/** Set (or clear with `null`) the error banner text. Called by the send path and app-level guards. */
export function setError(msg: string | null): void {
    setErrorMsg(msg);
}

// ── Interrupt double-press window ────────────────────────────────────────────────────────────────
//
// The chat's interrupt is a double press: a first key arms a short window, a second within it fires
// the turn's abort. The window lives here (not in the keymap) so the same lifecycle that ends a turn
// clears it, and the status hint can render the armed state reactively. The keys themselves, and the
// busy/NORMAL-mode gating, are the UI layer's — this hook owns only the armed FLAG and its timer.

/** How long a first interrupt press keeps the double-press window armed before a second must fire it. */
export const INTERRUPT_ARM_WINDOW_MS = 5000;

const [interruptArmed, setInterruptArmed] = createSignal(false);
/** True while a first interrupt press has armed the double-press window — read reactively for the hint. */
export { interruptArmed };

let stopInterruptArm: (() => void) | null = null;

/**
 * Arm (or refresh) the interrupt double-press window: the UI's first-press binding calls this, and a
 * second press within the window fires {@link abort}. A fresh press restarts the timer; the timer is
 * `.unref`'d so a pending window never keeps the process alive at shutdown.
 *
 * @param windowMs how long the armed window holds before it lapses and disarms itself. Production
 * callers pass nothing and get {@link INTERRUPT_ARM_WINDOW_MS}; the override exists purely so a test can
 * drive the expiry path without a real multi-second wait (mirroring {@link notify}'s `durationMs`).
 */
export function armInterrupt(windowMs: number = INTERRUPT_ARM_WINDOW_MS): void {
    // Once the abort has fired there is nothing left to interrupt, so a re-arm would only lie in the
    // status hint — the turn stays "busy" until settlement, keeping the interrupt layer enabled, so a
    // further press would otherwise flip the hint back to armed while the turn is already dying. Bail:
    // the layer stays enabled harmlessly, since its fire branch re-aborting an aborted signal is a no-op.
    if (abortSent) return;
    stopInterruptArm?.();
    setInterruptArmed(true);
    stopInterruptArm = runAfter(
        windowMs,
        () => {
            stopInterruptArm = null;
            setInterruptArmed(false);
        },
        { unref: true },
    );
}

/** Disarm the interrupt window (a turn ended, or the window lapsed unfired). Idempotent. */
function disarmInterrupt(): void {
    stopInterruptArm?.();
    stopInterruptArm = null;
    setInterruptArmed(false);
}

// The stream of the open thread, and the turn that it reads now. `assistantId` names the assistant message
// that the next frames go to: an assistant `message-start` names it, and the store holds the message from
// its first part. `openTools` pairs a `tool-finished` with its `tool-started` by tool-use id (storing only
// the start timestamp — a primitive). Module-private: only the stream loop touches them.
let threadStream: {
    readonly analysisId: string;
    readonly threadId: string;
    readonly controller: AbortController;
    readonly agents: AgentsOpts;
} | null = null;
let currentTurnId: string | null = null;
let assistantId: string | null = null;
// The start of the live turn, for the duration that the header shows at its end.
let turnStartedAt = 0;
// True after this client sent the abort of the live turn, thus a second interrupt press does not arm again.
let abortSent = false;
// What the terminal frame of the live turn said, for an end whose summary the server does not hold: the usage of a
// `finish`, and the message of an `error`.
let turnTerminal: { readonly turnUsage?: TokenUsageRollup; readonly error?: string } = {};
// What started the live turn. The assistant messages of a wake turn carry it, and the header shows it.
let turnOrigin: ThreadTurnOrigin = "user";
// The live turn as the shared translation path builds it: `applyChatFrame` takes it and gives the
// next one, and it holds harness parts only. The assistant message in the store mirrors it part for
// part, at the same index, because each frame changes one part in place or appends one. The store
// adds the screen state, and the text of the streaming part rides `streamText` until the part seals.
let turnMessages: ChatMessage[] = [];
const openTools = new Map<string, number>();
// The deepest sub-agent call depth seen while the current tool call has been open. Only a frame at
// least that deep may write the activity line, which is what "show the INNERMOST sub-agent" means:
// while a depth-3 agent is working, its depth-2 caller is merely waiting on it and should not
// overwrite the line with its own state. Reset whenever a tool call opens.
//
// Trade-off accepted: when the deepest sub-agent finishes, the bar stays raised for the rest of the
// call, so a shallower agent's later activity is not shown. The alternative — tracking each depth's
// liveness — buys a more accurate line in the tail of a call whose line disappears moments later
// anyway.
let deepestSubAgentDepth = 0;

// The source of the two frames that the adapter makes itself: the fallback text and the close of an
// open call. `applyChatFrame` reads only the depth of a source, and no part keeps the source of a
// frame, thus a path of one entry is the whole of what this value must give.
const TOP_LEVEL_SOURCE: ChatEvent["source"] = { agentId: "chat", callPath: ["chat"] };

/**
 * Flush the accumulated streamed text into the stored part and clear the streaming buffer. A fresh
 * object (not an in-place `.text =`) so Solid always reconciles; an equal-value write after the
 * engine's out-of-band mutation can otherwise be skipped, stranding the text off-screen.
 *
 * No sub-delta reveal/typewriter: feeding the `<markdown>` renderable a growing prefix many times a
 * second races its async (treesitter) parse, which left inline syntax (`**bold**`) rendered as raw
 * literal `**` inconsistently. We mirror opencode — render the whole accumulated `streamText` as it
 * arrives (a handful of coarse proxy chunks per turn), which the parser keeps up with cleanly.
 */
function commitStream(): void {
    const key = streamPartId();
    if (key !== null) {
        const text = streamText();
        setMessages(
            produce((msgs) => {
                for (const msg of msgs) {
                    const idx = msg.parts.findIndex((p) => p.type === "text" && p.key === key);
                    if (idx !== -1) {
                        msg.parts[idx] = { type: "text", text, key };
                        break;
                    }
                }
            }),
        );
    }
    setStreamPartId(null);
    setStreamText("");
}

/** The parts of the live assistant message, as the shared translation path holds them. */
function turnParts(assistantId: string): readonly MessagePart[] {
    return turnMessages.find((m) => m.id === assistantId)?.parts ?? [];
}

/** The tool-call part of the live turn for `toolCallId`, or `undefined` when no `tool-started` opened it. */
function turnToolCall(assistantId: string, toolCallId: string): ToolCallPart | undefined {
    for (const part of turnParts(assistantId)) {
        if (part.type === "tool-call" && part.toolCallId === toolCallId) return part;
    }
    return undefined;
}

/**
 * Apply one frame to the live turn through the shared translation path of the harness, then copy the
 * part that the frame changed into the store. `applyChatFrame` changes one part in place or appends
 * one, and it keeps the identity of each other part, thus an identity check finds the change.
 *
 * The last part streams when it is text: a delta changes only `streamText`, never the store, thus a
 * card beside the text keeps its component state while the text streams. A delta after a card makes
 * a new text part (the order of the stream), and a part that follows the streaming text part seals
 * that text into the store before the part lands ({@link appendPart}).
 */
function applyFrame(frame: ChatFrame): void {
    const id = assistantMessageOfTurn();
    if (id === null) return;
    const before = turnParts(id);
    turnMessages = applyChatFrame(turnMessages, frame, id).messages;
    const after = turnParts(id);
    for (const [index, part] of after.entries()) {
        if (part === before[index]) continue;
        const opens = index >= before.length;
        if (
            part.type === "text" &&
            index === after.length - 1 &&
            (opens || streamPartId() !== null)
        )
            streamLastText(id, part.text, opens);
        else if (opens) appendPart(id, { ...part });
        else replacePart(id, index, part);
    }
}

/**
 * The id of the assistant message that the next frame goes to, with the message in the store: a turn of the thread
 * that gave no assistant `message-start` yet writes to a message with an id of its own. `null` outside a turn.
 */
function assistantMessageOfTurn(): string | null {
    if (currentTurnId === null) return null;
    const id = (assistantId ??= randomUUIDv7());
    if (!messages.some((m) => m.id === id)) {
        const turnId = currentTurnId;
        const origin = turnOrigin === "user" ? {} : { origin: turnOrigin };
        setMessages(
            produce((msgs) =>
                insertBeforePending(msgs, { id, role: "assistant", parts: [], turnId, ...origin }),
            ),
        );
    }
    return id;
}

/** Write the text of the streaming part. A new text part opens a segment in the store, and the store keeps its text empty until it seals. */
function streamLastText(assistantId: string, text: string, opens: boolean): void {
    if (opens) {
        const key = randomUUIDv7();
        appendPart(assistantId, { type: "text", text: "", key });
        setStreamPartId(key);
    }
    setStreamText(text);
}

/** Append a part to the assistant message. A part after the streaming text part seals that text first, thus the transcript keeps the order of the stream. */
function appendPart(assistantId: string, part: Part): void {
    if (streamPartId() !== null) commitStream();
    setMessages(
        produce((msgs) => {
            const msg = msgs.find((m) => m.id === assistantId);
            if (msg) msg.parts.push(part);
        }),
    );
}

/** Replace the store part at `index` with the harness part that a frame changed. */
function replacePart(assistantId: string, index: number, part: MessagePart): void {
    setMessages(
        produce((msgs) => {
            const msg = msgs.find((m) => m.id === assistantId);
            const previous = msg?.parts[index];
            if (msg && previous) msg.parts[index] = withScreenState(part, previous);
        }),
    );
}

/**
 * The store copy of a harness part that replaces `previous`: a fresh object, thus Solid reconciles the
 * edit. It keeps the screen state that the harness part does not carry: the key of a text part, and the
 * reject feedback of an ask. Thus the feedback survives a terminal re-emission of its ask, and
 * {@link noteAskFeedback} spreads the part that it finds, thus the two writes converge in either order.
 *
 * The activity line of a tool call is dropped: a call changes when it finishes, and a finished call has
 * an outcome instead. Leaving it would strand "planner: bash" under a chip that already says `ok · 14ms`.
 */
function withScreenState(part: MessagePart, previous: Part): Part {
    if (part.type === "text" && previous.type === "text" && previous.key !== undefined)
        return { ...part, key: previous.key };
    if (part.type === "data-ask" && previous.type === "data-ask" && previous.feedback !== undefined)
        return { ...part, feedback: previous.feedback };
    return { ...part };
}

/**
 * How deep in the agent call chain `frame` was emitted — 1 for the top-level chat agent, higher for a
 * sub-agent, and 0 for a frame that carries no source.
 *
 * The depth selects the INNERMOST sub-agent when several nest: the deepest one is the agent that does
 * the work right now, while each of its callers only waits on it.
 *
 * Private to this file. {@link applySubAgentActivity} is the one caller, and the REPL printer — which
 * shares this file's other frame readers — never asks the question.
 */
function eventDepth(frame: ChatFrame): number {
    // `callPath` arrives over the wire, hence the `Array.isArray` guard: a malformed source reads as
    // top-level, not a throw.
    //
    // This repeats the read that `isSubAgentEvent` makes inside `chat_printer.ts`, which is a decision
    // and not an oversight: exporting that file's private `eventSource` for one outside function widens
    // the shared surface for less than the repeat costs. A widening of `EventSource` touches both.
    const src = frame.source;
    return src !== undefined && Array.isArray(src.callPath) ? src.callPath.length : 0;
}

/**
 * Route a sub-agent frame onto the activity line of the tool call it is running inside.
 *
 * ATTRIBUTION: the frame carries `{agentId, callPath}` and no tool-use id, so which call a sub-agent
 * belongs to is not stated on the wire. What is known is that a sub-agent runs INSIDE a tool call, so
 * the newest still-open call is the answer — exact whenever one tool is open, which is the shape of
 * every sub-agent-spawning tool today. With several open concurrently this attributes to the most
 * recent, and is wrong only in the line's placement, never in its content. Widening `EventSource`
 * with the originating tool-use id is the fix if that ever stops being good enough.
 *
 * A no-op when no tool is open: such a frame has nothing to be subordinate to, and putting it at
 * the transcript root is exactly the burial the routing rule exists to prevent.
 */
function applySubAgentActivity(frame: ChatFrame): void {
    const id = assistantId;
    if (!id || openTools.size === 0) return;

    const depth = eventDepth(frame);
    if (depth < deepestSubAgentDepth) return;
    const label = subAgentActivityLabel(frame);
    if (label === null) return;
    deepestSubAgentDepth = depth;

    // The newest open call — `Map` preserves insertion order, and tools are inserted on start.
    const toolUseId = [...openTools.keys()].pop();
    if (toolUseId === undefined) return;
    setToolActivity(id, toolUseId, label);
}

/** Write the activity line of one tool call of the message: the label of a sub-agent call, or the progress of the call. */
function setToolActivity(messageId: string, toolUseId: string, activity: string): void {
    setMessages(
        produce((msgs) => {
            const msg = msgs.find((m) => m.id === messageId);
            if (!msg) return;
            const idx = msg.parts.findIndex(
                (p) => p.type === "tool-call" && p.toolCallId === toolUseId,
            );
            const part = msg.parts[idx];
            // Fresh object so Solid reconciles the edit — the same rule every other part write here
            // follows. The line is screen state of the store alone: the harness part of the call never
            // holds it.
            if (part?.type === "tool-call") msg.parts[idx] = { ...part, activity };
        }),
    );
}

/**
 * Echo the user's typed reject feedback onto the live ask card so the transcript shows what they said.
 * The ledger and the model-facing denial carry the feedback on their own; this write is presentation
 * only. It SPREADS the existing part and adds `feedback`, so whatever status a terminal re-emit already
 * folded in survives — and, symmetrically, the store copy of that re-emit ({@link withScreenState})
 * keeps a `feedback` already noted. The two writes therefore converge on the same card regardless of
 * which lands first: the gateway's terminal re-emit (the poll's `data-ask`) and this answer-side echo
 * race, and both are order-independent by construction. A no-op when no card matches — e.g. the
 * pending card was dropped by a mid-turn reset.
 */
export function noteAskFeedback(askId: string, feedback: string): void {
    const id = assistantId;
    if (!id) return;
    setMessages(
        produce((msgs) => {
            const msg = msgs.find((m) => m.id === id);
            if (!msg) return;
            const idx = msg.parts.findIndex((p) => p.type === "data-ask" && p.id === askId);
            const part = msg.parts[idx];
            // Fresh object so Solid reconciles.
            if (part?.type === "data-ask") msg.parts[idx] = { ...part, feedback };
        }),
    );
}

/**
 * Reduce one frame of the chat stream of the server into the store. This is the TUI's counterpart to
 * the REPL printer: it consumes the harness `contracts/` vocabulary directly and writes the store
 * rather than a terminal.
 *
 *   - sub-agent traffic (deeper `callPath`) becomes the activity line of the running tool call, before
 *     any translation — the shared depth filter;
 *   - each other frame goes to {@link applyFrame}, which applies it with `applyChatFrame`: the one
 *     translation path of the harness. Thus the live message holds the parts that the reload of the
 *     turn gives, less the differences that the parity test of the harness names;
 *   - a `text-superseded` frame goes the same way as a `text-delta`: the fold of the harness cuts the text of the
 *     model call that a recovery ran again, and the sub-agent routing above drops the frame of a sub-agent;
 *   - `tool-started`/`tool-finished` also open and close the call in `openTools`: the start stamp gives
 *     the fallback duration;
 *   - a `data-tool-progress` sets the activity line of its call, and never lands in the message;
 *   - a data frame is checked with `checkChatPart` at receipt: an invalid part of a known type is
 *     dropped with a warning, and a part of a type that this build does not know passes unchanged;
 *   - a `data-ask` docks or settles its prompt, and a report spawn pokes the report-children listing;
 *   - a `data-pause` docks or removes the pause prompt of the turn. A sub-agent pause does too, before the
 *     sub-agent routing drops it: the resume of the turn also resumes the sub-agent;
 *   - `finish`/`error` end the stream, and the driver of the turn reads them, thus they apply nothing.
 *     Only a sub-agent gives an `iteration`, thus the routing above takes each one.
 *
 * Each frame is a fresh object that the client parsed from the stream, thus the store shares no
 * reference with a producer.
 */
export function applyServerFrame(frame: ChatFrame): void {
    // A frame outside a turn has no message to land in.
    if (currentTurnId === null) return;
    if (frame.type === "finish" && !isSubAgentEvent(frame))
        turnTerminal = frame.turnUsage === undefined ? {} : { turnUsage: frame.turnUsage };
    if (frame.type === "error" && !isSubAgentEvent(frame)) turnTerminal = { error: frame.message };
    // A retry of a model request shows in the header until a later frame of the turn: the request then gave a part
    // of its reply, or it failed and the turn moved on. The part is transient, thus it never lands in the message.
    if (frame.type === "data-model-retry") {
        const checked = checkChatPart(frame);
        if (
            checked.ok &&
            isKnownPartFrame(checked.frame) &&
            checked.frame.type === "data-model-retry"
        ) {
            setModelRetry({
                attempt: checked.frame.attempt,
                maxRetries: checked.frame.maxRetries,
                status: checked.frame.status,
            });
        }
        return;
    }
    setModelRetry(null);
    // Sub-agent traffic is ROUTED, not discarded. Its tool calls are far too numerous to become
    // transcript blocks — that would bury the conversation — but dropping it entirely made a long tool
    // call indistinguishable from a wedged one. It becomes one activity line on the tool block it is
    // running inside, and never reaches the translation below.
    if (isSubAgentEvent(frame)) {
        const pause = pausePartOf(frame);
        if (pause !== null) notePauseOfTurn(pause);
        else applySubAgentActivity(frame);
        return;
    }

    switch (frame.type) {
        case "message-start":
            applyMessageStart(frame);
            return;
        case "text-delta":
            applyFrame(frame);
            return;
        case "text-superseded":
            // The fold of the harness shortens the text part, and the first delta of the new attempt continues
            // that part. The TUI cuts nothing itself, thus it holds no second text rule beside the fold.
            applyFrame(frame);
            return;
        case "tool-started":
            openTools.set(frame.toolUseId, Date.now());
            // A new call starts with no innermost agent known, so the depth bar drops. Without this
            // reset the first call's deepest nesting would gate every later call's activity line.
            deepestSubAgentDepth = 0;
            applyFrame(frame);
            return;
        case "tool-finished": {
            // A call to an instance starts its turn, or answers its question: the state of the instance changed.
            if (isAgentTool(frame.name) && threadStream !== null) {
                void refreshAgentInstances(
                    threadStream.analysisId,
                    threadStream.threadId,
                    threadStream.agents,
                );
            }
            const startedAt = openTools.get(frame.toolUseId);
            openTools.delete(frame.toolUseId);
            // The harness measures each call around its own dispatch, thus its
            // figure is the only accurate one. This bracket cannot measure a call:
            // the loop emits every start of a round before it dispatches anything,
            // and every finish after the round settles. Thus the interval between
            // the two frames is the round, and each call of a multi-call round
            // observes one identical figure.
            //
            // The bracket stays as the fallback for a harness that sends no
            // duration, which is the read that `ToolFinishedEvent` asks a host for.
            applyFrame(
                frame.durationMs === undefined && startedAt !== undefined
                    ? { ...frame, durationMs: Date.now() - startedAt }
                    : frame,
            );
            return;
        }
        case "data-tool-progress": {
            // The progress of a call is the activity line of its block. The part is transient, thus it never lands in the message.
            const checked = checkChatPart(frame);
            const id = assistantId;
            if (
                id !== null &&
                checked.ok &&
                isKnownPartFrame(checked.frame) &&
                checked.frame.type === "data-tool-progress"
            ) {
                setToolActivity(id, checked.frame.toolUseId, checked.frame.text);
            }
            return;
        }
        default:
            return readChatTail(frame, applyDataFrame);
    }
}

/** Apply a data frame, then run the side effect of an ask or of a report spawn. */
function applyDataFrame(frame: ChatPartFrame): void {
    applyFrame(frame);
    if (!isKnownPartFrame(frame)) return;
    if (frame.type === "data-ask") {
        // The ask part reconciles under one id: `pending` opens the card and docks the prompt; a
        // terminal re-emission folds latest-wins onto the same card and drains the queue entry.
        if (frame.status === "pending") {
            pushAsk({
                askId: frame.id,
                title: frame.title,
                command: frame.command,
                detail: frame.detail,
            });
        } else {
            settleAsk(frame.id);
        }
    } else if (frame.type === "data-pause") {
        notePauseOfTurn(frame);
    } else if (frame.type === "data-child-session-started" && frame.threadType === "report") {
        // The spawn wrote its thread row BEFORE it emitted this part, thus a read now finds the
        // row and the entry paints inside the turn. The settle-edge read of `watchReportChildren`
        // stays the authority for the title, which pg seeds after the child's first message.
        if (threadStream !== null)
            void refreshReportChildren(threadStream.analysisId, threadStream.threadId);
    }
}

/** Dock or remove the pause prompt of the live turn. The part names its turn in `workId`. */
function notePauseOfTurn(part: PausePart): void {
    if (threadStream === null) return;
    notePausePart({ analysisId: threadStream.analysisId, threadId: threadStream.threadId }, part);
}

/** Push a message of the user at the tail, with its text part, re-enforcing the mount cap. */
function pushUserMessage(id: string, text: string, delivery: MessageDelivery): void {
    setMessages(
        produce((msgs) => {
            msgs.push({ id, role: "user", parts: [{ type: "text", text }], delivery });
            while (msgs.length > MESSAGE_CAP) msgs.shift();
        }),
    );
}

/**
 * Set the delivery state of a message of this client that no turn took yet. `null` marks a message that opened its
 * turn. A message that is gone, or that a turn took already, keeps its state.
 */
function setDelivery(id: string, delivery: MessageDelivery | null): void {
    setMessages(
        produce((msgs) => {
            const msg = msgs.find((m) => m.id === id);
            if (msg === undefined || !isPending(msg)) return;
            if (delivery === "queued" && msg.delivery !== "queued") offerSendNowLater(id);
            if (delivery === null) delete msg.delivery;
            else msg.delivery = delivery;
        }),
    );
}

/** How long a message waits in the inbox before the TUI offers to send it now. A step boundary often comes sooner. */
export const SEND_NOW_DELAY_MS = 3_000;

let sendNowDelayMs = SEND_NOW_DELAY_MS;

/** Test hook: the delay of the send-now offer, thus a case waits no 3 s. */
export function __setSendNowDelayForTest(ms: number): void {
    sendNowDelayMs = ms;
}

/** Offer "send now" for the message when it still waits after {@link SEND_NOW_DELAY_MS}. */
function offerSendNowLater(id: string): void {
    runAfter(
        sendNowDelayMs,
        () =>
            setMessages(
                produce((msgs) => {
                    const msg = msgs.find((m) => m.id === id);
                    if (msg?.delivery === "queued") msg.sendNow = true;
                }),
            ),
        { unref: true },
    );
}

/** True for a message of this client that no turn took yet. Such a message stays below the live turn. */
function isPending(msg: UIMessage): boolean {
    return msg.delivery === "sending" || msg.delivery === "queued";
}

/** Insert `msg` below the messages of the live turn and above each message that no turn took yet. */
function insertBeforePending(msgs: UIMessage[], msg: UIMessage): void {
    const at = msgs.findIndex(isPending);
    if (at === -1) msgs.push(msg);
    else msgs.splice(at, 0, msg);
    while (msgs.length > MESSAGE_CAP) msgs.shift();
}

/**
 * Apply a `message-start` frame. An assistant start names the message that the next frames go to: the empty shell of
 * the turn takes the id of the server, and a start after a part opens a new assistant message. A user start, or a
 * notification, splits the assistant message: the message of this client with the same id moves to its place, and a
 * message of a different client or of the inbox lands there.
 */
function applyMessageStart(frame: MessageStartEvent): void {
    const id = (assistantId ??= randomUUIDv7());
    const result = applyChatFrame(turnMessages, frame, id);
    turnMessages = result.messages;
    if (frame.role === "assistant") {
        openAssistantMessage(result.assistantId);
        return;
    }
    if (streamPartId() !== null) commitStream();
    const landed = result.messages.find((m) => m.id === frame.messageId);
    setMessages(
        produce((msgs) => {
            const index = msgs.findIndex((m) => m.id === frame.messageId);
            const mine = msgs[index];
            if (mine !== undefined) {
                // A message that opened its turn keeps its place. A message that waited in the inbox moves to the place
                // where the turn took it.
                if (mine.delivery !== "queued") {
                    delete mine.delivery;
                    return;
                }
                msgs.splice(index, 1);
                insertBeforePending(msgs, { ...mine, delivery: "taken" });
                return;
            }
            if (landed !== undefined)
                insertBeforePending(msgs, {
                    ...landed,
                    parts: landed.parts.map((part) => ({ ...part })),
                });
        }),
    );
}

/**
 * Make `next` the assistant message that the next frames go to. A message of the store with that id is a message
 * of this turn that the transcript mounted before the stream reached it: its parts empty, and the frames build them
 * again.
 */
function openAssistantMessage(next: string): void {
    if (assistantId === next) return;
    if (streamPartId() !== null) commitStream();
    assistantId = next;
    setMessages(
        produce((msgs) => {
            const mounted = msgs.find((m) => m.id === next);
            if (mounted !== undefined) mounted.parts = [];
        }),
    );
}

/**
 * The `ctrl+x e for details` affordance appended to a failure banner. Derived from the SAME
 * `leaderSeq("e")` that app.tsx binds to open the details dialog, so the printed label can never
 * drift from the real key (it re-resolves the leader from config, exactly as the binding does).
 */
function detailsHint(): string {
    return `${sequenceLabel(leaderSeq("e"))} for details`;
}

/** Surface a store fault of the turn as a non-fatal notice — the turn itself may have succeeded. */
function reportStoreFault(storeFailed: boolean | undefined): void {
    if (storeFailed === true)
        notify({ kind: "warn", text: "Could not save the turn to the thread." });
}

/**
 * Close every tool call still open when a turn ends, then clear the pairing map. A turn that ends
 * before a tool's `tool-finished` arrives (abort mid-tool, or a failure that races the sink) would
 * otherwise strand the chip at `running` forever at idle — the same "close the open chip honestly"
 * the REPL printer does in its own `finishTurn`. The close goes through {@link applyFrame} as a
 * `tool-finished` with the `error` outcome, the terminal state that the live chip shows. It carries
 * no detail, thus the part keeps the one `tool-started` set.
 *
 * A reload of the same turn gives the call `incomplete`, which the harness records at dispatch. The
 * live surface keeps `error`, because the chip at idle must not read as running.
 *
 * The duration is absent, and deliberately so. No `tool-finished` arrived, thus no call reported
 * what it took. The elapsed time since the start stamp measures the ROUND, because the loop emits
 * every `tool-started` of a round together — so a multi-call round would strand several chips each
 * asserting one identical figure. That is the false claim `durationMs` on the event exists to
 * remove, and an unmeasured call states nothing rather than a number it did not earn.
 */
function drainOpenTools(): void {
    const id = assistantId;
    if (id !== null) {
        for (const toolUseId of openTools.keys()) {
            const call = turnToolCall(id, toolUseId);
            if (call !== undefined)
                applyFrame({
                    type: "tool-finished",
                    toolUseId,
                    name: call.toolName,
                    outcome: "error",
                    source: TOP_LEVEL_SOURCE,
                });
        }
    }
    openTools.clear();
    deepestSubAgentDepth = 0;
}

/**
 * Stamp what the finished assistant turn COST: its wall-clock duration and, when the run reported
 * one, its token rollup (the `usage` of the harness message). One write for both because they are
 * stamped at the same three moments and read on the same meta line — splitting them would be two
 * `produce` passes over the store for one settlement. Fresh field writes via `produce` so Solid
 * reconciles the edit; no-op if the message is gone.
 *
 * An absent `turnUsage` is left absent rather than written as `undefined`: nothing reported is not
 * zero spent, and the field's absence is what the meta line reads to render no figure at all.
 */
function stampTurnCost(
    assistantId: string | null,
    startedAt: number,
    turnUsage: TokenUsageRollup | undefined,
): void {
    if (assistantId === null) return;
    const durationMs = Date.now() - startedAt;
    setMessages(
        produce((msgs) => {
            const msg = msgs.find((m) => m.id === assistantId);
            if (!msg) return;
            msg.durationMs = durationMs;
            if (turnUsage) msg.usage = turnUsage;
        }),
    );
}

/**
 * Remove the just-minted empty assistant bubble on a refusal and clear the streaming signals that
 * pointed at it. A refusal comes before the turn opened, so this assistant message never got a part
 * (no deltas, no tools by construction) — leaving it mounted would render a blank assistant turn
 * beneath the error banner.
 */
function dropEmptyAssistant(assistantId: string): void {
    setStreamPartId(null);
    setStreamText("");
    setMessages(
        produce((msgs) => {
            const idx = msgs.findIndex((m) => m.id === assistantId);
            if (idx !== -1) msgs.splice(idx, 1);
        }),
    );
}

/**
 * Flag the assistant message an aborted turn streamed output into as `interrupted` — the muted marker
 * a message block renders as a suffix. This is the live abort path's write; a transcript reload derives
 * the same flag from the persisted message, so both surfaces render one marker. Only ever called for an
 * aborted turn that produced content (a no-output abort drops the shell instead), so the flag never
 * rides an empty message. A fresh field write via `produce` so Solid reconciles the edit; no-op if the
 * message is gone.
 */
function markInterrupted(assistantId: string): void {
    setMessages(
        produce((msgs) => {
            const msg = msgs.find((m) => m.id === assistantId);
            if (msg) msg.interrupted = true;
        }),
    );
}

/**
 * Whether the assistant message has produced NOTHING: no streamed text, and no part other than an empty
 * text part. Every tool call and every card lands as a part, and so does an empty delta, which is the only
 * case of a part with no content. {@link finishTurn}'s abort branch reads it to decide whether an aborted
 * turn left an empty shell to drop. Reads the reactive `streamText`/`messages`.
 */
function isEmptyAssistantShell(id: string | null): boolean {
    if (!id) return false;
    if (streamText() !== "") return false;
    const msg = messages.find((m) => m.id === id);
    return msg !== undefined && msg.parts.every((p) => p.type === "text" && p.text === "");
}

/** The newest message of this client that waits in the inbox, or `undefined`. A retract takes it back. */
function newestQueuedMessage(): UIMessage | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg?.delivery === "queued") return msg;
    }
    return undefined;
}

/**
 * Whether a message can be retracted for editing: a message of this client waits in the inbox, and no
 * retract is in flight. A turn that took the message reads it already, thus only a `queued` message comes
 * back. The retract up-arrow binding reads this for its `enabled`. Read inside a tracking scope.
 */
export function canRetract(): boolean {
    return newestQueuedMessage() !== undefined && !retractInFlight;
}

/**
 * Show the engine's `fallbackText` on a turn whose final text never streamed. An empty buffer means
 * no delta arrived since the last seal, so the FINAL assistant message's text never streamed and
 * `fallbackText` cannot duplicate anything on screen. (`fallbackText` is the last assistant message's
 * text, and the buffer empties only when a non-text part follows its deltas.) The fallback goes
 * through {@link applyFrame} as one delta, thus it lands below the part that interrupted the prose, in
 * emission order.
 */
function applyFallbackText(fallbackText: string): void {
    if (streamText().length === 0 && fallbackText.trim().length > 0)
        applyFrame({ type: "text-delta", text: fallbackText, source: TOP_LEVEL_SOURCE });
}

/** What the client knows about a turn that ended: the summary of the server, or the outcome that the stream gave. */
type TurnEnd = Pick<
    TurnSummary,
    "status" | "opened" | "turnUsage" | "fallbackText" | "storeFailed" | "failure"
>;

/**
 * Reduce how the live turn ended onto the store: flush the streamed text (or the engine's `fallbackText`
 * on a delta-less turn), close any open tool chip, stamp what the turn cost (its duration and, when the run
 * reported one, its token rollup), surface a store fault non-fatally, and set the coarse status. `filtered`
 * and `failed` also raise the error banner with an actionable line; `aborted` returns to idle with no error
 * (the user cancelled), having flushed what streamed.
 */
function finishTurn(end: TurnEnd): void {
    // The turn is settling: drop any still-pending asks so the docked prompt can never outlive its
    // turn. Each terminal re-emit already settled its own entry during the turn; this is the final
    // sweep for the abort/failure path where a terminal re-emission may never arrive. A pause ends with its turn too.
    clearTurnAsks();
    clearTurnPause();
    // The turn is ending — clear any armed interrupt window so it never carries into idle or the next turn.
    disarmInterrupt();
    const id = assistantId;
    switch (end.status) {
        case "done":
            applyFallbackText(end.fallbackText ?? "");
            commitStream();
            drainOpenTools();
            stampTurnCost(assistantId, turnStartedAt, end.turnUsage);
            reportStoreFault(end.storeFailed);
            setChatStatus("idle");
            return;
        case "filtered":
            // A refusal flushes what it carried the way `done` does (the reply may hold partial
            // prose), then raises the banner: the turn ended without an answer, and only a
            // model change can unblock it, so the user must see why it stopped.
            applyFallbackText(end.fallbackText ?? "");
            commitStream();
            drainOpenTools();
            stampTurnCost(assistantId, turnStartedAt, end.turnUsage);
            setLastTurnFailure(
                end.failure?.detailLines ?? [
                    "The model declined this request and stopped the turn.",
                ],
            );
            setErrorMsg(
                `The model declined this request and stopped the turn (content filter). Switch the chat model ("Switch chat model" in the command palette), then send the message again. — ${detailsHint()}`,
            );
            reportStoreFault(end.storeFailed);
            setChatStatus("error");
            return;
        case "aborted":
            // An aborted turn that produced nothing leaves NO empty assistant shell — the user message
            // alone stands, matching the reload (an abort persists no assistant row). One that streamed
            // output flushes it and carries the `interrupted` marker. Either way `aborted` returns to
            // idle with no error banner — the user cancelled, not a failure.
            if (id === null || isEmptyAssistantShell(id)) {
                if (id !== null) dropEmptyAssistant(id);
            } else {
                commitStream();
                drainOpenTools();
                stampTurnCost(id, turnStartedAt, end.turnUsage);
                markInterrupted(id);
            }
            reportStoreFault(end.storeFailed);
            setChatStatus("idle");
            return;
        case "failed":
        case "running": {
            // `running` is a summary read while the server still holds the turn open, after its stream
            // ended. Nothing more arrives for this turn, thus the surface ends the turn as a failure.
            commitStream();
            drainOpenTools();
            stampTurnCost(assistantId, turnStartedAt, end.turnUsage);
            const message = end.failure?.message ?? "The turn ended with no outcome.";
            setLastTurnFailure(end.failure?.detailLines ?? [message]);
            setErrorMsg(`${message} — ${detailsHint()}`);
            reportStoreFault(end.storeFailed);
            setChatStatus("error");
            return;
        }
        default: {
            const _exhaustive: never = end.status;
            throw new Error(`unhandled turn status: ${JSON.stringify(_exhaustive)}`);
        }
    }
}

/**
 * How {@link loadMessages} reads a transcript. Tests replace it, so an interleaving of two rapid loads
 * is exercisable offline. Production callers omit the argument.
 */
export type LoadOpts = {
    /**
     * One page of the transcript of a thread, as the server replays it: the newest page with no `before`, else
     * the page that the cursor `before` of an earlier page names. Real: {@link fetchMessages}, at the maximum
     * page size.
     */
    readonly fetchMessages: (
        analysisId: string,
        threadId: string,
        before?: string,
    ) => ResultAsync<MessageList, ClientError>;
};

/** The production {@link LoadOpts}. */
export const DEFAULT_LOAD_OPTS: LoadOpts = {
    fetchMessages: (analysisId, threadId, before) =>
        fetchMessages(
            analysisId,
            threadId,
            before === undefined
                ? { limit: MAX_TRANSCRIPT_TURNS }
                : { before, limit: MAX_TRANSCRIPT_TURNS },
        ),
};

// Monotonic token of the newest transcript load. Two rapid session swaps race their page reads, and the
// older load can resolve LAST; each load claims the token at entry and re-checks it after every await, so
// the newest load STARTED wins. `resetHotState` claims the token too, so a load started for a swapped-away
// session can never repopulate the cleared store.
let loadGeneration = 0;

/**
 * Load a session's transcript from the server (`GET {T}/messages`), replacing whatever was mounted.
 * The thread id equals the session id. The server pages the transcript, newest turns first; the loader
 * reads pages until it holds {@link MESSAGE_CAP} messages or the session starts, and the trailing
 * {@link MESSAGE_CAP} slice keeps the newest MESSAGES, which is the window the TUI mounts.
 *
 * A thread with no row (404: a freshly minted id whose first turn has not landed) renders empty —
 * correct and expected. A failed page ends the load with the banner, and the pages read so far are not
 * mounted: a partial transcript would show a gap in the middle of the window.
 *
 * The store mounts the harness messages of the replay as they are: the renderers read the harness
 * parts, so a reloaded card renders through the same readers as the live one. The write goes through
 * `reconcile` by message id: a message that did not change keeps its object.
 *
 * Gives `mounted` with the cursor of the stream when the transcript is on screen, `failed` for a failed read that
 * raised the banner, and `superseded` for a load that a newer one replaced.
 */
export async function loadMessages(
    analysisId: string,
    sessionId: string,
    opts: LoadOpts = DEFAULT_LOAD_OPTS,
): Promise<LoadResult> {
    const myLoad = ++loadGeneration;
    let replayed: ChatMessage[] = [];
    let failure: ClientError | null = null;
    let cursor: string | undefined;
    // The cursor of the stream of the thread, which the newest page gives.
    let streamCursor: string | null = null;
    while (replayed.length < MESSAGE_CAP) {
        const res = await opts.fetchMessages(analysisId, sessionId, cursor);
        if (myLoad !== loadGeneration) return { kind: "superseded" }; // a newer swap started while the read was in flight — drop it
        if (res.isErr()) {
            failure = res.error;
            break;
        }
        if (cursor === undefined) streamCursor = res.value.cursor;
        replayed = [...res.value.messages, ...replayed];
        if (res.value.before === null) break;
        cursor = res.value.before;
    }
    if (failure !== null && !(failure.type === "http" && failure.status === 404)) {
        const text = `Failed to load the conversation: ${describeClientError(failure)}`;
        if (isServerStateError(failure)) setServerStateError(text);
        else setErrorMsg(text);
        setChatStatus("error");
        return { kind: "failed" };
    }
    // The cap is in MESSAGES, matching the unit the live append caps by.
    setMessages(reconcile(failure === null ? replayed.slice(-MESSAGE_CAP) : [], { key: "id" }));
    return { kind: "mounted", cursor: streamCursor };
}

/**
 * How a transcript load ended. `mounted` carries the cursor of the stream of the thread from the newest page, or `null`
 * for a thread with no row.
 */
export type LoadResult =
    | { readonly kind: "mounted"; readonly cursor: string | null }
    | { readonly kind: "failed" }
    | { readonly kind: "superseded" };

/** The reads of {@link pollOpenThread}. Tests replace each one. */
export type ThreadPollOpts = {
    /** The row of a thread, or `null` when it has no live row. Real: {@link fetchThread}. */
    readonly fetchThread: (
        analysisId: string,
        threadId: string,
    ) => ResultAsync<ThreadSummary | null, ClientError>;
};

/** The production {@link ThreadPollOpts}. */
export const DEFAULT_THREAD_POLL_OPTS: ThreadPollOpts = {
    fetchThread: (analysisId, threadId) => fetchThread(analysisId, threadId),
};

/**
 * Read the row of the open thread at a tick of the poll, for the rail: its title and its activity. The stream of
 * the thread carries the turns and the changes of the agent instances, thus the poll reads no transcript and no agent list.
 */
export async function pollOpenThread(
    analysisId: string,
    threadId: string,
    opts: ThreadPollOpts = DEFAULT_THREAD_POLL_OPTS,
): Promise<void> {
    const row = await opts.fetchThread(analysisId, threadId);
    if (row.isOk()) publishThreadRow(threadId, row.value);
}

// True from the moment an in-flight `retract` passes its entry gate until its `finally`. Folded into
// `canRetract` so the up-arrow binding disables for the whole sequence, thus a second press cannot send
// a second withdraw.
let retractInFlight = false;

/**
 * Clear all hot state for an in-place session swap: stop the stream of the thread, drop the streamed
 * buffer, the error, the messages, and the per-turn adapter state, and return the status to idle. A turn
 * runs on in the server: the stream of the next open of the thread reads it. Idempotent.
 */
export function resetHotState(): void {
    // Claim the store-write token so a transcript load still awaiting the server for the OLD session
    // drops instead of repopulating the store we are about to clear.
    loadGeneration++;
    closeThreadStream();
    closeTurnState();
    // Drop any pending asks so a swap mid-decision never leaves a stale docked prompt. The same holds for a pause.
    clearTurnAsks();
    clearTurnPause();
    clearBackground();
    clearAgentInstances();
    closeAgentView();
    setThreadAttention(null);
    setStreamPartId(null);
    setStreamText("");
    setErrorMsg(null);
    serverStateBanner = null;
    setLastTurnFailure(null);
    setChatStatus("idle");
    setMessages([]);
}

/** Forget the live turn: the frame sink and the per-turn adapter state. */
function closeTurnState(): void {
    disarmInterrupt();
    currentTurnId = null;
    assistantId = null;
    abortSent = false;
    turnTerminal = {};
    turnOrigin = "user";
    turnMessages = [];
    openTools.clear();
    deepestSubAgentDepth = 0;
    turnStartedAt = 0;
}

/** How the stream of the open thread reaches the server. Tests replace each call. Production callers omit the argument. */
export type ThreadStreamOpts = AgentsOpts & {
    /** The events of the thread after `after`: `GET {T}/stream` with `Last-Event-ID`. Real: {@link streamThread}. */
    readonly streamThread: (
        analysisId: string,
        threadId: string,
        after: string | null,
        signal: AbortSignal,
    ) => ResultAsync<AsyncGenerator<Result<ThreadStreamEvent, ClientError>>, ClientError>;
    /** The background calls of the thread at the open: `GET {T}/background`. Real: {@link fetchBackground}. */
    readonly fetchBackground: (
        analysisId: string,
        threadId: string,
    ) => ResultAsync<BackgroundList, ClientError>;
    /** The summary of an ended turn, with its remedy: `GET {T}/turns/:turnId?wait=end`. Real: {@link fetchEndedTurn}. */
    readonly fetchTurn: (
        analysisId: string,
        threadId: string,
        turnId: string,
    ) => ResultAsync<TurnSummary, ClientError>;
    /** Wait `ms`, or less when `signal` aborts. Real: `Promise.sleep` with the abort. */
    readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

/** The production {@link ThreadStreamOpts}. */
export const DEFAULT_THREAD_STREAM_OPTS: ThreadStreamOpts = {
    ...DEFAULT_AGENTS_OPTS,
    streamThread: (analysisId, threadId, after, signal) =>
        streamThread(analysisId, threadId, after, signal),
    fetchBackground: (analysisId, threadId) => fetchBackground(analysisId, threadId),
    fetchTurn: (analysisId, threadId, turnId) => fetchEndedTurn(analysisId, threadId, turnId),
    sleep: (ms, signal) => sleepUntilAbort(ms, signal),
};

/**
 * Open a conversation: load its transcript, then read the stream of the thread from the cursor of the newest page. The
 * stream gives what came after the page, thus a turn that ends during the load still shows. A failed load reads the
 * stream from the turn in flight, thus a later turn shows live. A load that a newer one superseded opens no stream.
 * Resolves when the stream stops: at a swap ({@link resetHotState}), or at the open of a different thread.
 */
export async function openConversation(
    analysisId: string,
    threadId: string,
    opts: { readonly load?: LoadOpts; readonly stream?: ThreadStreamOpts } = {},
): Promise<void> {
    const result = await loadMessages(analysisId, threadId, opts.load);
    if (result.kind === "superseded") return;
    await openThreadStream(
        analysisId,
        threadId,
        opts.stream,
        result.kind === "mounted" ? result.cursor : null,
    );
}

/**
 * Read the stream of the thread after the cursor `after` (`null`: from the turn in flight), until
 * {@link closeThreadStream} or the open of a different thread. A break opens the
 * stream again from the cursor of the last event, after a wait of 1 s, 2 s, 4 s, up to 10 s, thus no event comes two
 * times. The background calls of the thread come first, from their list.
 */
export async function openThreadStream(
    analysisId: string,
    threadId: string,
    opts: ThreadStreamOpts = DEFAULT_THREAD_STREAM_OPTS,
    after: string | null = null,
): Promise<void> {
    closeThreadStream();
    const mine = { analysisId, threadId, controller: new AbortController(), agents: opts };
    threadStream = mine;
    const { signal } = mine.controller;
    // The stream gives each later change of the agent instances: the open reads the list one time.
    void refreshAgentInstances(analysisId, threadId, opts);
    (await opts.fetchBackground(analysisId, threadId)).match(
        (list) => {
            if (threadStream === mine) setBackgroundItems(list.items);
        },
        (e) =>
            getLogger("chat").debug(
                { threadId, err: describeClientError(e) },
                "the background calls of the thread could not be read",
            ),
    );
    // A function and not an inline test: a swap changes `threadStream` during each await below.
    const current = (): boolean => threadStream === mine && !signal.aborted;
    let cursor = after;
    let breaks = 0;
    while (current()) {
        const opened = await opts.streamThread(analysisId, threadId, cursor, signal);
        if (opened.isOk()) {
            for await (const item of opened.value) {
                if (!current()) return;
                if (item.isErr()) {
                    if (item.error.type === "bad_json")
                        getLogger("chat").warn(
                            { detail: item.error.detail },
                            "thread event dropped: it is not JSON",
                        );
                    else
                        getLogger("chat").debug(
                            { threadId, err: describeClientError(item.error) },
                            "the stream of the thread broke",
                        );
                    continue;
                }
                breaks = 0;
                await applyThreadEvent(item.value, mine, opts);
                cursor = item.value.cursor;
            }
        } else if (opened.error.type !== "aborted") {
            getLogger("chat").debug(
                { threadId, err: describeClientError(opened.error) },
                "the stream of the thread could not open",
            );
        }
        if (!current()) return;
        breaks += 1;
        await opts.sleep(streamRetryDelayMs(breaks), signal);
    }
}

/** Stop the stream of the open thread. */
export function closeThreadStream(): void {
    threadStream?.controller.abort();
    threadStream = null;
}

/** Apply one event of the stream of the thread to the store. */
async function applyThreadEvent(
    event: ThreadStreamEvent,
    stream: NonNullable<typeof threadStream>,
    opts: ThreadStreamOpts,
): Promise<void> {
    switch (event.type) {
        case "turn-started":
            // A turn whose end the stream did not give (a cursor at a later turn after a break) ends here.
            if (currentTurnId !== null && currentTurnId !== event.turnId) {
                commitStream();
                drainOpenTools();
                closeTurnState();
            }
            if (currentTurnId === event.turnId) return;
            currentTurnId = event.turnId;
            turnOrigin = event.origin;
            turnStartedAt = Number.isNaN(Date.parse(event.openedAt))
                ? Date.now()
                : Date.parse(event.openedAt);
            setErrorMsg(null);
            setLastTurnFailure(null);
            setChatStatus("busy");
            return;
        case "frame":
            if (event.turnId === currentTurnId) applyServerFrame(event.frame);
            return;
        case "turn-ended": {
            if (event.turnId !== currentTurnId) return;
            const summary = await opts.fetchTurn(stream.analysisId, stream.threadId, event.turnId);
            if (threadStream !== stream || currentTurnId !== event.turnId) return;
            // A wake turn has no summary in the registry of the server: the outcome of the stream ends it.
            finishTurn(
                summary.isOk() && summary.value.status !== "running"
                    ? summary.value
                    : endOfStream(event.outcome),
            );
            closeTurnState();
            return;
        }
        case "item":
            // An item from an instance changes its state, for example an ask. The poll reads the rest.
            if (event.source.startsWith(INSTANCE_SOURCE_PREFIX))
                void refreshAgentInstances(stream.analysisId, stream.threadId, opts);
            if (event.kind === AGENT_PROGRESS_KIND)
                applyAgentProgress(
                    event.source,
                    event.state,
                    event.display.detail ?? event.display.title,
                );
            else applyItemState(event.itemId, event.state);
            return;
        case "background-item":
            // A call that sends to an instance starts or ends the turn of the instance.
            if (isAgentTool(event.item.title))
                void refreshAgentInstances(stream.analysisId, stream.threadId, opts);
            upsertBackgroundItem(event.item);
            noteBackgroundState(event.item);
            return;
        case "call-part":
            applyCallPart(event.callId, event.part);
            return;
        case "attention":
            setThreadAttention(event.attention);
            return;
        default: {
            const _exhaustive: never = event;
            throw new Error(`unhandled thread event: ${JSON.stringify(_exhaustive)}`);
        }
    }
}

/** The end of a turn whose summary the server does not hold: the outcome of the stream, with what its terminal frame said. */
function endOfStream(outcome: ThreadTurnOutcome): TurnEnd {
    const end: TurnEnd = { status: outcome };
    if (turnTerminal.turnUsage !== undefined) end.turnUsage = turnTerminal.turnUsage;
    if (turnTerminal.error !== undefined)
        end.failure = { message: turnTerminal.error, detailLines: [turnTerminal.error] };
    return end;
}

/**
 * The delivery state of a message of this client from an `item` event. `taken` changes nothing here: the
 * `message-start` of the message moves it to its place. A message that a stop withdrew was not delivered, and a
 * message that a stop returned waits again.
 */
function applyItemState(itemId: string, state: ThreadItemState): void {
    switch (state) {
        case "queued":
        case "returned":
            setDelivery(itemId, "queued");
            return;
        case "withdrawn":
            setDelivery(itemId, "not_delivered");
            return;
        case "taken":
            return;
        default: {
            const _exhaustive: never = state;
            throw new Error(`unhandled item state: ${JSON.stringify(_exhaustive)}`);
        }
    }
}

/** The kind of the item that an agent instance puts into its parent to tell how its task goes. */
const AGENT_PROGRESS_KIND = "agent.progress";

/** The prefix of the source of an item that an agent instance wrote. The id of the instance thread follows it. */
const INSTANCE_SOURCE_PREFIX = "instance:";

/**
 * True for a call whose turn of the instance still runs: a call in flight, or a call in the background that runs. An
 * answer to a question ends at once, thus it has no turn to report on.
 */
function runsTurnOfAgent(part: LiveToolCallPart): boolean {
    return (
        part.outcome === undefined ||
        (part.outcome === "backgrounded" && (part.backgroundState ?? "running") === "running")
    );
}

/**
 * Write the progress of an agent instance as the activity line of the newest call that sends to it, whose turn runs. A later note
 * replaces the line, the same as the harness merges the notes into one item. The handle of the sender comes from the
 * agent list of the thread. A sender that the list does not hold yet goes to the newest call to any instance.
 */
function applyAgentProgress(source: string, state: ThreadItemState, text: string): void {
    if (state !== "queued" && state !== "returned") return;
    const instanceThreadId = source.startsWith(INSTANCE_SOURCE_PREFIX)
        ? source.slice(INSTANCE_SOURCE_PREFIX.length)
        : undefined;
    const sender = agentInstances().find((instance) => instance.threadId === instanceThreadId);
    for (let mi = messages.length - 1; mi >= 0; mi--) {
        const msg = messages[mi];
        if (msg === undefined) continue;
        for (let pi = msg.parts.length - 1; pi >= 0; pi--) {
            const part = msg.parts[pi];
            if (part?.type !== "tool-call") continue;
            const target = agentTargetOf(part);
            if (target === undefined || !runsTurnOfAgent(part)) continue;
            // A start names the role of its agent, and a send names the handle.
            if (
                sender !== undefined &&
                target.name !== (target.start ? sender.kind : sender.handle)
            )
                continue;
            setToolActivity(msg.id, part.toolCallId, text);
            return;
        }
    }
}

/** Write the state of a background call, and the turn that took its end, on the tool block of the call. */
function noteBackgroundState(item: BackgroundItem): void {
    setMessages(
        produce((msgs) => {
            for (const msg of msgs) {
                const index = msg.parts.findIndex(
                    (part) => part.type === "tool-call" && part.toolCallId === item.toolCallId,
                );
                const part = msg.parts[index];
                if (part?.type !== "tool-call") continue;
                // Fresh object so Solid reconciles the edit.
                msg.parts[index] = {
                    ...part,
                    backgroundState: item.state,
                    backgroundEndedInTurnId: item.endedInTurnId,
                };
                return;
            }
        }),
    );
}

/**
 * Write one live part of a background call as the activity line of its tool block: the progress of the call, or what
 * its sub-agent does. The transcript holds no part of it, the same as for a call in a turn.
 */
function applyCallPart(callId: string, part: ChatFrame): void {
    let label: string | null = null;
    if (part.type === "data-tool-progress") {
        const checked = checkChatPart(part);
        if (
            checked.ok &&
            isKnownPartFrame(checked.frame) &&
            checked.frame.type === "data-tool-progress"
        )
            label = checked.frame.text;
    } else {
        label = subAgentActivityLabel(part);
    }
    if (label === null) return;
    for (const msg of messages) {
        const call = msg.parts.find((p) => p.type === "tool-call" && p.backgroundCallId === callId);
        if (call?.type === "tool-call") {
            setToolActivity(msg.id, call.toolCallId, label);
            return;
        }
    }
}

/** How {@link send} reaches the server. Tests replace it. Production callers omit the argument. */
export type SendOpts = {
    /** `POST {T}/chat`. Real: {@link sendMessage}. */
    readonly postMessage: (
        analysisId: string,
        threadId: string,
        messageId: string,
        message: string,
    ) => ResultAsync<SendMessageResponse, ClientError>;
};

/** The production {@link SendOpts}. */
export const DEFAULT_SEND_OPTS: SendOpts = {
    postMessage: (analysisId, threadId, messageId, message) =>
        sendMessage(analysisId, threadId, { messageId, message }),
};

/**
 * Send a message of the user. The message shows at once as `sending`, and the answer of the server makes it
 * `queued` when a turn runs, or delivered when it opened a turn. The stream of the thread does the rest: the
 * turn, its frames, and the move of a queued message to the place where a turn took it. A refusal leaves the
 * message `not_delivered` and raises the banner.
 */
export async function send(
    turn: { sessionId: string; analysisId: string; userText: string },
    opts: SendOpts = DEFAULT_SEND_OPTS,
): Promise<void> {
    const myLoad = loadGeneration;
    const messageId = randomUUIDv7();
    if (currentTurnId === null) {
        setErrorMsg(null);
        setLastTurnFailure(null);
    }
    pushUserMessage(messageId, turn.userText, "sending");
    const sent = await opts.postMessage(turn.analysisId, turn.sessionId, messageId, turn.userText);
    // A swap cleared the store, and the message of the old thread is gone with it.
    if (myLoad !== loadGeneration) return;
    sent.match(
        (answer) => setDelivery(messageId, answer.disposition === "queued" ? "queued" : null),
        (e) => {
            setDelivery(messageId, "not_delivered");
            const gone = e.type === "http" && e.body.error === "not_found";
            const line = gone
                ? "This conversation thread is no longer available."
                : `Could not send the message: ${describeClientError(e)}`;
            setLastTurnFailure([line]);
            if (isServerStateError(e)) setServerStateError(`${line} — ${detailsHint()}`);
            else setErrorMsg(`${line} — ${detailsHint()}`);
            if (currentTurnId === null) setChatStatus("error");
        },
    );
}

/** How {@link abort} and {@link stopPausedTurn} reach the server. Tests replace it. */
export type AbortOpts = {
    /** Stop the turn: `POST {T}/turns/:turnId/abort`. Real: the client `abortTurn`. */
    readonly abortTurn: (
        analysisId: string,
        threadId: string,
        turnId: string,
    ) => ResultAsync<unknown, ClientError>;
};

/** The production {@link AbortOpts}. */
export const DEFAULT_ABORT_OPTS: AbortOpts = {
    abortTurn: (analysisId, threadId, turnId) => abortTurn(analysisId, threadId, turnId),
};

/**
 * Stop the live turn of the open thread (the abort keybinding). The stop ends the turn only: a background call of
 * the turn runs on, and the activity panel stops it. The end of the turn comes on the stream.
 */
export function abort(opts: AbortOpts = DEFAULT_ABORT_OPTS): void {
    const stream = threadStream;
    const turnId = currentTurnId;
    // Once the turn's abort is fired there is nothing left to interrupt, so disarm the double-press
    // window now — the status hint falls back to its resting form immediately rather than staying
    // accented through the turn's unwind.
    disarmInterrupt();
    if (stream === null || turnId === null || abortSent) return;
    abortSent = true;
    void opts.abortTurn(stream.analysisId, stream.threadId, turnId).match(
        () => undefined,
        (e) =>
            notify({ kind: "error", text: `Could not stop the turn: ${describeClientError(e)}` }),
    );
}

/** Stop the turn of the pause prompt. The stream ends the turn as aborted, and the prompt goes. */
export function stopPausedTurn(
    scope: { analysisId: string; threadId: string; turnId: string },
    opts: AbortOpts = DEFAULT_ABORT_OPTS,
): void {
    void opts.abortTurn(scope.analysisId, scope.threadId, scope.turnId).match(
        () => undefined,
        (e) =>
            notify({ kind: "error", text: `Could not stop the turn: ${describeClientError(e)}` }),
    );
}

/** How {@link sendNow} reaches the server. Tests replace it. */
export type SendNowOpts = {
    /** `POST {T}/turns/:turnId/interrupt`. Real: {@link interruptTurn}. */
    readonly interruptTurn: (
        analysisId: string,
        threadId: string,
        turnId: string,
    ) => ResultAsync<InterruptTurnResponse, ClientError>;
};

/** The production {@link SendNowOpts}. */
export const DEFAULT_SEND_NOW_OPTS: SendNowOpts = {
    interruptTurn: (analysisId, threadId, turnId) => interruptTurn(analysisId, threadId, turnId),
};

// True while a send-now request is in flight, thus a second press sends no second request.
let sendNowInFlight = false;

/** Whether a message of this client waited long enough in the inbox of the live turn to send it now. Read in a tracking scope. */
export function canSendNow(): boolean {
    return (
        currentTurnId !== null &&
        !sendNowInFlight &&
        messages.some((m) => m.delivery === "queued" && m.sendNow === true)
    );
}

/**
 * Send the queued messages now: the live turn stops its model request and takes them. The text of the stopped request
 * leaves the transcript through the `text-superseded` frame of the stream. A turn that runs no model request takes the
 * messages at its next step boundary, and a notice says so.
 */
export async function sendNow(opts: SendNowOpts = DEFAULT_SEND_NOW_OPTS): Promise<void> {
    const stream = threadStream;
    const turnId = currentTurnId;
    if (!canSendNow() || stream === null || turnId === null) return;
    sendNowInFlight = true;
    try {
        (await opts.interruptTurn(stream.analysisId, stream.threadId, turnId)).match(
            (answer) => {
                switch (answer.outcome) {
                    case "interrupted":
                    case "sent":
                        return;
                    case "no_request":
                        notify({
                            kind: "info",
                            text: "The turn takes your message at its next step.",
                        });
                        return;
                    case "not_found":
                        notify({
                            kind: "info",
                            text: "The turn ended. Your message starts the next turn.",
                        });
                        return;
                    default: {
                        const _exhaustive: never = answer.outcome;
                        throw new Error(
                            `unhandled interrupt outcome: ${JSON.stringify(_exhaustive)}`,
                        );
                    }
                }
            },
            (e) =>
                notify({
                    kind: "error",
                    text: `Could not send the message now: ${describeClientError(e)}`,
                }),
        );
    } finally {
        sendNowInFlight = false;
    }
}

/** How {@link retract} takes a message back. Tests replace it. Production callers omit the argument. */
export type RetractOpts = {
    /** Withdraw a message that waits in the inbox: `DELETE {T}/inbox/:messageId`. Real: {@link withdrawMessage}. */
    readonly withdraw: (
        analysisId: string,
        threadId: string,
        messageId: string,
    ) => ResultAsync<WithdrawResponse, ClientError>;
};

/** The production {@link RetractOpts}. */
export const DEFAULT_RETRACT_OPTS: RetractOpts = {
    withdraw: (analysisId, threadId, messageId) => withdrawMessage(analysisId, threadId, messageId),
};

/**
 * Take back the newest message of this client that waits in the inbox, for editing (see {@link canRetract}).
 * `seedComposer` is the widget callback that puts the text back in the composer. The message leaves the
 * transcript only when the server withdrew it: a turn that took it already reads it, and the message stays with a
 * notice.
 */
export async function retract(
    seedComposer: (text: string) => void,
    opts: RetractOpts = DEFAULT_RETRACT_OPTS,
): Promise<void> {
    if (!canRetract()) return;
    const stream = threadStream;
    const queued = newestQueuedMessage();
    if (stream === null || queued === undefined) return;
    retractInFlight = true;
    try {
        const messageId = queued.id;
        const firstPart = queued.parts[0];
        const text = firstPart?.type === "text" ? firstPart.text : "";
        const myLoad = loadGeneration;
        const withdrawn = await opts.withdraw(stream.analysisId, stream.threadId, messageId);
        if (myLoad !== loadGeneration) return;
        withdrawn.match(
            (answer) => {
                if (answer.kind !== "withdrawn") {
                    notify({ kind: "info", text: "Kept your message — the turn took it already." });
                    return;
                }
                setMessages(
                    produce((msgs) => {
                        const index = msgs.findIndex((m) => m.id === messageId);
                        if (index !== -1) msgs.splice(index, 1);
                    }),
                );
                seedComposer(text);
            },
            (e) =>
                notify({
                    kind: "error",
                    text: `Could not retract the message: ${describeClientError(e)}`,
                }),
        );
    } finally {
        retractInFlight = false;
    }
}

/** One openable the `o` binding or the "Browse artifacts…" picker can act on: the analysis scope + the entry. */
export type SessionOpenable = { analysisId: string; entry: OpenableEntry };

/**
 * The openable entries of one part, read through the shared readers that the card renderer uses: a
 * pixel-shaped presentation gives one entry, and a file reference gives one entry per file.
 */
function openableEntries(part: Part): OpenableEntry[] {
    // The registry key is the discriminant: a part of a type this build does not know has no reader here.
    if (!isKnownPart(part)) return [];
    switch (part.type) {
        case "data-presentation": {
            // The reader deep-copies the chart spec, and a store proxy cannot be cloned, thus the reader
            // gets the plain part that the proxy wraps.
            const view = readPresentation(unwrap(part));
            return view.shape === "card" ? [view.entry] : [];
        }
        case "data-file-reference":
            return readFileReference(part).entries;
        default:
            return [];
    }
}

/**
 * Every openable card entry currently in the transcript, NEWEST first (latest message + latest-emitted
 * part first), excluding the non-openable `unavailable` entries (a failed preview has nothing to open).
 * The `o` binding opens `[0]` (the most recent); the picker lists them all. `analysisId` is the analysis
 * of the open workspace, because the transcript of a session belongs to that analysis, and each entry
 * resolves against its workspace root. Read in a tracking scope — reactive on the message store.
 */
export function sessionOpenables(analysisId: string): SessionOpenable[] {
    const out: SessionOpenable[] = [];
    for (const message of [...messages].reverse()) {
        // A file that a later card of the same message shows again lists one time, as the transcript shows it.
        const superseded = supersededFileReferences(message.parts);
        for (const [index, part] of [...message.parts.entries()].reverse()) {
            const kept = superseded.get(index);
            const card = kept === undefined ? part : kept;
            if (card === null) continue;
            for (const entry of openableEntries(card).reverse()) {
                if (entry.target.kind !== "unavailable") out.push({ analysisId, entry });
            }
        }
    }
    return out;
}

/** The most recently emitted plan card in the mounted transcript, as the card renders it, or null when none exists. */
export function latestPlanCard(): {
    planId: string;
    title: string;
    steps: PlanCardStepView[];
} | null {
    for (const message of [...messages].reverse()) {
        for (const part of [...message.parts].reverse()) {
            if (isKnownPart(part) && part.type === "data-plan") return readPlanCard(part);
        }
    }
    return null;
}

/**
 * The session's own sent prompts, NEWEST first — the entry list the composer's up/down history recall
 * steps through. Walks the mounted transcript for `user` turns, joining each one's text parts in order
 * (a live send makes exactly one; a thread replay can give several) and skipping any turn whose text
 * comes out empty.
 *
 * Runs of identical ADJACENT prompts collapse to a single entry, so re-sending the same text after a
 * failed turn costs one recall step rather than two. Identical prompts separated by a different one stay
 * DISTINCT — which is exactly why recall must address entries by a STORED position and never by searching
 * this list for the buffer's text: a search resolves every occurrence to the newest one, so stepping back
 * from an older duplicate would silently skip every entry between them.
 *
 * The exclusions are structural, not a filter kept here: {@link pushUserMessage} is called only by `send`,
 * so docked-ask answers and the `/quit` aliases never become user messages, and a retract splices its turn
 * out of the store. History therefore reaches exactly as far as the mounted window ({@link MESSAGE_CAP});
 * older turns stay in the thread, unmounted. Read in a tracking scope — reactive on the message store.
 */
/**
 * Whether {@link promptHistory} would return anything — the cheap existence check the recall binding asks
 * at CONFIG time, on every keystroke, to decide whether `up` has somewhere to go or should be left to the
 * editor. Returns at the first qualifying turn instead of building the whole list, so the common case costs
 * a step or two from the tail rather than a walk of the mounted window. The full list is built only when a
 * press actually moves the recall position. Read in a tracking scope — reactive on the message store.
 */
export function hasPromptHistory(): boolean {
    for (let mi = messages.length - 1; mi >= 0; mi--) {
        const message = messages[mi];
        if (!message || message.role !== "user") continue;
        for (const part of message.parts) {
            if (part.type === "text" && part.text) return true;
        }
    }
    return false;
}

export function promptHistory(): string[] {
    const out: string[] = [];
    for (let mi = messages.length - 1; mi >= 0; mi--) {
        const message = messages[mi];
        if (!message || message.role !== "user") continue;
        let text = "";
        for (const part of message.parts) {
            if (part.type === "text") text = text ? `${text}\n${part.text}` : part.text;
        }
        // Adjacency is over PROMPTS, not raw messages: consecutive user turns are separated by their
        // assistant replies in the store, so the comparison is against the previously kept entry.
        if (!text || out[out.length - 1] === text) continue;
        out.push(text);
    }
    return out;
}
