/**
 * The view of a conversation, which the loop sends and `loadRecent` gives: the head, then the latest
 * observation or summary marker, then the body. An exchange message never joins it, and a drop marker keeps the last
 * turns of the body without their reasoning. The loop and the reader call this one function, thus the
 * next turn reads back the prefix that the last request sent.
 */

import type { ModelMessage } from "ai";
import { presentAt, presentLast } from "../lib/present.js";

import {
    compactionExchangeOf,
    compactionMarkerOf,
    inboxItemOf,
    isSyntheticUserMessage,
    markerLogOf,
    messageAuthorOf,
    requestInputTokensOf,
    turnStartOf,
} from "./ai-sdk-message-storage.js";

/**
 * A genuine user message: a `user` message that a human actually sent. Two kinds
 * of message carry the `user` role and are not one, and both are excluded here:
 *
 * - a tool result, which in AI SDK terms is a `tool`-role message, so a mid-turn
 *   tool continuation never matches in the first place;
 * - a message the LOOP or the HOST synthesized (`syntheticUserMessage`) — the
 *   truncated-reply nudge the loop inserts mid-turn, and the record an embedder
 *   appends between turns for work that happened outside the conversation, such as
 *   an analysis run's outcome. Both carry the `user` role for the wire format and
 *   neither is user input. Reading one as a boundary would split one turn into
 *   two: a drop would keep half a turn, and `retractLastTurn` would cut
 *   its tail in the middle of a turn rather than at its head.
 *
 *   A host-appended record therefore belongs to the turn preceding it, so a tail
 *   retraction that removes that turn removes the record with it. That is the
 *   accepted consequence of the exclusion, not a defect — the alternative, letting
 *   it open a turn, is the exact failure the marker exists to prevent.
 *
 * A thread from before the turn-start marker has only this boundary. {@link turnStarts} reads it there.
 */
export function isGenuineUserStart(message: ModelMessage): boolean {
    return message.role === "user" && !isSyntheticUserMessage(message);
}

/**
 * Which messages (oldest-first) start a turn. A row with the turn-start marker starts a turn: the opening of a user
 * turn, or the first item of a wake turn. A genuine user row with no marker starts a turn only when no marked row comes
 * before it, which is a thread stored before the marker existed. After the first marked row, a genuine user row with no
 * marker is a message that a turn took after its opening.
 *
 * `TURN_START_SQL` in `thread-history.ts` is the twin of this rule over the stored rows.
 */
export function turnStarts(messages: readonly ModelMessage[]): boolean[] {
    let marked = false;
    return messages.map((message) => {
        if (turnStartOf(message) !== undefined) {
            marked = true;
            return true;
        }
        return !marked && isGenuineUserStart(message) && !isLaterMessage(message);
    });
}

/**
 * A user message that a turn took after its opening. It carries the key of its inbox item or its own author, thus it is
 * never the start of a turn, also in a view that a summary cut before the opening of its turn.
 */
function isLaterMessage(message: ModelMessage): boolean {
    return inboxItemOf(message) !== undefined || messageAuthorOf(message) !== undefined;
}

/**
 * Group rows (oldest-first) into turns at the turn starts. Generic over the row shape so the view rule and the
 * display read (`loadAll`) share it.
 */
export function groupTurnsOf<T>(rows: readonly T[], messageOf: (row: T) => ModelMessage): T[][] {
    const starts = turnStarts(rows.map(messageOf));
    return groupTurns(rows, (_row, index) => starts[index] === true);
}

/** Group rows (oldest-first) into turns at the rows that `isStart` names. */
export function groupTurns<T>(rows: readonly T[], isStart: (row: T, index: number) => boolean): T[][] {
    const turns: T[][] = [];
    for (const [index, row] of rows.entries()) {
        if (turns.length === 0 || isStart(row, index)) {
            turns.push([row]);
        } else {
            presentLast(turns, "the open turn").push(row);
        }
    }
    return turns;
}

export type ConversationViewOptions = {
    /** Keep the first turn in front of the view: the seed of a report thread. */
    readonly keepFirstTurn?: boolean;
};

export type ConversationView = {
    readonly messages: ModelMessage[];
    /** `sources[i]` is the index of the input message that gives `messages[i]`. */
    readonly sources: number[];
};

type ViewEntry = {
    readonly message: ModelMessage;
    readonly source: number;
};

type ViewParts = {
    readonly head: readonly ViewEntry[];
    readonly front: ViewEntry | undefined;
    readonly body: readonly ViewEntry[];
};

function isCompactionMessage(message: ModelMessage): boolean {
    return compactionMarkerOf(message) !== undefined || compactionExchangeOf(message) !== undefined;
}

function withoutReasoningEntries(entries: readonly ViewEntry[]): ViewEntry[] {
    return entries.flatMap((entry) => {
        const message = withoutReasoning(entry.message);
        return message === undefined ? [] : [{ message, source: entry.source }];
    });
}

function viewParts(messages: readonly ModelMessage[], options: ConversationViewOptions): ViewParts {
    const starts = turnStarts(messages);
    const startsTurn = (entry: ViewEntry): boolean => starts[entry.source] === true;
    // The head ends at a marker or an exchange message too, thus the stored rows and a view that
    // starts with the seed and a summary give the same head.
    let headEnd = 0;
    if (options.keepFirstTurn === true) {
        while (headEnd < messages.length) {
            const message = presentAt(messages, headEnd, "the head message");
            if (isCompactionMessage(message) || (headEnd > 0 && starts[headEnd] === true)) break;
            headEnd++;
        }
    }
    const head = messages.slice(0, headEnd).map((message, source) => ({ message, source }));
    let front: ViewEntry | undefined;
    let body: ViewEntry[] = [];
    for (let source = headEnd; source < messages.length; source++) {
        const message = presentAt(messages, source, "the message at the source index");
        if (compactionExchangeOf(message) !== undefined) continue;
        const marker = compactionMarkerOf(message);
        if (marker?.kind === "observation" || marker?.kind === "summary") {
            front = { message, source };
            body = [];
        } else if (marker?.kind === "drop") {
            // The drop changes the prefix that the signature of each kept reasoning part binds.
            const turns = groupTurns(body, startsTurn);
            body = withoutReasoningEntries(turns.slice(Math.max(turns.length - marker.keptTurns, 0)).flat());
        } else {
            body.push({ message, source });
        }
    }
    return { head, front, body };
}

export function conversationView(messages: readonly ModelMessage[], options: ConversationViewOptions): ConversationView {
    const { head, front, body } = viewParts(messages, options);
    const entries = [...head, ...(front === undefined ? [] : [front]), ...body];
    return { messages: entries.map((entry) => entry.message), sources: entries.map((entry) => entry.source) };
}

/**
 * What a pass reads from a view: the log of its front, and the body, which no pass read. The head of a report thread
 * stays in front of each view, thus no pass reads it.
 */
export function unobservedOf(
    messages: readonly ModelMessage[],
    options: ConversationViewOptions,
): { readonly log: string | undefined; readonly body: ModelMessage[] } {
    const { front, body } = viewParts(messages, options);
    return { log: front === undefined ? undefined : markerLogOf(front.message), body: body.map((entry) => entry.message) };
}

/** The message with no reasoning part, or `undefined` for an assistant message with no part left. */
export function withoutReasoning(message: ModelMessage): ModelMessage | undefined {
    if (message.role !== "assistant" || typeof message.content === "string") return message;
    const content = message.content.filter((part) => part.type !== "reasoning" && part.type !== "reasoning-file");
    if (content.length === message.content.length) return message;
    return content.length === 0 ? undefined : { ...message, content };
}

/**
 * The input tokens that the provider reported for the last request of the conversation. A marker changes the
 * conversation, thus a request before the latest marker gives `undefined`.
 */
export function lastRequestInputTokens(messages: readonly ModelMessage[]): number | undefined {
    for (let at = messages.length - 1; at >= 0; at--) {
        const message = presentAt(messages, at, "the message at the index");
        if (compactionMarkerOf(message) !== undefined) return undefined;
        const tokens = requestInputTokensOf(message);
        if (tokens !== undefined) return tokens;
    }
    return undefined;
}
