/**
 * Chat-turn message assembly: the view of the latest compaction marker, the user message, and then the
 * context records. Non-memory kinds (`analysis-context`, `project-map`, `agent-roster`) append only when
 * absent from the view or when their hash changes. Memory records come from `MemoryPort.readTurn`:
 * a `memory-card` when the view holds no card (first turn or after compaction) and a `memory-delta`
 * only when unseen external entries or bounded recall exist.
 *
 * Stored `memory-card` messages carrying organization-scoped user preferences are re-authorized
 * against the live `orgId` on every assembly and recovery replay: if `memoryOrgId` no longer matches
 * the live organization, the preference block is stripped from the replayed message so stale
 * preferences never cross organizations.
 *
 * The view of a `report` thread keeps the first turn, the seed: the one record of the brief and of the
 * frozen analysis memory snapshot.
 */

import type { ModelMessage } from "ai";

import type { AgentSession } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { LoopMessage } from "../loop/types.js";
import { contextRecordMessage, contextRecordOf, type ContextKind } from "../memory/ai-sdk-message-storage.js";
import type { MemoryPort } from "../memory/port.js";
import { CARD_PREFERENCES_HEADING, stripPreferencesFromCard } from "../memory/render.js";
import type { ThreadHistory } from "../memory/thread-history.js";
import type { ThreadType } from "../memory/thread-store.js";
import { answerUnansweredToolCalls } from "../memory/tool-call-integrity.js";
import { normalizeUnicode, redactSecrets } from "../input-sanitization.js";

export type AssembleMessagesArgs = {
    /** The conversation thread — a UI-generated UUID, never the analysisId. */
    readonly threadId: string;
    /** The type of the thread. A `report` thread gets no memory context record, and its view keeps the seed. */
    readonly threadType: ThreadType;
    /** The analysis scope — keys analysis memory and (separately) the context. */
    readonly analysisId: string;
    /** The person of the turn — keys user-in-organization preferences together with `orgId`. */
    readonly userId: string;
    /** Resolved organization id of the session, or `undefined` when unavailable (fail-closed for user memory). */
    readonly orgId?: string;
    /** Optional session forwarded to `MemoryPort.readTurn` for embedding recall. */
    readonly session?: AgentSession;
    /** The raw, untrusted user input for this turn. */
    readonly userInput: string;
    /** `cortex_analysis_state.context`, already read by the route. `null` when absent. */
    readonly analysisContext: string | null;
    /** The project map of the session. Absent: the turn keeps the last map that it stored. */
    readonly projectMapContext?: string;
    /** The roster of the agent instances and the run agents of the thread. Absent: the roster is empty. */
    readonly rosterContext?: string;
    /** The conversation message store — supplies the view of the thread. */
    readonly history: ThreadHistory;
    /** The memory port — produces `memory-card` / `memory-delta` records for conversation turns. */
    readonly memory: MemoryPort;
    /** Diagnostic seam for the history repair record; omitted falls back to no-op. */
    readonly logger?: Logger;
    /** Read the thread up to this `seq` only (see `LoadRecentOptions.throughSeq`). */
    readonly throughSeq?: number;
};

export type AssembledMessages = {
    /** The view of the thread before the turn. */
    readonly history: LoopMessage[];
    /** The sanitized user input as its own message — the genuine turn start. */
    readonly userMessage: ModelMessage;
    /** The context records after the user message. The turn stores them with the user message. */
    readonly contextRecords: readonly ModelMessage[];
};

/**
 * Re-authorize stored `memory-card` messages against the live `orgId`.
 * Any card that rendered user preferences under a different (or missing) organization
 * has its `Your preferences:` block stripped before entering a model prompt.
 */
export function reauthorizeMemoryCards<M extends ModelMessage>(messages: readonly M[], liveOrgId: string | undefined): M[] {
    const normalizedOrg = liveOrgId !== undefined && liveOrgId.trim().length > 0 ? liveOrgId.trim() : undefined;
    return messages.map((message) => {
        const record = contextRecordOf(message);
        if (record?.kind !== "memory-card" || typeof message.content !== "string") return message;
        if (record.memoryOrgId === normalizedOrg) return message;
        if (message.content.includes(CARD_PREFERENCES_HEADING)) {
            return {
                ...message,
                content: stripPreferencesFromCard(message.content),
            };
        }
        // Custom MemoryPort adapters may format preferences under another heading; redact the stale
        // org-scoped card rather than relying on prose matching. A fresh card for `normalizedOrg` follows.
        if (record.memoryOrgId !== undefined) {
            return {
                ...message,
                content: "[Analysis memory refreshed for current organization]",
            };
        }
        return message;
    });
}

/**
 * Assemble the message array for one chat turn. Async — it reads the view of
 * the thread, re-authorizes any replayed preference cards against the live org,
 * sanitizes the user input once, and queries `MemoryPort.readTurn` with the
 * sanitized text.
 */
export async function assembleMessages(args: AssembleMessagesArgs): Promise<AssembledMessages> {
    const rawHistory = await loadHistoryView(args);
    const history = reauthorizeMemoryCards(rawHistory, args.orgId);
    const userMessage = sanitizedUserMessage(args.userInput);
    const sanitizedText = typeof userMessage.content === "string" ? userMessage.content : "";
    const contextRecords = await contextRecordsFor({ ...args, userInput: sanitizedText }, history);
    return { history, userMessage, contextRecords };
}

/** The user input as the message of the turn. Sanitization applies one time, here, to the new user input only. */
export function sanitizedUserMessage(userInput: string): ModelMessage {
    return { role: "user", content: normalizeUnicode(redactSecrets(userInput)) };
}

/** The view of the thread before the turn, with a not-run result for each stored call that has no result. */
export async function loadHistoryView(
    args: Pick<AssembleMessagesArgs, "threadId" | "threadType" | "history" | "logger" | "throughSeq">,
): Promise<LoopMessage[]> {
    const history = unwrapOrThrow(await args.history.loadRecent(args.threadId, { keepFirstTurn: args.threadType === "report", throughSeq: args.throughSeq }));

    const repaired = answerUnansweredToolCalls(history);
    if (repaired.length > 0) {
        (args.logger ?? createNoopLogger()).named("assembly").warn("unanswered tool calls answered in thread history", {
            threadId: args.threadId,
            toolCallIds: repaired.map((d) => d.toolCallId),
            tools: repaired.map((d) => d.toolName),
        });
    }
    return history;
}

/** Extract whether the current view already holds a `memory-card` valid for `liveOrgId`, its highest cursor, and all seen entry ids. */
export function memoryViewStateOf(
    history: readonly ModelMessage[],
    liveOrgId?: string,
): {
    readonly hasCard: boolean;
    readonly cursor: number;
    readonly seenEntryIds: string[];
} {
    const normalizedOrg = liveOrgId !== undefined && liveOrgId.trim().length > 0 ? liveOrgId.trim() : undefined;
    let hasCard = false;
    let cursor = 0;
    const seen = new Set<string>();
    for (const message of history) {
        const record = contextRecordOf(message);
        if (record === undefined) continue;
        if (record.kind === "memory-card") {
            const orgChanged = record.memoryOrgId !== normalizedOrg;
            hasCard = !orgChanged;
        }
        if (record.kind === "memory-card" || record.kind === "memory-delta") {
            if (record.memoryCursor !== undefined && record.memoryCursor > cursor) cursor = record.memoryCursor;
            if (record.seenEntryIds !== undefined) {
                for (const id of record.seenEntryIds) seen.add(id);
            }
        }
    }
    return { hasCard, cursor, seenEntryIds: [...seen] };
}

/** The context records of one turn, in the order analysis context, project map, agent roster, memory records. */
export async function contextRecordsFor(
    args: Pick<
        AssembleMessagesArgs,
        | "threadId"
        | "threadType"
        | "analysisId"
        | "userId"
        | "orgId"
        | "session"
        | "userInput"
        | "analysisContext"
        | "projectMapContext"
        | "rosterContext"
        | "memory"
    >,
    history: readonly ModelMessage[],
): Promise<ModelMessage[]> {
    const texts: [ContextKind, string][] = [];
    if (args.analysisContext && args.analysisContext.trim().length > 0) {
        texts.push(["analysis-context", `[Analysis Context]\n${args.analysisContext}`]);
    }
    if (args.projectMapContext !== undefined) texts.push(["project-map", args.projectMapContext]);
    if (args.rosterContext !== undefined) texts.push(["agent-roster", args.rosterContext]);

    const latestHash = new Map<ContextKind, string>();
    for (const message of history) {
        const record = contextRecordOf(message);
        if (record !== undefined) latestHash.set(record.kind, record.hash);
    }
    const records: ModelMessage[] = [];
    for (const [kind, text] of texts) {
        const record = contextRecordMessage(kind, text);
        if (contextRecordOf(record)?.hash !== latestHash.get(kind)) records.push(record);
    }

    // A `report` thread reads the frozen copy in its seed, because a live read sees state past its anchor.
    if (args.threadType !== "report") {
        const state = memoryViewStateOf(history, args.orgId);
        const turnRead = unwrapOrThrow(
            await args.memory.readTurn({
                orgId: args.orgId,
                userId: args.userId,
                analysisId: args.analysisId,
                chatId: args.threadId,
                cursor: state.cursor,
                seenEntryIds: state.seenEntryIds,
                fresh: !state.hasCard,
                userMessage: args.userInput,
                session: args.session,
            }),
        );
        const normalizedOrg = args.orgId !== undefined && args.orgId.trim().length > 0 ? args.orgId.trim() : undefined;
        for (const memRecord of turnRead.records) {
            records.push(
                contextRecordMessage(memRecord.kind, memRecord.text, {
                    memoryCursor: memRecord.cursor,
                    seenEntryIds: memRecord.seenEntryIds,
                    memoryOrgId: memRecord.kind === "memory-card" ? (memRecord.orgId ?? normalizedOrg) : memRecord.orgId,
                }),
            );
        }
    }
    return records;
}
