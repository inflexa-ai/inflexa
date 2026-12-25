import { randomUUID } from "node:crypto";
import type { ModelMessage, UIMessagePart } from "ai";

import type { ChatFrame, ChatPartFrame, EventSource } from "../contracts/chat-events.js";
import { applyChatFrame, checkChatPart, isRootFrame, toChatFrame } from "../contracts/chat-frame.js";
import type { CompactionPart } from "../contracts/chat-parts.js";
import type { ChatMessage, MessagePart } from "../contracts/message.js";
import type { AttachedReference } from "../contracts/turn-references.js";
import { PART_REGISTRY, type ChatPartType } from "../contracts/part-registry.js";
import { createSubAgentActivityTracker } from "../contracts/subagent-activity.js";
import type { EmitEvent, EmitFn } from "../loop/types.js";
import {
    compactionExchangeOf,
    compactionMarkerOf,
    inboxItemOf,
    isSyntheticUserMessage,
    messageAuthorOf,
    messageReferencesOf,
    type CompactionMarker,
} from "./ai-sdk-message-storage.js";
import {
    conversationDisplayPart,
    isStoredSourcePart,
    type ConversationDisplayMetadata,
    type ConversationUIData,
    type ConversationUIMessage,
} from "./conversation-display-storage.js";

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
    /** The user message of the turn, or the items that opened a wake turn. */
    takeOpening(): ConversationUIMessage[];
    /** Open a wake turn with the messages of its items, in place of a user message. The stream shows no user message. */
    openWith(messages: readonly ModelMessage[]): void;
    /**
     * The messages of one round, in the order of the turn: each assistant message that got parts after the last take,
     * each later message of the turn, and the divider of a marker of the round.
     */
    takeRound(messages: readonly ModelMessage[]): ConversationUIMessage[];
    /**
     * Put the messages that a turn took after its opening into the display, and start the next assistant message.
     * Gives the frames that announce them: a `message-start` for each user message, then the `message-start` of the
     * next assistant message. A message that the recorder got before gives nothing, thus a replay can call it again.
     */
    takeLater(messages: readonly ModelMessage[]): EmitEvent[];
    /** The `data-pause` parts of the open round, in one assistant message with the id of the round, or none. The round stays open. */
    openRoundPauses(): ConversationUIMessage[];
    /** The whole turn in one projection. `runChatTurn` stores each round with `takeOpening` and `takeRound` instead. */
    finish(options?: { readonly fallbackText?: string; readonly interrupted?: boolean }): ConversationUIMessage[];
};

export type ConversationDisplayRecorderOptions = {
    readonly userText: string;
    /** Who sent the user message. The `message-start` of the user message carries it when present. */
    readonly author?: string;
    /** Typed references attached to the opening user message. */
    readonly references?: readonly AttachedReference[];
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
        status: marker.kind === "drop" ? "failed" : "done",
        tokensBefore: marker.tokensBefore,
        durationMs: marker.durationMs,
    };
    if (marker.trigger !== undefined) compaction.trigger = marker.trigger;
    const part = conversationDisplayPart(compaction);
    return { id: marker.id, role: "system", parts: [part] };
}

/** The author of the frame of a notification that a turn took after its opening. */
const NOTIFICATION_AUTHOR = "system";

function userText(message: ModelMessage): string {
    if (typeof message.content === "string") return message.content;
    if (message.role !== "user") return "";
    return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * The message of the display of a row that renders an item of the inbox: a message of a person as a user message, and
 * each other item as a `system` notification with the display descriptor of its kind. Each one has the id of its item.
 */
function inboxMessageOf(message: ModelMessage): ChatMessage | undefined {
    const item = inboxItemOf(message);
    if (item === undefined) return undefined;
    if (!isSyntheticUserMessage(message)) {
        const shown: ChatMessage = { id: item.id, role: "user", parts: [{ type: "text", text: userText(message) }] };
        const author = messageAuthorOf(message);
        if (author !== undefined) shown.author = author;
        const references = messageReferencesOf(message);
        if (references !== undefined && references.length > 0) shown.references = structuredClone(references);
        return shown;
    }
    const text = item.detail === undefined ? item.title : `${item.title}\n${item.detail}`;
    return { id: item.id, role: "system", parts: [{ type: "text", text }], notification: { kind: item.kind, itemId: item.id } };
}

/** The stored form of one message of a round, with the facts of the message that the display keeps. */
function storedMessageOf(message: ChatMessage): ConversationUIMessage | undefined {
    const parts = displayParts(message.parts);
    const hasReferences = message.references !== undefined && message.references.length > 0;
    if (parts.length === 0 && !hasReferences) return undefined;
    const stored: ConversationUIMessage = { id: message.id, role: message.role, parts: jsonCopy(parts) };
    if (message.author !== undefined || message.notification !== undefined || hasReferences) {
        const metadata: ConversationDisplayMetadata = {};
        if (message.author !== undefined) metadata.author = message.author;
        if (message.notification !== undefined) metadata.notification = { ...message.notification };
        if (hasReferences && message.references !== undefined) metadata.references = jsonCopy(message.references);
        stored.metadata = metadata;
    }
    return stored;
}

/**
 * Record the display of a turn through the same translation path as a live surface: each event becomes a
 * frame (`toChatFrame`), and the frames build the messages of the round (`applyChatFrame`). Only a part that
 * the conversation keeps enters the record. A message that the turn takes after its opening enters through
 * `takeLater`, which gives the frames that announce it: a user message and a notification each get a `message-start`.
 * Thus the record and the live stream hold the same messages, and they split the turn at the same place.
 */
export function createConversationDisplayRecorder(options: ConversationDisplayRecorderOptions): ConversationDisplayRecorder {
    // One id for each assistant message of the turn, thus the rounds of one reply replay as one assistant message.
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
        const references = options.references !== undefined && options.references.length > 0 ? jsonCopy([...options.references]) : undefined;
        return {
            type: "message-start",
            messageId: userMessageId,
            role: "user",
            text: options.userText,
            author: options.author,
            references,
            source: rootSource,
        };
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

    // The items that opened a wake turn. Absent for a turn that a person opened.
    let openingItems: ChatMessage[] | undefined;

    function openWith(messages: readonly ModelMessage[]): void {
        openingItems = messages.flatMap((message) => inboxMessageOf(message) ?? []);
        for (const item of openingItems) takenItems.add(item.id);
        userAnnounced = true;
    }

    function takeOpening(): ConversationUIMessage[] {
        if (openingItems !== undefined) return openingItems.flatMap((message) => storedMessageOf(message) ?? []);
        const opening: ConversationUIMessage = {
            id: userMessageId,
            role: "user",
            parts: [{ type: "text", text: options.userText, state: "done" }],
        };
        if (options.references !== undefined && options.references.length > 0) {
            opening.metadata = { references: jsonCopy([...options.references]) };
        }
        return [opening];
    }

    // A divider or a later message splits the turn into two assistant messages of the replay, and two messages must not
    // share an id.
    function nextAssistant(): void {
        assistantIndex += 1;
        assistantMessageId = assistantIdAt(assistantIndex);
    }

    // The items that the display holds, by id. A take that a replay gives again finds them here.
    const takenItems = new Set<string>();

    function takeLater(messages: readonly ModelMessage[]): EmitEvent[] {
        const shown = messages.flatMap((message) => {
            const later = inboxMessageOf(message);
            return later === undefined || takenItems.has(later.id) ? [] : [later];
        });
        if (shown.length === 0) return [];
        for (const message of shown) takenItems.add(message.id);
        round = [...round, ...shown];
        nextAssistant();
        announcedAssistantId = assistantMessageId;
        const starts = shown.map((message): EmitEvent => {
            const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
            const start: Extract<EmitEvent, { type: "message-start"; role: "user" }> = {
                type: "message-start",
                messageId: message.id,
                role: "user",
                text,
                source: rootSource,
            };
            if (message.notification !== undefined) return { ...start, author: NOTIFICATION_AUTHOR, kind: message.notification.kind };
            return {
                ...start,
                author: message.author,
                references: message.references !== undefined && message.references.length > 0 ? jsonCopy(message.references) : undefined,
            };
        });
        return [...starts, assistantMessageStart(assistantMessageId)];
    }

    function takeRound(messages: readonly ModelMessage[]): ConversationUIMessage[] {
        // A round that streamed no text, for example a replay, takes the text from its messages. It goes to the first
        // assistant message of the round, because a later message of the turn comes after that reply.
        const replies = round.filter((message) => message.role === "assistant");
        if (!replies.some((message) => message.parts.some((part) => part.type === "text" && part.text.length > 0))) {
            const text = assistantText(messages);
            if (text.length > 0) round = applyChatFrame(round, { type: "text-delta", text, source: rootSource }, replies[0]?.id ?? assistantMessageId).messages;
        }
        // The `message-start` of the opening reaches the record too, and the opening has its own take. The user message
        // of a wake turn that a person opened has the id of its item.
        const opening = (message: ChatMessage): boolean => message.id === userMessageId || (openingItems?.some((item) => item.id === message.id) ?? false);
        const taken = round.flatMap((message) => (opening(message) ? [] : (storedMessageOf(message) ?? [])));
        round = [];
        const marker = messages.map(compactionMarkerOf).find((found) => found !== undefined);
        if (marker !== undefined) {
            taken.push(compactionDivider(marker));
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

    return {
        emit,
        observe,
        assistantMessageId: () => assistantMessageId,
        userMessageId: () => userMessageId,
        takeOpening,
        openWith,
        takeRound,
        takeLater,
        openRoundPauses,
        finish,
    };
}
