/**
 * Deterministic renderers for turn injection (`memory-card` and `memory-delta`)
 * and frozen report-session seeds.
 */

import { collapseWhitespace, cutText } from "../lib/text.js";
import { goalChainOf, isDuplicateEntry, runIdOfEntry } from "./derive.js";
import type { EvidenceView, MemoryContextRecord, MemoryEntryWithState, UserPreference } from "./port.js";

/** Maximum character budget of one fresh `memory-card` context record. */
export const MEMORY_CARD_MAX_CHARS = 8_000;

/** Maximum character budget of one incremental `memory-delta` context record. */
export const MEMORY_DELTA_MAX_CHARS = 6_000;

/** Maximum character budget of a frozen report-session memory seed (retained across compaction). */
export const REPORT_MEMORY_SEED_MAX_CHARS = 12_000;

/** Maximum unseen external entries rendered in one delta turn. */
export const MEMORY_DELTA_MAX_ENTRIES = 20;

/** Maximum older unseen entries recalled inline in one turn. */
export const MEMORY_TURN_RECALL_LIMIT = 3;

const MAX_LINE_TEXT_CHARS = 240;

/**
 * Of 391 findings of real runs, 94 % fit in this limit and 6 % fit in 240. A line cut before its list of genes made an agent
 * guess the list. Only a delta and a report seed hold findings, and their budgets bound them.
 */
const MAX_FINDING_LINE_CHARS = 800;
const MAX_CARD_PREFERENCES = 20;
/** One more than a card shows, thus the card knows that there are older ones. */
export const CARD_PREFERENCES_READ = MAX_CARD_PREFERENCES + 1;
const MAX_CARD_CONSTRAINTS_DECISIONS = 30;
/** An analysis has one goal as a rule. The limit keeps the room for the rules of the person. */
const MAX_CARD_GOALS = 3;

function clampLine(text: string, rest?: string, limit = MAX_LINE_TEXT_CHARS): string {
    return cutText(collapseWhitespace(text), limit, rest);
}

function formatEntryLine(entry: MemoryEntryWithState): string {
    const runId = runIdOfEntry(entry);
    const runTag = runId === undefined ? "" : `, run ${runId.slice(0, 8)}`;
    const verdictTag = entry.type === "finding" && entry.verdict !== undefined ? `, ${entry.verdict}` : "";
    const confTag = entry.type === "finding" ? `, ${entry.confidence}` : "";
    const tag = `${entry.type} ${entry.id}${runTag}${verdictTag}${confTag}`;
    const body = entry.title !== undefined && entry.title.trim().length > 0 ? `${entry.title.trim()}: ${entry.text}` : entry.text;
    const stateLinks = entry.links
        .filter(
            (link) =>
                link.relation === "supersedes" ||
                link.relation === "refines" ||
                link.relation === "refutes" ||
                link.relation === "drops" ||
                link.relation === "answers",
        )
        .map((link) => `${link.relation} ${link.target}`);
    const suffix = stateLinks.length > 0 ? ` (${stateLinks.join(", ")})` : "";
    return `- [${tag}] ${clampLine(body, `read the ${entry.type} for the rest`, entry.type === "finding" ? MAX_FINDING_LINE_CHARS : MAX_LINE_TEXT_CHARS)}${suffix}`;
}

function formatGoalLine(entry: MemoryEntryWithState, allEntries: readonly MemoryEntryWithState[]): string {
    const chain = goalChainOf(entry, allEntries);
    const line = (goal: string): string => clampLine(goal, "read the goal for the rest");
    const text = chain.refined ? `${line(chain.rootText)} — now: ${line(chain.currentText)}` : line(chain.currentText);
    return `- [goal ${entry.id}] ${text}`;
}

export const CARD_PREFERENCES_HEADING = "Your preferences:";

/**
 * Remove the `Your preferences:` block from a stored `memory-card` when the live
 * session's organization no longer matches the card's `memoryOrgId`.
 */
export function stripPreferencesFromCard(cardText: string): string {
    const lines = cardText.split("\n");
    const out: string[] = [];
    let skipping = false;
    for (const line of lines) {
        if (line === CARD_PREFERENCES_HEADING) {
            skipping = true;
            continue;
        }
        if (skipping) {
            if (line.startsWith("- ")) continue;
            skipping = false;
        }
        out.push(line);
    }
    return out.join("\n");
}

/** The line of a card that has no room for each entry. The strip of the preferences reads it as one of their lines. */
const LEFT_OUT_LINE = "- (Older entries are not here, recall_memory gives them.)";

/** The lines of the newest active preferences, the oldest of them first, below their heading. */
function preferenceLines(preferences: readonly UserPreference[], leftOut: string): string[] {
    const active = preferences.filter((preference) => preference.active);
    if (active.length === 0) return [];
    const lines = active.slice(-MAX_CARD_PREFERENCES).map(({ text }) => `- ${clampLine(text)}`);
    return [CARD_PREFERENCES_HEADING, ...(active.length > lines.length ? [leftOut] : []), ...lines];
}

/**
 * Render the card of a report thread: the preferences of the person, and no entry of the analysis. `null` when there
 * is no active preference.
 */
export function renderPreferencesCard(preferences: readonly UserPreference[], orgId: string): MemoryContextRecord | null {
    // The report agent has no `recall_memory`.
    const lines = preferenceLines(preferences, "- (Older entries are not here.)");
    if (lines.length === 0) return null;
    return { kind: "memory-card", text: ["[Preferences from earlier chats]", ...lines].join("\n"), cursor: 0, seenEntryIds: [], orgId };
}

/**
 * Render the fresh card injected on the first turn of a chat and immediately after
 * an observation compaction marker. Holds preferences, adopted goal chain, and
 * active constraints and decisions — never findings.
 */
export function renderMemoryCard(args: {
    readonly entries: readonly MemoryEntryWithState[];
    readonly preferences: readonly UserPreference[];
    readonly orgId?: string;
}): MemoryContextRecord {
    const { entries, preferences, orgId } = args;
    const latestSeq = entries.reduce((max, item) => Math.max(max, item.seq), 0);
    const seenEntryIds: string[] = [];

    const lines: string[] = ["[Analysis memory]"];
    let length = lines[0]?.length ?? 0;

    const push = (line: string): void => {
        lines.push(line);
        length += line.length + 1;
    };

    // The newest entry is the one that the person said last, thus a full card leaves out the oldest, and it says so.
    const pushNewest = (heading: string, shown: readonly MemoryEntryWithState[], lineOf: (entry: MemoryEntryWithState) => string, most: number): void => {
        if (shown.length === 0) return;
        push(heading);
        let room = MEMORY_CARD_MAX_CHARS - length - LEFT_OUT_LINE.length - 1;
        const kept: { readonly id: string; readonly line: string }[] = [];
        for (const entry of shown.slice(-most).reverse()) {
            const line = lineOf(entry);
            if (line.length + 1 > room) break;
            room -= line.length + 1;
            kept.unshift({ id: entry.id, line });
        }
        if (shown.length > kept.length) push(LEFT_OUT_LINE);
        for (const { id, line } of kept) {
            push(line);
            seenEntryIds.push(id);
        }
    };

    for (const line of preferenceLines(preferences, LEFT_OUT_LINE)) push(line);

    const activeGoals = entries.filter((entry) => entry.type === "goal" && entry.state === "active" && entry.confidence !== "low");
    if (activeGoals.length === 0) push("No adopted goal yet.");
    pushNewest("Adopted goal:", activeGoals, (goal) => formatGoalLine(goal, entries), MAX_CARD_GOALS);

    const activeRules = entries.filter(
        (entry) =>
            (entry.type === "constraint" || entry.type === "decision") && entry.state === "active" && entry.confidence !== "low" && !isDuplicateEntry(entry),
    );
    pushNewest("Constraints and decisions:", activeRules, formatEntryLine, MAX_CARD_CONSTRAINTS_DECISIONS);

    const record: { kind: "memory-card"; text: string; cursor: number; seenEntryIds: string[]; orgId?: string } = {
        kind: "memory-card",
        text: lines.join("\n"),
        cursor: latestSeq,
        seenEntryIds,
    };
    if (orgId !== undefined && orgId.trim().length > 0) {
        record.orgId = orgId.trim();
    }
    return record;
}

/**
 * Render the incremental delta for a non-fresh turn: unseen entries after `cursor`
 * authored outside `chatId` (excluding low confidence, caveats, and duplicates),
 * plus up to 3 relevant older entries not already seen in the current view.
 *
 * Returns `null` when both delta and recall are empty so nothing is appended.
 * When unseen entries exceed `MEMORY_DELTA_MAX_CHARS` or `MEMORY_DELTA_MAX_ENTRIES`,
 * `cursor` advances only to the `seq` of the last included entry.
 */
export function renderMemoryDelta(args: {
    readonly entries: readonly MemoryEntryWithState[];
    readonly chatId: string;
    readonly cursor: number;
    readonly seenEntryIds: readonly string[];
    readonly recalled: readonly MemoryEntryWithState[];
}): MemoryContextRecord | null {
    const { entries, chatId, cursor, seenEntryIds, recalled } = args;
    const seenSet = new Set(seenEntryIds);

    const externalUnseen = entries
        .filter(
            (entry) =>
                entry.seq > cursor && entry.author.chatId !== chatId && entry.confidence !== "low" && entry.type !== "caveat" && !isDuplicateEntry(entry),
        )
        .sort((a, b) => a.seq - b.seq);

    const unseenIds = new Set(externalUnseen.map((entry) => entry.id));
    const recallCandidates = recalled
        .filter(
            (entry) => !seenSet.has(entry.id) && !unseenIds.has(entry.id) && entry.confidence !== "low" && entry.type !== "caveat" && !isDuplicateEntry(entry),
        )
        .slice(0, MEMORY_TURN_RECALL_LIMIT);

    if (externalUnseen.length === 0 && recallCandidates.length === 0) return null;

    const lines: string[] = [];
    let length = 0;
    const addedSeenIds: string[] = [];
    let nextCursor = cursor;
    let truncatedExternal = false;

    const tryPush = (line: string): boolean => {
        const added = line.length + (lines.length === 0 ? 0 : 1);
        if (length + added > MEMORY_DELTA_MAX_CHARS) return false;
        lines.push(line);
        length += added;
        return true;
    };

    if (externalUnseen.length > 0) {
        tryPush("[New in analysis memory]");
        let included = 0;
        for (const item of externalUnseen) {
            if (included >= MEMORY_DELTA_MAX_ENTRIES) {
                truncatedExternal = true;
                break;
            }
            const line = formatEntryLine(item);
            if (!tryPush(line)) {
                // Guarantee forward progress even if one single line somehow exceeded remaining budget.
                if (included === 0) {
                    const remaining = Math.max(80, MEMORY_DELTA_MAX_CHARS - length - 1);
                    lines.push(cutText(line, remaining, `read the ${item.type} for the rest`));
                    length = lines.join("\n").length;
                    addedSeenIds.push(item.id);
                    nextCursor = item.seq;
                }
                truncatedExternal = true;
                break;
            }
            addedSeenIds.push(item.id);
            nextCursor = item.seq;
            included += 1;
        }
    }

    if (!truncatedExternal && recallCandidates.length > 0) {
        const header = lines.length === 0 ? "[Recalled from analysis memory]" : "Relevant from memory:";
        const startLen = lines.length;
        if (tryPush(header)) {
            let recalledIncluded = 0;
            for (const item of recallCandidates) {
                if (!tryPush(formatEntryLine(item))) break;
                addedSeenIds.push(item.id);
                recalledIncluded += 1;
            }
            if (recalledIncluded === 0) lines.length = startLen;
        }
    }

    // If all external entries fit (or there were none, only recall), advance cursor to the max seq
    // so subsequent turns do not re-scan entries already skipped (same-chat, low, caveats).
    if (!truncatedExternal) {
        const latestSeq = entries.reduce((max, item) => Math.max(max, item.seq), cursor);
        nextCursor = Math.max(nextCursor, latestSeq);
    }

    if (lines.length === 0) return null;

    return {
        kind: "memory-delta",
        text: lines.join("\n"),
        cursor: nextCursor,
        seenEntryIds: addedSeenIds,
    };
}

/**
 * Render a frozen Markdown snapshot of analysis memory for a report-session seed
 * directly from a complete `EvidenceView` and active constraint/decision entries
 * so no 50-entry recall cutoff can drop goals, confirmed findings, or contested pairs.
 */
export function renderReportMemorySeedFromView(evidence: EvidenceView, rules: readonly MemoryEntryWithState[]): string {
    const header = "# Analysis Memory\n\n";
    const blocks: string[] = [];
    let used = header.length;

    const pushSection = (heading: string, lines: readonly string[], omittedLabel?: string): void => {
        if (lines.length === 0) return;
        const prefix = (blocks.length > 0 ? "\n\n" : "") + `## ${heading}\n\n`;
        const reserveForNote = omittedLabel === undefined ? 0 : 80;
        if (used + prefix.length + 1 > REPORT_MEMORY_SEED_MAX_CHARS) return;

        const kept: string[] = [];
        let sectionLen = prefix.length;
        let omitted = 0;
        for (let idx = 0; idx < lines.length; idx += 1) {
            const line = lines[idx];
            if (line === undefined) continue;
            const added = (kept.length > 0 ? 1 : 0) + line.length;
            const moreRemaining = idx < lines.length - 1;
            const headroom = moreRemaining ? reserveForNote : 0;
            if (used + sectionLen + added + headroom > REPORT_MEMORY_SEED_MAX_CHARS) {
                omitted = lines.length - idx;
                break;
            }
            kept.push(line);
            sectionLen += added;
        }
        if (kept.length === 0) return;
        if (omitted > 0 && omittedLabel !== undefined) {
            const note = `- ... (+${omitted} older ${omittedLabel} omitted; call recall_memory to inspect)`;
            if (used + sectionLen + 1 + note.length <= REPORT_MEMORY_SEED_MAX_CHARS) {
                kept.push(note);
                sectionLen += 1 + note.length;
            }
        }
        blocks.push(`## ${heading}\n\n${kept.join("\n")}`);
        used += sectionLen;
    };

    const activeGoals = evidence.goals.filter((g) => g.state === "active");
    pushSection(
        "Goal",
        activeGoals.map((g) => (g.refined ? `- ${clampLine(g.rootText)} — now: ${clampLine(g.currentText)}` : `- ${clampLine(g.currentText)}`)),
    );

    const activeRules = rules.filter(
        (entry) =>
            (entry.type === "constraint" || entry.type === "decision") && entry.state === "active" && entry.confidence !== "low" && !isDuplicateEntry(entry),
    );
    pushSection("Constraints and Decisions", activeRules.slice().reverse().map(formatEntryLine), "rules");

    pushSection(
        "Contested",
        evidence.contestedPairs
            .slice()
            .reverse()
            .map((pair) => `- ${clampLine(pair.target.text)} — challenged by: ${pair.challengers.map((c) => clampLine(c.text, undefined, 120)).join("; ")}`),
        "contested pairs",
    );

    pushSection("Confirmed Findings", evidence.confirmedFindings.slice().reverse().map(formatEntryLine), "findings");

    if (blocks.length === 0) return "";
    return `${header}${blocks.join("\n\n")}\n`;
}
