/**
 * Default Postgres realization of `MemoryPort`.
 *
 * Composes `postgres-store.ts` (SQL/pgvector persistence), `derive.ts` (pure state
 * derivation and view builders), `render.ts` (bounded card and delta renderers),
 * and `fold.ts` (internal run-synthesis folding).
 */

import { randomUUID } from "node:crypto";
import { err, errAsync, ok, okAsync, ResultAsync, type Result } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { redactSecrets, redactSplitSecrets } from "../input-sanitization.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { clampLimit, decodeCursor, encodeCursor, isBigintText, type InvalidCursor } from "../lib/cursor.js";
import type { Connectable } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { ObserverModel } from "../loop/compaction.js";
import type { EmbeddingProvider } from "../providers/types.js";
import type { Querier } from "../state/db.js";
import { buildCatchingUpView, buildEvidenceView, deriveEntries, isDuplicateEntry, lexicalRelevanceScore, shownFindingsOf } from "./derive.js";
import { foldRunSynthesis } from "./fold.js";
import { recordMemoryEntryWritten, recordMemoryRecall, recordMemoryTurnInjectedChars } from "./metrics.js";
import {
    appendAnalysisEntries,
    appendUserPreferences,
    loadAnalysisEntries,
    loadFindingNeighborhoods,
    loadNewestPreferences,
    readMemoryWriteReplay,
    scoreMemoryEmbeddings,
    upsertMemoryEmbeddings,
    type NewAnalysisEntryRow,
} from "./postgres-store.js";
import type {
    AboutMeView,
    AnalysisEntryDraft,
    AnalysisRecallHit,
    CatchingUpView,
    EvidenceView,
    FindingNeighborhoodsTooLarge,
    FindingRef,
    FindingsView,
    MemoryAuthor,
    MemoryEntryWithState,
    MemoryPort,
    MemoryPortError,
    MemoryReadTurnInput,
    MemoryReadTurnResult,
    MemoryReadViewInput,
    MemoryRecallInput,
    MemoryRecallResult,
    MemoryView,
    MemoryWriteInput,
    MemoryWriteRejected,
    MemoryWriteResult,
    TooManyFindingRefs,
    UserPreference,
} from "./port.js";
import { MAX_FINDING_REFS } from "./port.js";
import { MAX_CARD_PREFERENCES, MEMORY_TURN_RECALL_LIMIT, renderMemoryCard, renderMemoryDelta } from "./render.js";

const MAX_ENTRY_CHARS = 4_000;
const DEFAULT_RECALL_LIMIT = 10;
const MAX_RECALL_LIMIT = 50;
const MAX_RANKED_PREFERENCES = 1_000;
const MAX_PREFERENCE_PAGE = 200;
const TURN_RECALL_VECTOR_THRESHOLD = 0.55;
const TURN_RECALL_LEXICAL_THRESHOLD = 0.25;

export type PostgresMemoryDeps = {
    readonly pool: Querier & Connectable;
    readonly embedding?: EmbeddingProvider;
    readonly observer?: ObserverModel;
    readonly usageRecorder?: UsageRecorder;
    readonly logger?: Logger;
    readonly newId?: () => string;
};

function entryEmbedText(entry: { readonly type: string; readonly title?: string; readonly text: string }): string {
    return entry.title !== undefined && entry.title.trim().length > 0
        ? `${entry.type} | ${entry.title.trim()} | ${entry.text}`
        : `${entry.type} | ${entry.text}`;
}

/** The text without its secrets. Each person who can read the analysis reads its entries. */
function withoutSecrets(text: string): string {
    return redactSecrets(redactSplitSecrets(text));
}

function entryWithoutSecrets(row: NewAnalysisEntryRow): NewAnalysisEntryRow {
    return { ...row, title: row.title === undefined ? undefined : withoutSecrets(row.title), text: withoutSecrets(row.text) };
}

/**
 * Create the shipped Postgres-backed `MemoryPort`.
 */
export function createPostgresMemory(deps: PostgresMemoryDeps): MemoryPort {
    const logger = (deps.logger ?? createNoopLogger()).named("memory.postgres");
    const mintId = deps.newId ?? (() => `mem_${randomUUID().slice(0, 12)}`);

    async function bestEffortEmbedEntries(
        analysisId: string,
        entries: readonly { readonly id: string; readonly type: string; readonly title?: string; readonly text: string }[],
        session: AgentSession | undefined,
    ): Promise<void> {
        if (deps.embedding === undefined || session === undefined || entries.length === 0) return;
        const texts = entries.map(entryEmbedText);
        const embedded = await deps.embedding.embed(texts, session);
        if (embedded.isErr()) {
            logger.warn("memory entry embedding failed; lexical recall stays active", { analysisId, reason: embedded.error.message });
            return;
        }
        if (embedded.value.length !== entries.length) {
            logger.warn("memory entry embedding count mismatch", { analysisId, expected: entries.length, actual: embedded.value.length });
            return;
        }
        const rows = entries.flatMap((entry, index) => {
            const vector = embedded.value[index];
            return vector === undefined ? [] : [{ entryId: entry.id, embedding: vector }];
        });
        const stored = await upsertMemoryEmbeddings(deps.pool, analysisId, rows);
        if (stored.isErr()) {
            logger.warn("memory entry embedding persistence failed", { analysisId, op: stored.error.op, ...logger.errorFields(stored.error.cause) });
        }
    }

    async function bestEffortVectorScores(
        analysisId: string,
        query: string,
        limit: number,
        eligibleEntryIds: readonly string[],
        session: AgentSession | undefined,
    ): Promise<ReadonlyMap<string, number>> {
        if (deps.embedding === undefined || session === undefined || query.trim().length === 0 || eligibleEntryIds.length === 0) return new Map();
        const embedded = await deps.embedding.embed([query], session);
        if (embedded.isErr() || embedded.value[0] === undefined) return new Map();
        const scored = await scoreMemoryEmbeddings(deps.pool, analysisId, embedded.value[0], Math.max(limit * 4, 20), eligibleEntryIds);
        if (scored.isErr()) return new Map();
        return scored.value;
    }

    async function rankAnalysisEntries(args: {
        readonly analysisId: string;
        readonly derived: readonly MemoryEntryWithState[];
        readonly query: string;
        readonly types?: readonly string[];
        readonly includeInactive: boolean;
        readonly limit: number;
        readonly session?: AgentSession;
    }): Promise<AnalysisRecallHit[]> {
        const typeFilter = args.types === undefined ? undefined : new Set(args.types);
        const candidates = args.derived.filter((entry) => {
            // Low-confidence entries are never surfaced by recall or views.
            if (entry.confidence === "low") return false;
            if (!args.includeInactive && entry.state !== "active" && entry.state !== "contested") return false;
            if (!args.includeInactive && isDuplicateEntry(entry)) return false;
            if (typeFilter !== undefined && !typeFilter.has(entry.type)) return false;
            return true;
        });

        const trimmedQuery = args.query.trim();
        if (trimmedQuery.length === 0) {
            return candidates.slice(-args.limit).map((entry) => ({ entry, score: 1 }));
        }

        const eligibleEntryIds = candidates.map((entry) => entry.id);
        const vectorScores = await bestEffortVectorScores(args.analysisId, trimmedQuery, args.limit, eligibleEntryIds, args.session);
        const scored: AnalysisRecallHit[] = [];
        for (const entry of candidates) {
            const candidateText = entry.title !== undefined ? `${entry.title} ${entry.text}` : entry.text;
            const lexical = lexicalRelevanceScore(trimmedQuery, candidateText);
            const vector = vectorScores.get(entry.id) ?? 0;
            const score = vector > 0 ? Math.max(vector, lexical * 0.8 + vector * 0.2) : lexical;
            if (score > 0) scored.push({ entry, score });
        }

        scored.sort((a, b) => b.score - a.score || b.entry.seq - a.entry.seq);
        return scored.slice(0, args.limit);
    }

    function buildEntryRow(item: Omit<AnalysisEntryDraft, "kind">, author: MemoryAuthor): Result<NewAnalysisEntryRow, MemoryWriteRejected> {
        const text = item.text.trim();
        if (text.length === 0) {
            return err({ accepted: false, code: "empty_text", reason: "Entry text is empty; nothing was recorded." });
        }
        if (text.length > MAX_ENTRY_CHARS) {
            return err({
                accepted: false,
                code: "text_too_long",
                reason: `Entry text is ${text.length} characters; the cap is ${MAX_ENTRY_CHARS}. Shorten it and retry.`,
            });
        }
        const links = item.links ?? [];
        if (item.type === "goal" && !links.some((link) => link.relation === "quote_turn" && link.target.trim().length > 0)) {
            return err({
                accepted: false,
                code: "goal_requires_quote_turn",
                reason:
                    "A goal entry MUST carry a `quote_turn` link referencing a person turn that stated or accepted the goal. " +
                    "Quote the user's words that adopt the goal; do not adopt a goal on your own.",
            });
        }
        const origin = item.origin ?? "chat";
        const confidence = item.confidence ?? (item.type === "goal" || item.type === "decision" || item.type === "constraint" ? "high" : "medium");
        return ok(
            entryWithoutSecrets({
                id: mintId(),
                type: item.type,
                title: item.title?.trim() || undefined,
                text,
                confidence,
                verdict: item.verdict,
                origin,
                author,
                links,
            }),
        );
    }

    async function writeAnalysisEntryRows(args: {
        readonly analysisId: string;
        readonly rows: readonly NewAnalysisEntryRow[];
        readonly callKey?: string;
        readonly session?: AgentSession;
    }): Promise<Result<MemoryWriteResult, MemoryPortError>> {
        if (args.rows.length === 0) {
            return ok({ accepted: true, entryIds: [] });
        }
        const appended = await appendAnalysisEntries(deps.pool, {
            analysisId: args.analysisId,
            entries: args.rows,
            callKey: args.callKey,
            validateRunIds: args.rows.some((row) => row.origin === "chat"),
        });
        if (appended.isErr()) return err(appended.error);
        if (appended.value.kind === "unknown_link_target") {
            return ok({
                accepted: false,
                code: "unknown_link_target",
                reason: `Unknown entry id "${appended.value.target}" in this analysis. Copy an existing entry id from memory or recall_memory.`,
            });
        }
        if (appended.value.kind === "invalid_quote_turn") {
            return ok({
                accepted: false,
                code: "invalid_quote_turn",
                reason: `Citation "${appended.value.target}" does not match a genuine user message in this analysis.`,
            });
        }
        if (appended.value.kind === "unknown_run") {
            return ok({
                accepted: false,
                code: "unknown_run",
                reason: `Unknown runId "${appended.value.runId}" — this analysis has no such run. Call inspect_run to list valid run ids.`,
            });
        }
        if (!appended.value.replayed) {
            for (const row of args.rows) {
                recordMemoryEntryWritten(row.type, row.origin);
            }
            await bestEffortEmbedEntries(args.analysisId, args.rows, args.session);
        }
        return ok({ accepted: true, entryIds: appended.value.entryIds });
    }

    async function writeImpl(input: MemoryWriteInput): Promise<Result<MemoryWriteResult, MemoryPortError>> {
        const { scope, draft, author, callKey, session } = input;

        if (draft.kind === "preference" || draft.kind === "preferences") {
            if (scope.kind !== "user") {
                return ok({ accepted: false, code: "invalid_scope", reason: "A user preference write requires a user scope with orgId and userId." });
            }
            const orgId = scope.orgId.trim();
            const userId = scope.userId.trim();
            if (orgId.length === 0) {
                return ok({ accepted: false, code: "org_required", reason: "User preference memory requires a non-empty organization id." });
            }
            if (userId.length === 0) {
                return ok({ accepted: false, code: "invalid_scope", reason: "User preference memory requires a non-empty user id." });
            }

            const rawItems = draft.kind === "preference" ? [draft] : draft.items;
            if (rawItems.length === 0) {
                return ok({ accepted: true, entryIds: [] });
            }
            const items: {
                readonly id: string;
                readonly text: string;
                readonly source: "stated" | "observed";
                readonly author: MemoryAuthor;
                readonly supersedes?: string;
                readonly drops?: string;
            }[] = [];
            for (const item of rawItems) {
                const text = item.text.trim();
                if (text.length === 0) {
                    return ok({ accepted: false, code: "empty_text", reason: "Preference text is empty; nothing was recorded." });
                }
                if (text.length > MAX_ENTRY_CHARS) {
                    return ok({
                        accepted: false,
                        code: "text_too_long",
                        reason: `Preference text is ${text.length} characters; the cap is ${MAX_ENTRY_CHARS}. Shorten it and retry.`,
                    });
                }
                items.push({
                    id: mintId(),
                    text: withoutSecrets(text),
                    source: item.source ?? "observed",
                    author,
                    supersedes: item.supersedes,
                    drops: item.drops,
                });
            }
            const written = await appendUserPreferences(deps.pool, { orgId, userId, items, callKey });
            if (written.isErr()) return err(written.error);
            if (written.value.kind === "unknown_target") {
                return ok({
                    accepted: false,
                    code: "unknown_link_target",
                    reason: `No preference "${written.value.target}" exists for this user in this organization.`,
                });
            }
            if (!written.value.replayed && written.value.ids.length > 0) {
                for (let i = 0; i < written.value.ids.length; i += 1) {
                    const source = items[i]?.source ?? items[0]?.source ?? "explicit";
                    recordMemoryEntryWritten("preference", source);
                }
            }
            return ok({ accepted: true, entryIds: written.value.ids });
        }

        if (scope.kind !== "analysis") {
            return ok({ accepted: false, code: "invalid_scope", reason: `Draft kind "${draft.kind}" requires an analysis scope.` });
        }

        if (draft.kind === "entry") {
            const built = buildEntryRow(draft, author);
            if (built.isErr()) return ok(built.error);
            return writeAnalysisEntryRows({
                analysisId: scope.analysisId,
                rows: [built.value],
                callKey,
                session,
            });
        }

        if (draft.kind === "entries") {
            const rows: NewAnalysisEntryRow[] = [];
            for (const item of draft.items) {
                const built = buildEntryRow(item, author);
                if (built.isErr()) return ok(built.error);
                rows.push(built.value);
            }
            return writeAnalysisEntryRows({
                analysisId: scope.analysisId,
                rows,
                callKey,
                session,
            });
        }

        // `run-ended`: short-circuit already-folded runs before calling the fold LLM, then fold synthesis and persist idempotently.
        const foldKey = callKey ?? `run-fold:${draft.runId}`;
        const replay = await readMemoryWriteReplay(deps.pool, { analysisId: scope.analysisId, callKey: foldKey });
        if (replay.isErr()) return err(replay.error);
        if (replay.value !== null) {
            return ok({ accepted: true, entryIds: replay.value });
        }

        const existing = await loadAnalysisEntries(deps.pool, scope.analysisId);
        if (existing.isErr()) return err(existing.error);
        const activeEntries = deriveEntries(existing.value);
        const drafted = await foldRunSynthesis(
            { observer: deps.observer, usageRecorder: deps.usageRecorder, logger: deps.logger, newId: mintId },
            {
                runId: draft.runId,
                synthesis: draft.synthesis,
                activeEntries,
                author,
                session,
            },
        );
        const folded = drafted.map(entryWithoutSecrets);
        if (folded.length === 0) return ok({ accepted: true, entryIds: [] });

        const appended = await appendAnalysisEntries(deps.pool, {
            analysisId: scope.analysisId,
            entries: folded,
            callKey: foldKey,
            validateRunIds: false,
        });
        if (appended.isErr()) return err(appended.error);
        if (appended.value.kind !== "ok") {
            logger.warn("run-ended fold unexpectedly rejected", { analysisId: scope.analysisId, runId: draft.runId, kind: appended.value.kind });
            return ok({ accepted: true, entryIds: [] });
        }
        if (!appended.value.replayed) {
            for (const row of folded) {
                recordMemoryEntryWritten(row.type, row.origin);
            }
            await bestEffortEmbedEntries(scope.analysisId, folded, session);
        }
        return ok({ accepted: true, entryIds: appended.value.entryIds });
    }

    async function readTurnImpl(input: MemoryReadTurnInput): Promise<Result<MemoryReadTurnResult, MemoryPortError>> {
        const rawEntries = await loadAnalysisEntries(deps.pool, input.analysisId);
        if (rawEntries.isErr()) return err(rawEntries.error);
        const derived = deriveEntries(rawEntries.value);
        const cursor = input.cursor ?? 0;
        const seenEntryIds = input.seenEntryIds ?? [];

        const recallOlder = async (eligibleEntries: readonly MemoryEntryWithState[]): Promise<MemoryEntryWithState[]> => {
            if (input.userMessage.trim().length === 0 || eligibleEntries.length === 0) return [];
            const hasEmbeddings = deps.embedding !== undefined && input.session !== undefined;
            const hits = await rankAnalysisEntries({
                analysisId: input.analysisId,
                derived: eligibleEntries,
                query: input.userMessage,
                includeInactive: false,
                limit: MEMORY_TURN_RECALL_LIMIT,
                session: input.session,
            });
            const threshold = hasEmbeddings ? TURN_RECALL_VECTOR_THRESHOLD : TURN_RECALL_LEXICAL_THRESHOLD;
            return hits
                .filter((hit) => hit.score >= threshold || lexicalRelevanceScore(input.userMessage, hit.entry.text) >= TURN_RECALL_LEXICAL_THRESHOLD)
                .map((hit) => hit.entry);
        };

        if (input.fresh) {
            let preferences: UserPreference[] = [];
            const orgId = input.orgId?.trim();
            if (orgId !== undefined && orgId.length > 0) {
                const newest = await loadNewestPreferences(deps.pool, { orgId, userId: input.userId }, { limit: MAX_CARD_PREFERENCES });
                if (newest.isErr()) return err(newest.error);
                preferences = [...newest.value].reverse();
            }
            const card = renderMemoryCard({ entries: derived, preferences, orgId });
            recordMemoryTurnInjectedChars("card", card.text.length);
            return ok({ records: [card], cursor: card.cursor });
        }

        const seenSet = new Set(seenEntryIds);
        const olderPool = derived.filter((entry) => entry.seq <= cursor && !seenSet.has(entry.id) && entry.type !== "caveat");
        const recalled = await recallOlder(olderPool);
        const delta = renderMemoryDelta({
            entries: derived,
            chatId: input.chatId,
            cursor,
            seenEntryIds,
            recalled,
        });
        if (delta === null) {
            recordMemoryTurnInjectedChars("delta", 0);
            return ok({ records: [], cursor });
        }
        recordMemoryTurnInjectedChars("delta", delta.text.length);
        return ok({ records: [delta], cursor: delta.cursor });
    }

    async function recallImpl(input: MemoryRecallInput): Promise<Result<MemoryRecallResult, MemoryPortError>> {
        const limit = Math.min(Math.max(input.limit ?? (input.query.trim().length === 0 ? MAX_RECALL_LIMIT : DEFAULT_RECALL_LIMIT), 1), MAX_RECALL_LIMIT);
        const includeInactive = input.includeInactive ?? false;

        if (input.scope.kind === "user") {
            const orgId = input.scope.orgId.trim();
            if (orgId.length === 0) {
                recordMemoryRecall("user", 0);
                return ok({ kind: "user", hits: [] });
            }
            const trimmedQuery = input.query.trim();
            const loaded = await loadNewestPreferences(
                deps.pool,
                { orgId, userId: input.scope.userId },
                { limit: trimmedQuery.length === 0 ? limit : MAX_RANKED_PREFERENCES, includeInactive },
            );
            if (loaded.isErr()) return err(loaded.error);
            if (trimmedQuery.length === 0) {
                const hits = [...loaded.value].reverse().map((preference) => ({ preference, score: 1 }));
                recordMemoryRecall("user", hits.length);
                return ok({ kind: "user", hits });
            }
            const hits = loaded.value
                .map((preference) => ({ preference, score: lexicalRelevanceScore(trimmedQuery, preference.text) }))
                .filter((hit) => hit.score > 0)
                .sort((a, b) => b.score - a.score || b.preference.seq - a.preference.seq)
                .slice(0, limit);
            recordMemoryRecall("user", hits.length);
            return ok({ kind: "user", hits });
        }

        const loaded = await loadAnalysisEntries(deps.pool, input.scope.analysisId);
        if (loaded.isErr()) return err(loaded.error);
        const derived = deriveEntries(loaded.value);
        const hits = await rankAnalysisEntries({
            analysisId: input.scope.analysisId,
            derived,
            query: input.query,
            types: input.types,
            includeInactive,
            limit,
            session: input.session,
        });
        recordMemoryRecall("analysis", hits.length);
        return ok({ kind: "analysis", hits });
    }

    function readFindings(refs: readonly FindingRef[]): ResultAsync<FindingsView, MemoryPortError | TooManyFindingRefs | FindingNeighborhoodsTooLarge> {
        if (refs.length > MAX_FINDING_REFS) return errAsync({ type: "too_many_finding_refs", limit: MAX_FINDING_REFS });
        if (refs.length === 0) return okAsync({ view: "findings", findings: [] });
        return loadFindingNeighborhoods(deps.pool, refs).map((logs): FindingsView => {
            const shown = new Map<string, FindingsView["findings"][number]>();
            for (const [analysisId, log] of logs) {
                for (const finding of shownFindingsOf(buildEvidenceView(analysisId, deriveEntries(log)))) {
                    shown.set(finding.id, { ...finding, analysisId });
                }
            }
            const findings: FindingsView["findings"][number][] = [];
            for (const ref of refs) {
                const finding = shown.get(ref.findingId);
                if (finding?.analysisId !== ref.analysisId) continue;
                findings.push(finding);
                shown.delete(ref.findingId);
            }
            return { view: "findings", findings };
        });
    }

    function readViewImpl(input: Extract<MemoryReadViewInput, { readonly view: "evidence" }>): ResultAsync<EvidenceView, MemoryPortError>;
    function readViewImpl(input: Extract<MemoryReadViewInput, { readonly view: "catching-up" }>): ResultAsync<CatchingUpView, MemoryPortError>;
    function readViewImpl(input: Extract<MemoryReadViewInput, { readonly view: "about-me" }>): ResultAsync<AboutMeView, MemoryPortError | InvalidCursor>;
    function readViewImpl(
        input: Extract<MemoryReadViewInput, { readonly view: "findings" }>,
    ): ResultAsync<FindingsView, MemoryPortError | TooManyFindingRefs | FindingNeighborhoodsTooLarge>;
    function readViewImpl(
        input: MemoryReadViewInput,
    ): ResultAsync<MemoryView, MemoryPortError | InvalidCursor | TooManyFindingRefs | FindingNeighborhoodsTooLarge>;
    function readViewImpl(
        input: MemoryReadViewInput,
    ): ResultAsync<MemoryView, MemoryPortError | InvalidCursor | TooManyFindingRefs | FindingNeighborhoodsTooLarge> {
        if (input.view === "about-me") {
            const orgId = input.scope.orgId.trim();
            if (orgId.length === 0 || input.viewer.orgId !== input.scope.orgId || input.viewer.userId !== input.scope.userId) {
                return errAsync({
                    type: "memory_access_denied",
                    reason: "about-me view requires viewer orgId and userId to match the requested user scope.",
                });
            }
            const before = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
            if (before === null || (before !== undefined && !isBigintText(before))) return errAsync({ type: "invalid_cursor" });
            const limit = clampLimit(input.limit, MAX_PREFERENCE_PAGE);
            return loadNewestPreferences(deps.pool, { orgId, userId: input.scope.userId }, { limit: limit + 1, before }).map((newest): AboutMeView => {
                const preferences = newest.slice(0, limit);
                const last = preferences.at(-1);
                return {
                    view: "about-me",
                    orgId,
                    userId: input.scope.userId,
                    preferences,
                    nextCursor: newest.length > limit && last !== undefined ? encodeCursor(String(last.seq)) : null,
                };
            });
        }

        if (input.viewer.userId.trim().length === 0) {
            return errAsync({
                type: "memory_access_denied",
                reason: "Analysis memory views require a non-empty viewer userId.",
            });
        }

        if (input.view === "findings") return readFindings(input.refs);

        return loadAnalysisEntries(deps.pool, input.scope.analysisId).map((entries): MemoryView => {
            const derived = deriveEntries(entries);
            if (input.view === "evidence") {
                return buildEvidenceView(input.scope.analysisId, derived);
            }
            return buildCatchingUpView(input.scope.analysisId, derived, input.since);
        });
    }

    function runResult<T>(op: string, fn: () => Promise<Result<T, MemoryPortError>>): ResultAsync<T, MemoryPortError> {
        return ResultAsync.fromPromise(fn(), (cause): MemoryPortError => ({ type: "query_failed", op, cause })).andThen((result) => result);
    }

    return {
        write: (input) => runResult("memory.write", () => writeImpl(input)),
        readTurn: (input) => runResult("memory.readTurn", () => readTurnImpl(input)),
        recall: (input) => runResult("memory.recall", () => recallImpl(input)),
        readView: readViewImpl,
    };
}
