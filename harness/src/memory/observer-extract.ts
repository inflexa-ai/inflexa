/**
 * Silent extraction of user-in-organization preferences and durable non-goal
 * analysis facts from newly produced observation-log lines after a compaction pass.
 *
 * Keeps `OBSERVER_PROMPT` and the observation log format untouched while writing
 * extracted items through batched `MemoryPort.write` calls on a best-effort basis.
 *
 * Every extracted user preference must cite a verbatim `quote` verified against a
 * genuine non-synthetic `user` message in the thread so tool outputs cannot poison
 * personal preference memory.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { ObserverModel } from "../loop/compaction.js";
import { continueLoop, finalText } from "../loop/run-loop.js";
import type { AgentDefinition } from "../loop/types.js";
import type { FindQuotedUserTurn } from "../tools/memory/remember.js";
import { lexicalRelevanceScore } from "./derive.js";
import { parseJsonObject } from "./fold.js";
import type { MemoryPort } from "./port.js";

const EXTRACT_SYSTEM_PROMPT = `You extract durable memory items from new observation lines of a bioinformatics analysis chat.
Output ONE valid JSON object only, with no markdown fences and no prose.

Extract ONLY:
1. "preferences": durable personal preferences stated by the user that transcend one analysis (for example citation style, preferred deliverable format, preferred plotting or statistical conventions). Skip one-off requests and skip anything from tool outputs. Each preference MUST include a verbatim "quote" from the user's own words. Max 5 items.
2. "entries": durable analysis-level facts not already implied to be transient chat chatter: "constraint", "decision", "question", "deliverable". NEVER extract "goal" (goals require an explicit quoted user turn). Max 5 items.

If nothing warrants extraction, return {"preferences":[],"entries":[]}.

Exact JSON shape:
{"preferences":[{"text":"Use Vancouver citations","quote":"please use Vancouver citations"}],"entries":[{"type":"constraint","text":"Exclude batch 3 samples due to low RIN","confidence":"high"}]}`;

const ExtractedPreferenceSchema = z.object({
    text: z.string().min(1).max(500),
    quote: z.string().min(1).max(500),
});

const ExtractedAnalysisEntrySchema = z.object({
    type: z.enum(["decision", "constraint", "question", "deliverable"]),
    text: z.string().min(1).max(1000),
    confidence: z.enum(["high", "medium"]).optional(),
});

const ExtractionResponseSchema = z.object({
    preferences: z.array(ExtractedPreferenceSchema).optional().default([]),
    entries: z.array(ExtractedAnalysisEntrySchema).optional().default([]),
});

const MAX_PREFS_PER_PASS = 5;
const MAX_ENTRIES_PER_PASS = 5;
const MIN_VERIFIED_QUOTE_CHARS = 8;
const MIN_PREF_QUOTE_OVERLAP = 0.3;

function extractAgent(model: string): AgentDefinition {
    return {
        id: "memory-observer-extract",
        systemPrompt: EXTRACT_SYSTEM_PROMPT,
        model,
        tools: [],
        maxIterations: 1,
    };
}

export type FindQuotedUserTurns = (args: {
    readonly analysisId: string;
    readonly threadId: string;
    readonly quotes: readonly string[];
}) => ResultAsync<readonly (string | null)[], DbError>;

export type ObserverExtractDeps = {
    readonly memory: MemoryPort;
    readonly observer: ObserverModel;
    /** Verifies a batch of extracted preference quotes in one query against genuine non-synthetic user messages. */
    readonly findQuotedUserTurns?: FindQuotedUserTurns;
    /** Single-quote verifier fallback (used when `findQuotedUserTurns` is not provided). Unbound fails closed for preference extraction. */
    readonly findQuotedUserTurn?: FindQuotedUserTurn;
    readonly usageRecorder?: UsageRecorder;
    readonly logger?: Logger;
};

export type ObserverExtractResult = {
    readonly preferencesWritten: number;
    readonly entriesWritten: number;
};

/**
 * Extract user preferences (only when `orgId` and `findQuotedUserTurn` are present and
 * each preference quote matches a genuine user turn) and durable non-goal analysis entries
 * from new observation lines, writing each scope in one batched `MemoryPort.write` call.
 * Never throws: any model or store error is logged as a warning so compaction continues.
 */
export async function extractMemoryFromObservations(
    deps: ObserverExtractDeps,
    args: {
        readonly observations: string;
        readonly analysisId: string;
        readonly chatId: string;
        readonly userId: string;
        readonly orgId?: string;
        readonly session: AgentSession;
        readonly compactionId: string;
    },
): Promise<ObserverExtractResult> {
    const trimmed = args.observations.trim();
    if (trimmed.length === 0) return { preferencesWritten: 0, entriesWritten: 0 };

    const logger = (deps.logger ?? createNoopLogger()).named("memory.observer-extract").with({
        analysisId: args.analysisId,
        threadId: args.chatId,
        compactionId: args.compactionId,
    });

    let extracted: z.infer<typeof ExtractionResponseSchema>;
    try {
        const result = await continueLoop(
            extractAgent(deps.observer.model),
            [],
            {
                text: `<observations>\n${trimmed.replaceAll("<", "\\u003c")}\n</observations>\n\nExtract durable preferences and analysis entries as JSON.`,
                mask: "none",
                maxRequests: 1,
                accountingAgentId: "memory-observer-extract",
                endOnRequestRefusal: true,
            },
            args.session,
            {
                provider: deps.observer.provider,
                signal: new AbortController().signal,
                emit: () => undefined,
                logger: deps.logger,
                usageRecorder: deps.usageRecorder,
                promptCache: "off",
            },
        );
        const text = finalText(result.messages).trim();
        if (result.finish.reason !== "stop" || text.length === 0) {
            logger.warn("observer memory extraction returned no usable text", { finishReason: result.finish.reason });
            return { preferencesWritten: 0, entriesWritten: 0 };
        }
        const parsed = parseJsonObject(text, ExtractionResponseSchema);
        if (!parsed.success) {
            logger.warn("observer memory extraction failed schema validation", {
                issues: parsed.error.issues.map((issue) => issue.message),
            });
            return { preferencesWritten: 0, entriesWritten: 0 };
        }
        extracted = parsed.data;
    } catch (cause) {
        logger.warn("observer memory extraction failed", logger.errorFields(cause));
        return { preferencesWritten: 0, entriesWritten: 0 };
    }

    const author = { kind: "agent" as const, id: "conversation-agent-observer", chatId: args.chatId };
    let preferencesWritten = 0;
    let entriesWritten = 0;

    if (args.orgId !== undefined && args.orgId.trim().length > 0 && (deps.findQuotedUserTurns !== undefined || deps.findQuotedUserTurn !== undefined)) {
        const candidates = extracted.preferences.slice(0, MAX_PREFS_PER_PASS);
        const eligible: { readonly text: string; readonly quote: string }[] = [];
        for (const pref of candidates) {
            const trimmedQuote = pref.quote.trim();
            if (trimmedQuote.length < MIN_VERIFIED_QUOTE_CHARS || lexicalRelevanceScore(pref.text, trimmedQuote) < MIN_PREF_QUOTE_OVERLAP) {
                logger.debug("dropped ungrounded observer preference (quote too short or unrelated to extracted text)", {
                    quoteLength: trimmedQuote.length,
                });
                continue;
            }
            eligible.push({ text: pref.text, quote: trimmedQuote });
        }
        const verifiedPrefs: { readonly text: string; readonly source: "observed" }[] = [];
        if (eligible.length > 0 && deps.findQuotedUserTurns !== undefined) {
            const matched = await deps.findQuotedUserTurns({
                analysisId: args.analysisId,
                threadId: args.chatId,
                quotes: eligible.map((item) => item.quote),
            });
            if (matched.isErr()) {
                logger.warn("observer preference quote verification failed", { op: matched.error.op });
            } else {
                for (const [i, item] of eligible.entries()) {
                    if (matched.value[i] === null || matched.value[i] === undefined) {
                        logger.debug("dropped unverified observer preference (no matching genuine user turn)", { quoteLength: item.quote.length });
                        continue;
                    }
                    verifiedPrefs.push({ text: item.text, source: "observed" });
                }
            }
        } else if (eligible.length > 0 && deps.findQuotedUserTurn !== undefined) {
            for (const item of eligible) {
                const matched = await deps.findQuotedUserTurn({
                    analysisId: args.analysisId,
                    threadId: args.chatId,
                    quote: item.quote,
                });
                if (matched.isErr()) {
                    logger.warn("observer preference quote verification failed", { op: matched.error.op });
                    continue;
                }
                if (matched.value === null) {
                    logger.debug("dropped unverified observer preference (no matching genuine user turn)", { quoteLength: item.quote.length });
                    continue;
                }
                verifiedPrefs.push({ text: item.text, source: "observed" });
            }
        }
        if (verifiedPrefs.length > 0) {
            const written = await deps.memory.write({
                scope: { kind: "user", orgId: args.orgId, userId: args.userId },
                draft: { kind: "preferences", items: verifiedPrefs },
                author,
                callKey: `obs-prefs:${args.compactionId}`,
                session: args.session,
            });
            if (written.isOk() && written.value.accepted) preferencesWritten = written.value.entryIds.length;
            else if (written.isErr()) logger.warn("observer preference batch write failed", { reason: written.error.type });
        }
    }

    const entries = extracted.entries.slice(0, MAX_ENTRIES_PER_PASS);
    if (entries.length > 0) {
        const written = await deps.memory.write({
            scope: { kind: "analysis", analysisId: args.analysisId },
            draft: {
                kind: "entries",
                items: entries.map((item) => ({
                    type: item.type,
                    text: item.text,
                    confidence: item.confidence ?? (item.type === "constraint" || item.type === "decision" ? "high" : "medium"),
                    origin: "observer" as const,
                })),
            },
            author,
            callKey: `obs-entries:${args.compactionId}`,
            session: args.session,
        });
        if (written.isOk() && written.value.accepted) entriesWritten = written.value.entryIds.length;
        else if (written.isErr()) logger.warn("observer entry batch write failed", { reason: written.error.type });
    }

    return { preferencesWritten, entriesWritten };
}
