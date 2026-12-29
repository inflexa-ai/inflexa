/**
 * Pure derivation over the append-only analysis memory log: entry states,
 * confirmed findings, goal chains, Evidence and Catching-up view models,
 * step-seed projections, and lexical relevance scoring.
 */

import { cleanFreeText, collapseWhitespace, cutText } from "../lib/text.js";
import { deriveThreadTitle } from "./derive-thread-title.js";
import type {
    CatchingUpView,
    ContestedPairView,
    EvidenceView,
    GoalChainView,
    MemoryConfidence,
    MemoryDerivedState,
    MemoryEntry,
    MemoryEntryWithState,
} from "./port.js";
import { MAX_MEMORY_TITLE_CHARS } from "./port.js";

const CONFIDENCE_RANK: Readonly<Record<MemoryConfidence, number>> = {
    low: 0,
    medium: 1,
    high: 2,
};

/** Return the `runId` linked via `from_run` (or stamped on the author), or `undefined`. */
export function runIdOfEntry(entry: MemoryEntry): string | undefined {
    const linked = entry.links.find((link) => link.relation === "from_run")?.target;
    return linked ?? entry.author.runId;
}

/** True when the entry carries a `duplicates` link to another entry. */
export function isDuplicateEntry(entry: MemoryEntry): boolean {
    return entry.links.some((link) => link.relation === "duplicates");
}

/** True when the entry carries a `quote_turn` link to a person turn. */
export function hasQuoteTurnLink(entry: MemoryEntry): boolean {
    return entry.links.some((link) => link.relation === "quote_turn" && link.target.trim().length > 0);
}

/**
 * Derive the current state and confirmation status of every entry in an append-only
 * analysis log. Input entries are sorted by ascending `seq` before applying transitions.
 */
export function deriveEntries(entries: readonly MemoryEntry[]): MemoryEntryWithState[] {
    const ordered = [...entries].sort((a, b) => a.seq - b.seq);
    const byId = new Map<string, MemoryEntry>();
    const stateById = new Map<string, MemoryDerivedState>();
    for (const item of ordered) {
        byId.set(item.id, item);
        stateById.set(item.id, "active");
    }

    for (const item of ordered) {
        // Low-confidence entries are stored for auditability, never shown, and change no state.
        if (item.confidence === "low") continue;
        const itemRank = CONFIDENCE_RANK[item.confidence];
        for (const link of item.links) {
            const target = byId.get(link.target);
            if (target === undefined) continue;
            switch (link.relation) {
                case "supersedes": {
                    if (itemRank >= CONFIDENCE_RANK[target.confidence]) {
                        stateById.set(target.id, "superseded");
                    }
                    break;
                }
                case "refines": {
                    stateById.set(target.id, "refined");
                    break;
                }
                case "drops": {
                    stateById.set(target.id, "dropped");
                    break;
                }
                case "refutes": {
                    const personCited = item.origin !== "synthesis" && (item.author.kind === "person" || hasQuoteTurnLink(item));
                    stateById.set(target.id, personCited ? "refuted" : "contested");
                    break;
                }
                case "answers": {
                    if (stateById.get(target.id) === "active") {
                        stateById.set(target.id, "answered");
                    }
                    break;
                }
                case "supports":
                case "serves_goal":
                case "duplicates":
                case "from_run":
                case "quote_turn":
                case "file":
                case "deliverable":
                case "cites":
                    break;
                default: {
                    const exhaustive: never = link.relation;
                    throw new Error(`unhandled memory link relation: ${String(exhaustive)}`);
                }
            }
        }
    }

    // Index non-low `supports` edges by target for O(N) confirmation derivation.
    const supportersByTarget = new Map<string, MemoryEntry[]>();
    for (const item of ordered) {
        if (item.confidence === "low" || item.verdict === "not_supported") continue;
        for (const link of item.links) {
            if (link.relation !== "supports") continue;
            const list = supportersByTarget.get(link.target);
            if (list !== undefined) list.push(item);
            else supportersByTarget.set(link.target, [item]);
        }
    }

    return ordered.map((item): MemoryEntryWithState => {
        const state = stateById.get(item.id) ?? "active";
        const confirmed = isConfirmedFinding(item, state, supportersByTarget.get(item.id) ?? []);
        return { ...item, state, confirmed };
    });
}

function isConfirmedFinding(entry: MemoryEntry, state: MemoryDerivedState, supporters: readonly MemoryEntry[]): boolean {
    if (entry.type !== "finding" || state !== "active" || entry.confidence === "low" || entry.verdict === "not_supported") return false;
    if (isDuplicateEntry(entry)) return false;
    if (entry.confidence === "high") return true;
    const entryRun = runIdOfEntry(entry);
    return supporters.some((supporter) => {
        if (supporter.confidence === "low" || supporter.verdict === "not_supported") return false;
        if (supporter.author.kind === "person") return true;
        const supporterRun = runIdOfEntry(supporter);
        return supporterRun !== undefined && supporterRun !== entryRun;
    });
}

/** Build the root-to-current goal chain view for a `goal` entry, guarded against cycles. */
export function goalChainOf(goal: MemoryEntryWithState, allEntries: readonly MemoryEntryWithState[]): GoalChainView {
    const byId = new Map(allEntries.map((entry) => [entry.id, entry]));
    const visited = new Set<string>([goal.id]);
    let root: MemoryEntryWithState = goal;
    for (;;) {
        const parentId = root.links.find((link) => link.relation === "refines")?.target;
        if (parentId === undefined || visited.has(parentId)) break;
        const parent = byId.get(parentId);
        if (parent === undefined || parent.type !== "goal" || parent.confidence === "low") break;
        visited.add(parentId);
        root = parent;
    }
    return {
        id: goal.id,
        rootId: root.id,
        rootText: root.text,
        title: goal.title,
        currentText: goal.text,
        refined: root.id !== goal.id,
        state: goal.state === "dropped" ? "dropped" : "active",
        at: goal.at,
    };
}

/**
 * The name of an analysis that has this goal, on one line and never blank: the title of the current goal, else its text
 * cut at a word. A model wrote both, thus a control or a bidi character of them does not reach the name.
 */
export function analysisNameOfGoal(goal: Pick<GoalChainView, "title" | "currentText">): string {
    const line = (text: string): string => collapseWhitespace(cleanFreeText(collapseWhitespace(text), text.length));
    const title = line(goal.title ?? "");
    return title === "" ? deriveThreadTitle(line(goal.currentText)) : deriveThreadTitle(title, MAX_MEMORY_TITLE_CHARS);
}

/** Build the typed read-only Evidence view from derived analysis entries. */
export function buildEvidenceView(analysisId: string, derived: readonly MemoryEntryWithState[]): EvidenceView {
    const goals: GoalChainView[] = [];
    for (const entry of derived) {
        if (entry.type !== "goal" || entry.confidence === "low") continue;
        if (entry.state === "active" || entry.state === "dropped") {
            goals.push(goalChainOf(entry, derived));
        }
    }

    const openQuestions = derived.filter(
        (entry) =>
            (entry.type === "question" || entry.type === "hypothesis") && entry.state === "active" && entry.confidence !== "low" && !isDuplicateEntry(entry),
    );

    const confirmedFindings = derived.filter((entry) => entry.confirmed);

    const challengersByTarget = new Map<string, MemoryEntryWithState[]>();
    for (const entry of derived) {
        if (entry.confidence === "low" || entry.state === "dropped" || entry.state === "superseded" || entry.state === "refuted") continue;
        for (const link of entry.links) {
            if (link.relation !== "refutes") continue;
            const list = challengersByTarget.get(link.target);
            if (list !== undefined) list.push(entry);
            else challengersByTarget.set(link.target, [entry]);
        }
    }

    const contestedPairs: ContestedPairView[] = derived
        .filter((entry) => entry.state === "contested" && entry.confidence !== "low")
        .map((target) => ({ target, challengers: challengersByTarget.get(target.id) ?? [] }));

    return {
        view: "evidence",
        analysisId,
        goals,
        openQuestions,
        confirmedFindings,
        contestedPairs,
    };
}

/** The findings that the Evidence view shows: confirmed, or on a side of a contested pair. */
export function shownFindingsOf(evidence: EvidenceView): MemoryEntryWithState[] {
    const shown = [...evidence.confirmedFindings, ...evidence.contestedPairs.flatMap((pair) => [pair.target, ...pair.challengers])];
    return shown.filter((entry) => entry.type === "finding");
}

/** Build the typed Catching-up digest view from derived analysis entries. */
export function buildCatchingUpView(analysisId: string, derived: readonly MemoryEntryWithState[], since?: string): CatchingUpView {
    const evidence = buildEvidenceView(analysisId, derived);
    const activeGoals = evidence.goals.filter((g) => g.state === "active");
    const goalChain = activeGoals.at(-1) ?? null;

    const runs = new Set<string>();
    for (const entry of derived) {
        const runId = runIdOfEntry(entry);
        if (runId !== undefined) runs.add(runId);
    }

    const sinceMs = since === undefined ? undefined : Date.parse(since);
    const newEntriesSince =
        sinceMs === undefined || Number.isNaN(sinceMs)
            ? derived.filter((entry) => entry.confidence !== "low" && !isDuplicateEntry(entry) && entry.type !== "caveat").length
            : derived.filter((entry) => entry.confidence !== "low" && !isDuplicateEntry(entry) && entry.type !== "caveat" && Date.parse(entry.at) > sinceMs)
                  .length;

    const latestConfirmed = evidence.confirmedFindings.at(-1) ?? null;

    return {
        view: "catching-up",
        analysisId,
        goalChain,
        runCount: runs.size,
        confirmedCount: evidence.confirmedFindings.length,
        openQuestionCount: evidence.openQuestions.length,
        newEntriesSince,
        latestConfirmed,
    };
}

/** Projection of active goal chain and constraints for sandbox step seeds. */
export type DerivedStepMemory = {
    readonly goal: string;
    readonly constraints: readonly { readonly text: string; readonly origin: "user" | "agent" }[];
};

export function stepMemoryFromEntries(derived: readonly MemoryEntryWithState[]): DerivedStepMemory {
    const activeGoals = derived.filter((entry) => entry.type === "goal" && entry.state === "active" && entry.confidence !== "low");
    const latestGoal = activeGoals.at(-1);
    const goal =
        latestGoal === undefined
            ? ""
            : (() => {
                  const chain = goalChainOf(latestGoal, derived);
                  return chain.refined ? `${chain.rootText} — now: ${chain.currentText}` : chain.currentText;
              })();

    const constraints = derived
        .filter((entry) => entry.type === "constraint" && entry.state === "active" && entry.confidence !== "low" && !isDuplicateEntry(entry))
        .map((entry) => ({
            text: entry.text,
            origin: entry.author.kind === "person" ? ("user" as const) : ("agent" as const),
        }));

    return { goal, constraints };
}

/** The goal of an analysis, and its confirmed findings, each on one line, for an agent that says what the analysis is about. */
export type AnalysisSoFar = { readonly goal: string; readonly findings: readonly string[] };

export const EMPTY_ANALYSIS_SO_FAR: AnalysisSoFar = { goal: "", findings: [] };

const SO_FAR_LIMITS = { goalChars: 500, findingChars: 300, findings: 5 } as const;

/**
 * The newest active goal and the newest confirmed findings of `entries`, in the order of the log. A medium finding that
 * a second run supports stays out: an agent writes that link, and nothing proves the run of it.
 */
export function analysisSoFarOf(entries: readonly MemoryEntryWithState[]): AnalysisSoFar {
    // A model wrote each text, thus none of them can open a line or a heading of its own in the seed of an agent.
    const line = (text: string, max: number): string => cutText(cleanFreeText(collapseWhitespace(text), text.length), max);
    const ordered = [...entries].sort((a, b) => a.seq - b.seq);
    const goal = ordered.filter((entry) => entry.type === "goal" && entry.state === "active" && entry.confidence !== "low").at(-1);
    const findings = ordered.filter((entry) => entry.confirmed && entry.confidence === "high");
    return {
        goal: goal === undefined ? "" : line(goal.text, SO_FAR_LIMITS.goalChars),
        findings: findings.slice(-SO_FAR_LIMITS.findings).map((finding) => line(finding.title ?? finding.text, SO_FAR_LIMITS.findingChars)),
    };
}

const RELEVANCE_STOP_WORDS: ReadonlySet<string> = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "that",
    "this",
    "have",
    "been",
    "were",
    "what",
    "when",
    "where",
    "which",
    "about",
    "into",
    "more",
    "than",
    "then",
    "them",
    "they",
    "your",
    "not",
    "are",
    "was",
    "will",
    "can",
    "did",
    "does",
    "how",
    "why",
    "who",
    "all",
    "any",
    "but",
    "use",
    "using",
    "also",
    "only",
    "just",
    "some",
]);

function isWordStart(ch: string): boolean {
    return (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
}

function isWordCont(ch: string): boolean {
    return isWordStart(ch) || ch === "." || ch === "_" || ch === "-";
}

/** Tokenize a string into lower-cased domain words (> 2 chars, excluding stop words) for lexical relevance fallback. */
export function tokenizeForRelevance(text: string): Set<string> {
    const lower = text.toLowerCase();
    const out = new Set<string>();
    let token = "";
    for (const ch of lower) {
        if (token.length === 0) {
            if (isWordStart(ch)) token = ch;
        } else if (isWordCont(ch)) {
            token += ch;
        } else {
            if (token.length > 2 && !RELEVANCE_STOP_WORDS.has(token)) out.add(token);
            token = "";
        }
    }
    if (token.length > 2 && !RELEVANCE_STOP_WORDS.has(token)) out.add(token);
    return out;
}

/**
 * Lexical overlap score in [0, 1] measuring how much of `query` matches `candidate`.
 * Returns 0 when either side has no informative tokens.
 */
export function lexicalRelevanceScore(query: string, candidate: string): number {
    const qTokens = tokenizeForRelevance(query);
    if (qTokens.size === 0) return 0;
    const cTokens = tokenizeForRelevance(candidate);
    if (cTokens.size === 0) return 0;
    let hits = 0;
    for (const token of qTokens) {
        if (cTokens.has(token)) hits += 1;
    }
    return hits / qTokens.size;
}
