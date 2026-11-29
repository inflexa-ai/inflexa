import { randomUUID } from "node:crypto";
import type { ModelMessage, UIMessagePart } from "ai";

import type { ChatFrame, ChatPartFrame, EventSource } from "../contracts/chat-events.js";
import { applyChatFrame, checkChatPart, isRootFrame, toChatFrame } from "../contracts/chat-frame.js";
import type { CompactionPart } from "../contracts/chat-parts.js";
import type { ChatMessage, MessagePart } from "../contracts/message.js";
import { PART_REGISTRY, type ChatPartType } from "../contracts/part-registry.js";
import { createSubAgentActivityTracker } from "../contracts/subagent-activity.js";
import type { EmitEvent, EmitFn } from "../loop/types.js";
import {
    compactionExchangeOf,
    compactionMarkerOf,
    inboxItemOf,
    isSyntheticUserMessage,
    messageAuthorOf,
    type CompactionMarker,
} from "./ai-sdk-message-storage.js";
import { conversationDisplayPart, isStoredSourcePart, type ConversationUIData, type ConversationUIMessage } from "./conversation-display-storage.js";

export type ConversationDisplayRecorder = {
    readonly emit: EmitFn;
    /**
     * Record one frame that reached the stream of the turn by another path, and forward nothing. A turn workflow
     * records each frame of its stream with it, the frames that a replay of a tool step gives again included.
     */
    observe(frame: ChatFrame): void;
    /** The id of the assistant message that the next parts go to. A marker of a round gives the next message a new id. */
    assistantMessageId(): string;
    /** The id of the user message of the turn. */
    userMessageId(): string;
    /** The user message of the turn. */
    takeOpening(): ConversationUIMessage[];
    /** The assistant message of one round, when the recorder got parts after the last take, and the divider of a marker of the round. */
    takeRound(messages: readonly ModelMessage[]): ConversationUIMessage[];
    /** The `data-pause` parts of the open round, in one assistant message with the id of the round, or none. The round stays open. */
    openRoundPauses(): ConversationUIMessage[];
    /** The whole turn in one projection. `runChatTurn` stores each round with `takeOpening` and `takeRound` instead. */
    finish(options?: { readonly fallbackText?: string; readonly interrupted?: boolean }): ConversationUIMessage[];
};

export type ConversationDisplayRecorderOptions = {
    readonly userText: string;
    /** Who sent the user message. The `message-start` of the user message carries it when present. */
    readonly author?: string;
    /** The root agent of the turn. Its call path is `[agentId]`, and an event with a longer path is from a sub-agent. */
    readonly agentId: string;
    readonly sink: EmitFn;
    /** The clock for the times of the sub-agent activity, in milliseconds. The default is the wall clock. */
    readonly now?: () => number;
    /**
     * The ids of the messages of the turn: the user message, and the assistant message after each marker, from 0 on.
     * A turn workflow gives ids from its turn id, thus a replay gives the same ids. The default is a random id.
     */
    readonly messageIds?: { readonly user: string; readonly assistant: (index: number) => string };
};

type DisplayPart = UIMessagePart<ConversationUIData, Record<string, never>>;

function jsonCopy<T>(value: T): T {
    return structuredClone(value);
}

const DURABLE_CONVERSATION_PART_TYPES: ReadonlySet<string> = new Set(
    Object.entries(PART_REGISTRY)
        .filter(([, descriptor]) => descriptor.consumer === "conversation" && !descriptor.transient)
        .map(([type]) => type),
);

function durableConversationType(type: string): type is ChatPartType {
    return DURABLE_CONVERSATION_PART_TYPES.has(type);
}

/** Each chat event type is named without the `data-` prefix, thus a `data-` frame is a part frame. */
function isPartFrame(frame: ChatFrame): frame is ChatPartFrame {
    return frame.type.startsWith("data-");
}

/** The checked part of a data frame, copied at receipt, because the emitter keeps its own reference to the payload. */
function recordedPart(frame: ChatPartFrame): ChatPartFrame {
    const checked = checkChatPart(frame);
    if (!checked.ok) throw new Error(`Invalid emitted conversation part ${frame.type}: ${checked.error}`);
    return jsonCopy(checked.frame);
}

/**
 * The stored form of the parts of one round. A round that closes ends each question that it asked, thus a
 * pending ask is stored `aborted`, and a call with no outcome is stored `incomplete` ({@link conversationDisplayPart}).
 */
function displayParts(parts: readonly MessagePart[]): DisplayPart[] {
    return parts.flatMap((part): DisplayPart[] => {
        if (part.type === "text") return part.text.length === 0 ? [] : [{ type: "text", text: part.text, state: "done" }];
        if (!isStoredSourcePart(part)) return [];
        if (part.type === "data-ask" && part.status === "pending") return [conversationDisplayPart({ ...part, status: "aborted" })];
        return [conversationDisplayPart(part)];
    });
}

/** The text of the assistant messages of a round. The text of an exchange is a summary, and no reply. */
function assistantText(messages: readonly ModelMessage[]): string {
    return messages
        .filter((message) => message.role === "assistant" && compactionExchangeOf(message) === undefined)
        .map((message) =>
            typeof message.content === "string"
                ? message.content
                : message.content
                      .filter((part) => part.type === "text")
                      .map((part) => part.text)
                      .join(""),
        )
        .join("");
}

/** The divider of a compaction marker: a `system` message with the part at the final status of the compaction. */
function compactionDivider(marker: CompactionMarker): ConversationUIMessage {
    const compaction: CompactionPart = {
        type: "data-compaction",
        id: marker.id,
        status: marker.kind === "summary" ? "done" : "failed",
        tokensBefore: marker.tokensBefore,
        durationMs: marker.durationMs,
    };
    if (marker.trigger !== undefined) compaction.trigger = marker.trigger;
    const part = conversationDisplayPart(compaction);
    return { id: marker.id, role: "system", parts: [part] };
}

/** The text of a user message, in the order of its text parts. */
function userText(message: ModelMessage): string {
    if (typeof message.content === "string") return message.content;
    if (message.role !== "user") return "";
    return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * The display of a row that renders an item of the inbox: a message of a person as a user message, and each other
 * item as a `system` notification with the display descriptor of its kind. Each one has the id of its item.
 */
function inboxDisplayOf(message: ModelMessage): ConversationUIMessage[] {
    const item = inboxItemOf(message);
    if (item === undefined) return [];
    if (!isSyntheticUserMessage(message)) {
        const author = messageAuthorOf(message);
        const shown: ConversationUIMessage = { id: item.id, role: "user", parts: [{ type: "text", text: userText(message), state: "done" }] };
        if (author !== undefined) shown.metadata = { author };
        return [shown];
    }
    const text = item.detail === undefined ? item.title : `${item.title}\n${item.detail}`;
    return [{ id: item.id, role: "system", parts: [{ type: "text", text, state: "done" }], metadata: { notification: { kind: item.kind, itemId: item.id } } }];
}

/**
 * Record the display of a turn through the same translation path as a live surface: each event becomes a
 * frame (`toChatFrame`), and the frames build the messages of the round (`applyChatFrame`). Only a part that
 * the conversation keeps enters the record.
 */
export function createConversationDisplayRecorder(options: ConversationDisplayRecorderOptions): ConversationDisplayRecorder {
    // One id for each message of the turn, thus the rounds of a turn replay as one assistant message.
    const userMessageId = options.messageIds?.user ?? randomUUID();
    let assistantIndex = 0;
    const assistantIdAt = (index: number): string => options.messageIds?.assistant(index) ?? randomUUID();
    let assistantMessageId = assistantIdAt(assistantIndex);
    let userAnnounced = false;
    let announcedAssistantId: string | undefined;
    const rootSource: EventSource = { agentId: options.agentId, callPath: [options.agentId] };
    // The messages of the open round. A later update of a part lands in the next round, and the replay replaces the earlier copy.
    let round: ChatMessage[] = [];
    let finished = false;
    const now = options.now ?? Date.now;
    const subAgentActivity = createSubAgentActivityTracker();

    function apply(frame: ChatFrame): void {
        round = applyChatFrame(round, frame, assistantMessageId).messages;
    }

    function roundParts(): readonly MessagePart[] {
        return round.find((message) => message.id === assistantMessageId)?.parts ?? [];
    }

    function hasText(): boolean {
        return roundParts().some((part) => part.type === "text" && part.text.length > 0);
    }

    function appendText(text: string): void {
        if (text.length > 0) apply({ type: "text-delta", text, source: rootSource });
    }

    function record(event: Parameters<EmitFn>[0]): void {
        const frame = toChatFrame(event, rootSource);
        if (frame !== null) observe(frame);
    }

    function observe(frame: ChatFrame): void {
        if (finished) return;
        // The tracker reads the frames of the sub-agents, and `applyChatFrame` ignores them.
        const activity = subAgentActivity.track(frame, now());
        if (activity !== null && durableConversationType(activity.type)) apply(recordedPart(activity));
        if (!isRootFrame(frame)) return;
        if (isPartFrame(frame)) {
            if (durableConversationType(frame.type)) apply(recordedPart(frame));
            return;
        }
        apply(frame);
    }

    function userMessageStart(): EmitEvent {
        const start: Extract<EmitEvent, { type: "message-start"; role: "user" }> = {
            type: "message-start",
            messageId: userMessageId,
            role: "user",
            text: options.userText,
            source: rootSource,
        };
        if (options.author !== undefined) return { ...start, author: options.author };
        return start;
    }

    function assistantMessageStart(messageId: string): EmitEvent {
        return { type: "message-start", messageId, role: "assistant", source: rootSource };
    }

    /** The `message-start` of each id that the sink did not get yet. */
    function announcements(): EmitEvent[] {
        const starts: EmitEvent[] = [];
        if (!userAnnounced) {
            userAnnounced = true;
            starts.push(userMessageStart());
        }
        if (announcedAssistantId !== assistantMessageId) {
            announcedAssistantId = assistantMessageId;
            starts.push(assistantMessageStart(assistantMessageId));
        }
        return starts;
    }

    // A `message-start` goes to the sink only immediately before an event: a host reads the first call of its sink
    // as the start of the turn, and a turn that ends before any event must still get its plain refusal (for example an HTTP 402).
    const emit: EmitFn = (event) => {
        if (!finished) record(event);
        const starts = announcements();
        if (starts.length === 0) return options.sink(event);
        // The calls start in the order of the stream with no await between them: a later emit that its caller does
        // not await, for example a text delta, must not reach the sink before them.
        return Promise.all([...starts, event].map((next) => Promise.resolve(options.sink(next)))).then(() => undefined);
    };

    function takeOpening(): ConversationUIMessage[] {
        return [{ id: userMessageId, role: "user", parts: [{ type: "text", text: options.userText, state: "done" }] }];
    }

    // A divider or an item of the inbox splits the turn into two assistant messages of the replay, and two messages
    // must not share an id.
    function nextAssistant(): void {
        assistantIndex += 1;
        assistantMessageId = assistantIdAt(assistantIndex);
    }

    function takeRound(messages: readonly ModelMessage[]): ConversationUIMessage[] {
        if (!hasText()) appendText(assistantText(messages));
        const parts = displayParts(roundParts());
        round = [];
        // A take before a request puts its items at the start of the next round, and the take after a final text puts
        // them at the end of the round. The parts of the round come from the requests between the two.
        const firstReply = messages.findIndex((message) => inboxItemOf(message) === undefined);
        const leading = (firstReply === -1 ? messages : messages.slice(0, firstReply)).flatMap(inboxDisplayOf);
        const trailing = firstReply === -1 ? [] : messages.slice(firstReply).flatMap(inboxDisplayOf);
        const taken: ConversationUIMessage[] = [...leading];
        if (leading.length > 0) nextAssistant();
        if (parts.length > 0) taken.push({ id: assistantMessageId, role: "assistant", parts: jsonCopy(parts) });
        const marker = messages.map(compactionMarkerOf).find((found) => found !== undefined);
        if (marker !== undefined) {
            taken.push(compactionDivider(marker));
            nextAssistant();
        }
        if (trailing.length > 0) {
            taken.push(...trailing);
            nextAssistant();
        }
        return taken;
    }

    function openRoundPauses(): ConversationUIMessage[] {
        const parts = displayParts(roundParts().filter((part) => part.type === "data-pause"));
        return parts.length === 0 ? [] : [{ id: assistantMessageId, role: "assistant", parts: jsonCopy(parts) }];
    }

    function finish(finishOptions?: { readonly fallbackText?: string; readonly interrupted?: boolean }): ConversationUIMessage[] {
        if (!finished) {
            finished = true;
            if (!hasText() && finishOptions?.fallbackText) appendText(finishOptions.fallbackText);
        }

        const messages = takeOpening();
        const parts = displayParts(roundParts());
        if (parts.length > 0) {
            const message: ConversationUIMessage = {
                id: assistantMessageId,
                role: "assistant",
                parts: jsonCopy(parts),
            };
            if (finishOptions?.interrupted) message.metadata = { interrupted: true };
            messages.push(message);
        }
        return messages;
    }

    return { emit, observe, assistantMessageId: () => assistantMessageId, userMessageId: () => userMessageId, takeOpening, takeRound, openRoundPauses, finish };
}
