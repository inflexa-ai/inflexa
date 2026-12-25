/**
 * Chat message types — the wire shape, the in-memory shape,
 * and the public API for everything the chat path exchanges.
 *
 * No AI SDK types appear here or anywhere else in the package. The
 * discriminant is `type`, so `switch (part.type) { case "data-child-session-started": ... }`
 * narrows the union member without any `as` cast.
 */

import type { ToolCallDetail, ToolCallOutcome, ToolCallValue } from "./chat-events.js";
import type { ChatPart } from "./chat-parts.js";
import type { AttachedReference } from "./turn-references.js";
import type { TokenUsageRollup } from "./usage.js";

/** A plain assistant/user text run. */
export type TextPart = {
    type: "text";
    text: string;
};

/**
 * A tool call observed during the turn (or replayed from history).
 *
 * Live frames collapse a `tool-started`+`tool-finished` pair into a single part
 * keyed by `toolCallId`.
 *
 * `outcome` carries the call's whole terminal state in one field, and its absence
 * means exactly one thing: the call is still in flight. A REPLAYED call therefore
 * always has one — a turn cut off mid-call replays as `incomplete`, not as an
 * absent outcome a reader would have to interpret. That is what lets a consumer
 * switch on this single field and be told by the compiler when it misses a case,
 * rather than each host inventing what "no outcome" means and disagreeing.
 */
export type ToolCallPart = {
    type: "tool-call";
    toolCallId: string;
    toolName: string;
    /**
     * How the call ended. Absent ONLY while the call is in flight on a live
     * surface; every replayed call carries one. See {@link ToolCallOutcome}.
     */
    outcome?: ToolCallOutcome;
    /** See {@link ToolCallDetail}. Absent when no detail was produced. */
    detail?: ToolCallDetail;
    /** The time in milliseconds around the dispatch of the call, from `tool-finished`. Absent when no measurement was taken. */
    durationMs?: number;
    /** See {@link ToolCallValue}. Absent when the tool declares no input view, and in a row stored without one. */
    input?: ToolCallValue;
    /** The shown result of a call with the outcome `ok`. Absent when the tool declares no result view, for each other outcome, and in a row stored without one. */
    result?: ToolCallValue;
    /** The shown error of a call with the outcome `error`. Absent when the tool declares no error view, for each other outcome, and in a row stored without one. */
    error?: ToolCallValue;
    /** The id of the background call of a call with the outcome `backgrounded`. */
    backgroundCallId?: string;
    /**
     * The state of the background call of a call with the outcome `backgrounded`, as the display read finds its row.
     * The stored card keeps the outcome of the promote, thus the state comes from the row.
     */
    backgroundState?: "running" | "done" | "failed" | "canceled" | "interrupted";
};

/** The discriminated union of every part the chat path can carry. */
export type MessagePart = TextPart | ToolCallPart | ChatPart;

/** A single chat message — user, assistant, or system. */
export type ChatMessage = {
    id: string;
    role: "user" | "assistant" | "system";
    parts: MessagePart[];
    /**
     * Set when this message's production was cut off by a client abort, so the UI
     * can badge it. Absent means not interrupted — the field is optional so every
     * existing consumer is unaffected.
     */
    interrupted?: boolean;
    /**
     * What providers reported for the TURN this message completed — the same
     * figure `FinishEvent.turnUsage` carries to a live surface, so a reloaded
     * transcript renders what the live turn rendered. Carried only on the
     * assistant message that ended a turn.
     *
     * Absent means no figure was reported: a turn whose calls reported nothing, a
     * message stored before rollups were persisted, or any message that did not
     * end a turn. Never an all-zero rollup — "spent nothing" and "was told
     * nothing" stay distinguishable.
     */
    usage?: TokenUsageRollup;
    /**
     * How long the TURN this message completed took, in milliseconds, as the live
     * header measured it. It rides beside {@link usage} and it carries the same
     * rule: only the assistant message that ended a turn holds one.
     *
     * Absent means that nobody measured the turn — a message stored before the
     * duration was persisted, or any message that did not end a turn. A measured
     * zero is a figure, thus it stays a value and it never reads as an absence.
     */
    durationMs?: number;
    /**
     * Who sent this message — the identity the host named at the append site.
     * Carried on a `user` message only: `role` already names the sender of a
     * reply, and the harness holds no per-turn model name at the store boundary.
     * Absent means that nothing recorded a sender.
     */
    author?: string;
    /**
     * Typed references attached to a `user` message apart from its prose text.
     * Absent when the message carries no attached references.
     */
    references?: AttachedReference[];
    /**
     * The item of the inbox that this `system` message shows, for example the end of a background call. Absent on
     * each other message.
     */
    notification?: { readonly kind: string; readonly itemId: string };
    /**
     * When the store wrote this message: the START time of the append
     * transaction, thus every message of one append carries the same value and
     * no order holds between two appends. An ISO 8601 string rather than a
     * `Date`, because the wire shape is JSON. Absent means that no stored row
     * backs the message — a live surface builds one before anything is written.
     */
    createdAt?: string;
};
