/**
 * Chat-turn message assembly: the view of the latest compaction marker, the user message, and then the
 * context records. Non-memory kinds (`project-map`, `pinned-findings`, `agent-roster`) append only when
 * absent from the view or when their hash changes. Memory records come from `MemoryPort.readTurn`:
 * a `memory-card` when the view holds no card (first turn or after compaction) and a `memory-delta`
 * only when unseen external entries or bounded recall exist. A `report` thread gets a `memory-card` with the
 * preferences of the person alone.
 *
 * Stored `memory-card` messages carrying organization-scoped user preferences are re-authorized
 * against the live `orgId` on every assembly and recovery replay: if `memoryOrgId` no longer matches
 * the live organization, the preference block is stripped from the replayed message so stale
 * preferences never cross organizations.
 *
 * The view of a `report` thread keeps the first turn, the seed: the one record of the brief and of the
 * frozen analysis memory snapshot.
 */

import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import type { LanguageModelMiddleware, ModelMessage } from "ai";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import type { TurnReference } from "../contracts/turn-references.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { LoopMessage } from "../loop/types.js";
import { contextRecordMessage, contextRecordOf, type ContextKind, type ContextRecordMeta } from "../memory/ai-sdk-message-storage.js";
import type { MemoryContextRecord, MemoryPort } from "../memory/port.js";
import { CARD_PREFERENCES_HEADING, CARD_PREFERENCES_READ, renderPreferencesCard, stripPreferencesFromCard } from "../memory/render.js";
import type { ThreadHistory } from "../memory/thread-history.js";
import type { ThreadType } from "../memory/thread-store.js";
import { answerUnansweredToolCalls } from "../memory/tool-call-integrity.js";
import { NO_PINNED_FINDINGS, type PinnedFindingsList } from "../workspace/pinned-findings.js";
import type { ViewSession } from "../workspace/project-view.js";
import { normalizeUnicode, redactSecrets } from "../input-sanitization.js";
import { referenceRecords } from "./open-view.js";

export type AssembleMessagesArgs = {
    /** The conversation thread — a UI-generated UUID, never the analysisId. */
    readonly threadId: string;
    /** The type of the thread. A `report` thread gets the preferences and no entry of the analysis memory, and its view keeps the seed. */
    readonly threadType: ThreadType;
    /** The analysis scope — keys analysis memory. */
    readonly analysisId: string;
    /** The person of the turn — keys user-in-organization preferences together with `orgId`. */
    readonly userId: string;
    /** Organization id of the session (from `session.identity.org`). */
    readonly orgId?: string;
    /** Optional session forwarded to `MemoryPort.readTurn` for embedding recall. */
    readonly session?: AgentSession;
    /** The raw, untrusted user input for this turn. */
    readonly userInput: string;
    /** Sanitized typed references attached to this turn's user message. */
    readonly references?: readonly TurnReference[];
    /** The project map of the session. Absent: the turn keeps the last map that it stored. */
    readonly projectMapContext?: string;
    /** The pinned findings of the project. Absent: the turn keeps the last list that it stored. */
    readonly pinnedFindingsContext?: PinnedFindingsList;
    /** The roster of the agent instances and the run agents of the thread. Absent: the roster is empty. */
    readonly rosterContext?: string;
    /** The conversation message store — supplies the view of the thread. */
    readonly history: ThreadHistory;
    /** The memory port — gives the `memory-card` / `memory-delta` records of a conversation, and the preferences of a report. */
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

const RecallUserHitSchema = z.looseObject({
    preference: z.looseObject({
        orgId: z.string(),
        userId: z.string(),
    }),
});

const RecallUserOutputSchema = z.looseObject({
    scope: z.literal("user"),
    hits: z.array(RecallUserHitSchema),
});

function reauthorizeCardText(text: string, cardOrgId: string | undefined, normalizedOrg: string | undefined): string | undefined {
    if (cardOrgId === normalizedOrg) return undefined;
    if (text.includes(CARD_PREFERENCES_HEADING)) {
        return stripPreferencesFromCard(text);
    }
    // Custom MemoryPort adapters may format preferences under another heading; redact the stale
    // org-scoped card rather than relying on prose matching. A fresh card for `normalizedOrg` follows.
    if (cardOrgId !== undefined) {
        return "[Analysis memory refreshed for current organization]";
    }
    return undefined;
}

function filterRecallUserHits(
    value: unknown,
    normalizedOrg: string | undefined,
    liveUserId: string | undefined,
): { readonly changed: boolean; readonly value: { readonly scope: "user"; readonly hits: readonly z.infer<typeof RecallUserHitSchema>[] } } | undefined {
    const parsed = RecallUserOutputSchema.safeParse(value);
    if (!parsed.success) return undefined;
    const filtered =
        normalizedOrg === undefined
            ? []
            : parsed.data.hits.filter((hit) => hit.preference.orgId === normalizedOrg && (liveUserId === undefined || hit.preference.userId === liveUserId));
    if (filtered.length === parsed.data.hits.length) return { changed: false, value: parsed.data };
    return { changed: true, value: { ...parsed.data, hits: filtered } };
}

function reauthorizeRecallOutput<T extends { readonly type: string; readonly value?: unknown }>(
    output: T,
    normalizedOrg: string | undefined,
    liveUserId: string | undefined,
): T {
    if (output.type === "json") {
        const filtered = filterRecallUserHits(output.value, normalizedOrg, liveUserId);
        if (filtered === undefined || !filtered.changed) return output;
        return { ...output, value: filtered.value };
    }
    if (output.type === "text" && typeof output.value === "string") {
        try {
            const parsed = safeParseJsonAs(output.value, RecallUserOutputSchema);
            if (!parsed.success) return output;
            const filtered = filterRecallUserHits(parsed.data, normalizedOrg, liveUserId);
            if (filtered === undefined || !filtered.changed) return output;
            return { ...output, value: JSON.stringify(filtered.value) };
        } catch {
            return output;
        }
    }
    return output;
}

/**
 * Re-authorize stored `memory-card` messages and `recall_memory` user-scope tool results
 * against the live `(orgId, userId)`. Any card or recalled user preference belonging to
 * another organization or user is stripped/redacted before entering a model prompt.
 */
export function reauthorizeMemoryCards<M extends ModelMessage>(messages: readonly M[], liveOrgId: string | undefined, liveUserId?: string): M[] {
    const normalizedOrg = liveOrgId !== undefined && liveOrgId.trim().length > 0 ? liveOrgId.trim() : undefined;
    return messages.map((message) => {
        const record = contextRecordOf(message);
        if (record?.kind === "memory-card" && typeof message.content === "string") {
            const next = reauthorizeCardText(message.content, record.memoryOrgId, normalizedOrg);
            return next === undefined ? message : { ...message, content: next };
        }
        if (message.role === "tool" && Array.isArray(message.content)) {
            const nextParts = message.content.map((part) => {
                if (part.type !== "tool-result" || part.toolName !== "recall_memory") return part;
                const nextOutput = reauthorizeRecallOutput(part.output, normalizedOrg, liveUserId);
                return nextOutput === part.output ? part : { ...part, output: nextOutput };
            });
            return nextParts.some((part, i) => part !== message.content[i]) ? { ...message, content: nextParts } : message;
        }
        return message;
    });
}

/**
 * Re-authorize a provider-level `LanguageModelV4Prompt` against the live `(orgId, userId)`
 * immediately before every provider dispatch (including after pause/resume credential replacement).
 */
export function reauthorizePromptMessages(prompt: LanguageModelV4Prompt, liveOrgId: string | undefined, liveUserId?: string): LanguageModelV4Prompt {
    const normalizedOrg = liveOrgId !== undefined && liveOrgId.trim().length > 0 ? liveOrgId.trim() : undefined;
    return prompt.map((message) => {
        if (message.role === "user") {
            const record = contextRecordOf(message);
            if (record?.kind !== "memory-card") return message;
            const nextContent = message.content.map((part) => {
                if (part.type !== "text") return part;
                const next = reauthorizeCardText(part.text, record.memoryOrgId, normalizedOrg);
                return next === undefined ? part : { ...part, text: next };
            });
            return nextContent.some((part, i) => part !== message.content[i]) ? { ...message, content: nextContent } : message;
        }
        if (message.role === "tool") {
            const nextContent = message.content.map((part) => {
                if (part.type !== "tool-result" || part.toolName !== "recall_memory") return part;
                const nextOutput = reauthorizeRecallOutput(part.output, normalizedOrg, liveUserId);
                return nextOutput === part.output ? part : { ...part, output: nextOutput };
            });
            return nextContent.some((part, i) => part !== message.content[i]) ? { ...message, content: nextContent } : message;
        }
        return message;
    });
}

/**
 * Middleware that re-authorizes memory cards and `recall_memory` user-scope tool results
 * against `session.identity` on every provider dispatch, closing scope gaps across pause/resume.
 */
export function memoryOrgGuard(args: { readonly session: ViewSession; readonly userId?: string }): LanguageModelMiddleware {
    return {
        specificationVersion: "v4",
        transformParams: ({ params }) => {
            const liveOrgId = args.session.identity.org.trim() || undefined;
            return Promise.resolve({
                ...params,
                prompt: reauthorizePromptMessages(params.prompt, liveOrgId, args.userId ?? args.session.identity.user),
            });
        },
    };
}

/**
 * Assemble the message array for one chat turn. Async — it reads the view of
 * the thread, re-authorizes any replayed preference cards and user recall tool results
 * against the live org, sanitizes the user input once, and queries `MemoryPort.readTurn`
 * with the sanitized text.
 */
export async function assembleMessages(args: AssembleMessagesArgs): Promise<AssembledMessages> {
    const rawHistory = await loadHistoryView(args);
    const history = reauthorizeMemoryCards(rawHistory, args.orgId, args.userId);
    const userMessage = sanitizedUserMessage(args.userInput);
    const sanitizedText = typeof userMessage.content === "string" ? userMessage.content : "";
    const contextRecords = await contextRecordsFor({ ...args, userInput: sanitizedText }, history);
    return { history, userMessage, contextRecords };
}

/** The user input as the message of the turn. Sanitization applies one time, here, to the new user input only. */
export function sanitizedUserMessage(userInput: string): ModelMessage {
    return { role: "user", content: redactSecrets(normalizeUnicode(redactSecrets(userInput))) };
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

/** The context records of one turn, in the order project map, pinned findings, agent roster, memory records. */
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
        | "references"
        | "projectMapContext"
        | "pinnedFindingsContext"
        | "rosterContext"
        | "memory"
    >,
    history: readonly ModelMessage[],
): Promise<ModelMessage[]> {
    const latestHash = new Map<ContextKind, string>();
    for (const message of history) {
        const record = contextRecordOf(message);
        if (record !== undefined) latestHash.set(record.kind, record.hash);
    }
    const texts: [ContextKind, string, ContextRecordMeta?][] = [];
    if (args.projectMapContext !== undefined) texts.push(["project-map", args.projectMapContext]);
    const pinned = args.pinnedFindingsContext;
    // A view that never held a pin gains nothing from a record that there is none.
    if (pinned !== undefined && (pinned.text !== NO_PINNED_FINDINGS || latestHash.has("pinned-findings"))) {
        texts.push(["pinned-findings", pinned.text, { viewPaths: pinned.analysisIds.map((id) => `/${id}`) }]);
    }
    if (args.rosterContext !== undefined) texts.push(["agent-roster", args.rosterContext]);

    const records: ModelMessage[] = [];
    // Per-message references are never deduplicated against earlier turns: repeating a reference on a later turn
    // still attaches it directly after that turn's user message.
    records.push(...referenceRecords(args.references ?? []));
    for (const [kind, text, meta] of texts) {
        const record = contextRecordMessage(kind, text, meta);
        if (contextRecordOf(record)?.hash !== latestHash.get(kind)) records.push(record);
    }

    const { hasCard, cursor, seenEntryIds } = memoryViewStateOf(history, args.orgId);
    const orgId = args.orgId?.trim() || undefined;
    if (args.threadType === "report") {
        // The seed holds the frozen copy of the analysis memory, because a live read sees state past its anchor. A
        // preference is no evidence, thus it is live. It stays out of the seed, which the transcript shows.
        if (hasCard || orgId === undefined) return records;
        const scope = { kind: "user", orgId, userId: args.userId } as const;
        const recalled = unwrapOrThrow(await args.memory.recall({ scope, query: "", limit: CARD_PREFERENCES_READ }));
        // An embedder can bind its own memory, thus the owner of each preference is checked here too.
        const own = recalled.kind === "user" ? recalled.hits.map((hit) => hit.preference).filter((p) => p.orgId === orgId && p.userId === args.userId) : [];
        const card = renderPreferencesCard(own, orgId);
        return card === null ? records : [...records, memoryRecordMessage(card, orgId)];
    }
    const turnRead = unwrapOrThrow(
        await args.memory.readTurn({
            orgId: args.orgId,
            userId: args.userId,
            analysisId: args.analysisId,
            chatId: args.threadId,
            cursor,
            seenEntryIds,
            fresh: !hasCard,
            userMessage: args.userInput,
            session: args.session,
        }),
    );
    return [...records, ...turnRead.records.map((record) => memoryRecordMessage(record, orgId))];
}

/** A card with no organization of its own takes the one of the turn, thus a replay under another one drops its preferences. */
function memoryRecordMessage({ kind, text, cursor, seenEntryIds, orgId }: MemoryContextRecord, turnOrgId: string | undefined): ModelMessage {
    return contextRecordMessage(kind, text, {
        memoryCursor: cursor,
        seenEntryIds,
        memoryOrgId: kind === "memory-card" ? (orgId ?? turnOrgId) : orgId,
    });
}
