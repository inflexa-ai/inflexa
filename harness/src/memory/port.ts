/**
 * The memory module port: one swappable interface behind which the harness keeps
 * user-in-organization preferences and the append-only analysis claim log.
 *
 * Consolidation (run-synthesis folding, preference deduplication, embedding) stays
 * internal to the module; callers never trigger or observe it directly.
 */

import type { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { InvalidCursor } from "../lib/cursor.js";
import type { DbError } from "../lib/db-result.js";
import type { RunSynthesis } from "../schemas/run-synthesis.js";

/** The most characters of the title of an entry. */
export const MAX_MEMORY_TITLE_CHARS = 240;

/** The most refs of one `findings` view. */
export const MAX_FINDING_REFS = 200;

export const MEMORY_ENTRY_TYPES = ["goal", "decision", "constraint", "hypothesis", "question", "finding", "caveat", "deliverable"] as const;
export type MemoryEntryType = (typeof MEMORY_ENTRY_TYPES)[number];

export const MEMORY_CONFIDENCES = ["high", "medium", "low"] as const;
export type MemoryConfidence = (typeof MEMORY_CONFIDENCES)[number];

export const MEMORY_FINDING_VERDICTS = ["supported", "not_supported"] as const;
export type MemoryFindingVerdict = (typeof MEMORY_FINDING_VERDICTS)[number];

export const MEMORY_LINK_RELATIONS = [
    "supports",
    "supersedes",
    "refutes",
    "answers",
    "serves_goal",
    "refines",
    "drops",
    "duplicates",
    "from_run",
    "quote_turn",
    "file",
    "deliverable",
    "cites",
] as const;
export type MemoryLinkRelation = (typeof MEMORY_LINK_RELATIONS)[number];

export const MEMORY_DERIVED_STATES = ["active", "superseded", "refined", "dropped", "answered", "contested", "refuted"] as const;
export type MemoryDerivedState = (typeof MEMORY_DERIVED_STATES)[number];

export type MemoryEntryOrigin = "chat" | "synthesis" | "observer";

export type MemoryAuthor = {
    readonly kind: "person" | "agent";
    readonly id: string;
    readonly chatId?: string;
    readonly runId?: string;
    readonly stepId?: string;
};

export type MemoryLink = {
    readonly relation: MemoryLinkRelation;
    /** Entry id, run id, quoted turn, or an external file, deliverable, or citation reference. */
    readonly target: string;
};

export type MemoryEntry = {
    readonly id: string;
    readonly seq: number;
    readonly type: MemoryEntryType;
    readonly title?: string;
    readonly text: string;
    readonly verdict?: MemoryFindingVerdict;
    readonly author: MemoryAuthor;
    readonly at: string;
    readonly confidence: MemoryConfidence;
    readonly links: readonly MemoryLink[];
    readonly origin: MemoryEntryOrigin;
};

export type MemoryEntryWithState = MemoryEntry & {
    readonly state: MemoryDerivedState;
    readonly confirmed: boolean;
};

export type UserPreference = {
    readonly id: string;
    readonly seq: number;
    readonly orgId: string;
    readonly userId: string;
    readonly text: string;
    readonly source: "stated" | "observed";
    readonly author: MemoryAuthor;
    readonly at: string;
    readonly active: boolean;
};

export type AnalysisMemoryScope = {
    readonly kind: "analysis";
    readonly analysisId: string;
};

export type UserMemoryScope = {
    readonly kind: "user";
    readonly orgId: string;
    readonly userId: string;
};

export type MemoryScope = AnalysisMemoryScope | UserMemoryScope;

// ── Write contract ────────────────────────────────────────────────────

export type AnalysisEntryDraft = {
    readonly kind: "entry";
    readonly type: MemoryEntryType;
    readonly title?: string;
    readonly text: string;
    readonly verdict?: MemoryFindingVerdict;
    readonly confidence?: MemoryConfidence;
    readonly links?: readonly MemoryLink[];
    readonly origin?: MemoryEntryOrigin;
};

export type AnalysisEntriesBatchDraft = {
    readonly kind: "entries";
    readonly items: readonly Omit<AnalysisEntryDraft, "kind">[];
};

export type UserPreferenceDraft = {
    readonly kind: "preference";
    readonly text: string;
    readonly source?: "stated" | "observed";
    readonly supersedes?: string;
    readonly drops?: string;
};

export type UserPreferencesBatchDraft = {
    readonly kind: "preferences";
    readonly items: readonly Omit<UserPreferenceDraft, "kind">[];
};

export type RunEndedDraft = {
    readonly kind: "run-ended";
    readonly runId: string;
    readonly synthesis: RunSynthesis;
};

export type MemoryDraft = AnalysisEntryDraft | AnalysisEntriesBatchDraft | UserPreferenceDraft | UserPreferencesBatchDraft | RunEndedDraft;

export type MemoryWriteInput = {
    readonly scope: MemoryScope;
    readonly draft: MemoryDraft;
    readonly author: MemoryAuthor;
    /** Optional idempotency key for durable step reruns. */
    readonly callKey?: string;
    /** Optional session for internal model/embedding calls (fold, embeddings). */
    readonly session?: AgentSession;
};

export type MemoryRejectionCode =
    | "empty_text"
    | "text_too_long"
    | "goal_requires_quote_turn"
    | "invalid_quote_turn"
    | "unknown_link_target"
    | "invalid_scope"
    | "unknown_run"
    | "org_required";

export type MemoryWriteAccepted = {
    readonly accepted: true;
    readonly entryIds: readonly string[];
};

export type MemoryWriteRejected = {
    readonly accepted: false;
    readonly code: MemoryRejectionCode;
    readonly reason: string;
};

export type MemoryWriteResult = MemoryWriteAccepted | MemoryWriteRejected;

// ── ReadTurn contract ─────────────────────────────────────────────────

export type MemoryContextRecord = {
    readonly kind: "memory-card" | "memory-delta";
    readonly text: string;
    readonly cursor: number;
    readonly seenEntryIds: readonly string[];
    /** Set on `memory-card` when organization-scoped user preferences were rendered into `text`, so replay can re-authorize scope. */
    readonly orgId?: string;
};

export type MemoryReadTurnInput = {
    readonly orgId?: string;
    readonly userId: string;
    readonly analysisId: string;
    readonly chatId: string;
    /** Highest entry seq previously delivered in the current view; 0 when none. */
    readonly cursor?: number;
    /** Entry ids already rendered in the current view (card + earlier deltas). */
    readonly seenEntryIds?: readonly string[];
    /** True on the first turn of a chat and immediately after a compaction marker. */
    readonly fresh: boolean;
    readonly userMessage: string;
    readonly session?: AgentSession;
};

export type MemoryReadTurnResult = {
    readonly records: readonly MemoryContextRecord[];
    readonly cursor: number;
};

// ── Recall contract ───────────────────────────────────────────────────

export type MemoryRecallInput = {
    readonly scope: MemoryScope;
    readonly query: string;
    readonly limit?: number;
    readonly types?: readonly MemoryEntryType[];
    readonly includeInactive?: boolean;
    readonly session?: AgentSession;
};

export type AnalysisRecallHit = {
    readonly entry: MemoryEntryWithState;
    readonly score: number;
};

export type UserRecallHit = {
    readonly preference: UserPreference;
    readonly score: number;
};

export type MemoryRecallResult =
    | { readonly kind: "analysis"; readonly hits: readonly AnalysisRecallHit[] }
    | { readonly kind: "user"; readonly hits: readonly UserRecallHit[] };

// ── ReadView contract ─────────────────────────────────────────────────

export type GoalChainView = {
    readonly id: string;
    readonly rootId: string;
    readonly rootText: string;
    /** The title of the current goal, absent when it has none. */
    readonly title?: string;
    readonly currentText: string;
    readonly refined: boolean;
    readonly state: "active" | "dropped";
    readonly at: string;
};

export type ContestedPairView = {
    readonly target: MemoryEntryWithState;
    readonly challengers: readonly MemoryEntryWithState[];
};

export type EvidenceView = {
    readonly view: "evidence";
    readonly analysisId: string;
    readonly goals: readonly GoalChainView[];
    readonly openQuestions: readonly MemoryEntryWithState[];
    readonly confirmedFindings: readonly MemoryEntryWithState[];
    readonly contestedPairs: readonly ContestedPairView[];
};

export type CatchingUpView = {
    readonly view: "catching-up";
    readonly analysisId: string;
    readonly goalChain: GoalChainView | null;
    readonly runCount: number;
    readonly confirmedCount: number;
    readonly openQuestionCount: number;
    readonly newEntriesSince: number;
    readonly latestConfirmed: MemoryEntryWithState | null;
};

export type AboutMeView = {
    readonly view: "about-me";
    readonly orgId: string;
    readonly userId: string;
    /** The active preferences, the newest first. */
    readonly preferences: readonly UserPreference[];
    /** The `cursor` of the next page, or `null` on the last page. */
    readonly nextCursor: string | null;
};

export type FindingRef = {
    readonly analysisId: string;
    readonly findingId: string;
};

export type FindingsView = {
    readonly view: "findings";
    /** The named findings that are confirmed or contested, in the order of the refs. */
    readonly findings: readonly (MemoryEntryWithState & { readonly analysisId: string })[];
};

export type MemoryView = EvidenceView | CatchingUpView | AboutMeView | FindingsView;

/**
 * Read-view inputs. Host routes authorize analysis access before requesting
 * `evidence`, `catching-up`, or `findings`; `about-me` additionally enforces viewer `(orgId, userId)`
 * equality inside the memory port, and all views refuse an empty `viewer.userId`.
 */
export type MemoryReadViewInput =
    | {
          readonly view: "evidence";
          readonly scope: AnalysisMemoryScope;
          readonly viewer: { readonly userId: string; readonly orgId?: string };
          readonly since?: string;
      }
    | {
          readonly view: "catching-up";
          readonly scope: AnalysisMemoryScope;
          readonly viewer: { readonly userId: string; readonly orgId?: string };
          readonly since?: string;
      }
    | {
          readonly view: "about-me";
          readonly scope: UserMemoryScope;
          readonly viewer: { readonly userId: string; readonly orgId: string };
          /** The most preferences of the page, clamped to 1 to 200. */
          readonly limit: number;
          readonly cursor?: string;
      }
    | {
          readonly view: "findings";
          /** At most `MAX_FINDING_REFS`, of one or more analyses. */
          readonly refs: readonly FindingRef[];
          readonly viewer: { readonly userId: string; readonly orgId?: string };
      };

export type MemoryPortError =
    | DbError
    | {
          readonly type: "memory_access_denied";
          readonly reason: string;
      };

export type TooManyFindingRefs = {
    readonly type: "too_many_finding_refs";
    readonly limit: number;
};

/** The findings of one `findings` view need more than `limit` entries or state links. The view gives no part of them. */
export type FindingNeighborhoodsTooLarge = {
    readonly type: "finding_neighborhoods_too_large";
    readonly limit: number;
};

/**
 * The single swappable memory interface of the harness.
 */
export type MemoryPort = {
    write(input: MemoryWriteInput): ResultAsync<MemoryWriteResult, MemoryPortError>;
    readTurn(input: MemoryReadTurnInput): ResultAsync<MemoryReadTurnResult, MemoryPortError>;
    recall(input: MemoryRecallInput): ResultAsync<MemoryRecallResult, MemoryPortError>;
    readView(input: Extract<MemoryReadViewInput, { readonly view: "evidence" }>): ResultAsync<EvidenceView, MemoryPortError>;
    readView(input: Extract<MemoryReadViewInput, { readonly view: "catching-up" }>): ResultAsync<CatchingUpView, MemoryPortError>;
    readView(input: Extract<MemoryReadViewInput, { readonly view: "about-me" }>): ResultAsync<AboutMeView, MemoryPortError | InvalidCursor>;
    readView(
        input: Extract<MemoryReadViewInput, { readonly view: "findings" }>,
    ): ResultAsync<FindingsView, MemoryPortError | TooManyFindingRefs | FindingNeighborhoodsTooLarge>;
    readView(input: MemoryReadViewInput): ResultAsync<MemoryView, MemoryPortError | InvalidCursor | TooManyFindingRefs | FindingNeighborhoodsTooLarge>;
    /** Optional analysis reclamation hook for non-Postgres adapters invoked by `createAnalysisPurge`. */
    purgeAnalysis?(analysisId: string): ResultAsync<void, MemoryPortError>;
};
