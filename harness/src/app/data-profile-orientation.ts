/**
 * The orientation of a stored profile: the bounded text that tells an agent what data it holds. The planner and the seed
 * of a step get it with no call. `inspect_data_profile` gives the full record.
 *
 * The text gives the accounting first, thus no cut removes it. Then come the words of the profiler, and one entry for
 * each item with its path, because a step opens a file by its path. The text tries smaller limits for the prose until it
 * fits its bound. Only when the smallest limits do not fit, items go from the end, and the text says how many.
 *
 * A stored path is relative to the root of its owner. An agent resolves a relative path against its own working
 * directory, thus each path takes its absolute form here.
 */

import {
    WITHHELD_SUMMARY,
    type DataProfileFacts,
    type DataProfileItem,
    type DataProfileOrganism,
    type DataProfileResult,
    type DataProfileVariation,
    type WithheldReason,
} from "../contracts/data-profile.js";
import { collapseWhitespace } from "../lib/text.js";
import { PROJECT_ROOT, toIndexRootFilePath } from "../workspace/read-access.js";
import { profileStaleReasons } from "./profile-staleness.js";
import type { ProfiledIndexRoot } from "./session-profiles.js";

/** The bound of the text. It holds the items of a full submission with short descriptions. */
export const DATA_PROFILE_ORIENTATION_MAX_CHARS = 6000;

/** The limits of the prose, in characters, and of the listed values. Zero leaves the part out. */
type Limits = {
    readonly summary: number;
    readonly description: number;
    readonly warning: number;
    readonly columns: number;
    readonly values: number;
};

/** The limits that keep each item on its line. Past them, whole items go. */
const SMALLEST: Limits = { summary: 160, description: 0, warning: 80, columns: 0, values: 2 };

/** From the widest to the smallest. The first one that fits the bound is used. */
const LIMITS: readonly Limits[] = [
    { summary: 1500, description: 1000, warning: 600, columns: 300, values: 8 },
    { summary: 900, description: 400, warning: 300, columns: 200, values: 6 },
    { summary: 500, description: 200, warning: 200, columns: 120, values: 4 },
    { summary: 240, description: 90, warning: 120, columns: 0, values: 3 },
    SMALLEST,
];

const MAX_VALUE_CHARS = 24;

/** Stated whenever the bound cost the text something. */
const ELISION_MARKER = "… trimmed to fit";

/** Clamp to `max` characters, and mark a cut with an ellipsis. */
function clamp(text: string, max: number): string {
    if (text.length <= max) return text;
    return max <= 1 ? "" : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** One line of at most `max` characters. The prose of an agent can hold line breaks. */
function clip(text: string, max: number): string {
    return clamp(collapseWhitespace(text), max);
}

function accountingLine({ partition }: DataProfileResult): string {
    const { keptFiles, unclassifiedFiles, quarantine, scanTruncated } = partition;
    const partial = scanTruncated ? " · SCAN INCOMPLETE, counts cover part of the tree" : "";
    return `Files: ${keptFiles} · ${unclassifiedFiles} unclassified · ${quarantine.count} quarantined${partial}`;
}

function organismLine(organism: DataProfileOrganism | null): string {
    if (organism === null) return "Organism: nothing in the data names it";
    const { scientificName, taxonId, confidence, notes } = organism;
    const doubt = confidence === "high" ? "" : ` [${confidence} confidence${notes === undefined ? "" : `: ${clip(notes, 200)}`}]`;
    return `Organism: ${clip(scientificName, 80)} (taxon ${taxonId})${doubt}`;
}

function valuesText({ distinct, sample }: { readonly distinct: number; readonly sample: readonly string[] }, shown: number): string {
    const listed = sample.slice(0, shown).map((value) => clip(value, MAX_VALUE_CHARS));
    return `${distinct} ${distinct === 1 ? "value" : "values"} (${listed.join(", ")}${distinct > listed.length ? ", …" : ""})`;
}

/** The column names that the host read in the header of a table. */
function columnsOf({ header }: DataProfileFacts): string | undefined {
    const columns = header?.fields["columns"];
    return typeof columns === "string" && columns !== "" ? columns : undefined;
}

const WITHHELD_ITEMS: Readonly<Record<WithheldReason, string>> = {
    protected_files: "protected, its name only",
    not_listed: "not in the drive any more, its name only",
};

function itemLines(item: DataProfileItem, withheld: WithheldReason | undefined, rootPath: (path: string) => string, limits: Limits): string[] {
    const { facts, note, target } = item;
    const pattern = target.kind === "unclassified" ? "Unclassified" : facts.pattern.split(" | ").map(rootPath).join(" | ");
    const formats = facts.formats.map(({ format, count }) => (facts.formats.length === 1 ? format : `${format} ${count}`)).slice(0, 3);
    const traits = [facts.members > 1 ? `${facts.members} files` : undefined, ...formats, note?.kind].filter((trait) => trait !== undefined);
    const said = withheld !== undefined ? WITHHELD_ITEMS[withheld] : note === null ? "no description yet" : clip(note.description, limits.description);
    const name = target.kind === "group" ? `${clip(target.name, 60)}: ` : "";
    const lines = [`- ${name}${pattern} (${traits.join(", ")})${said === "" ? "" : ` — ${said}`}`];

    const columns = columnsOf(facts);
    if (columns !== undefined && limits.columns > 0) lines.push(`  columns: ${clip(columns, limits.columns)}`);
    const slots = facts.slots.map((slot) => valuesText(slot, limits.values));
    if (slots.length > 0) lines.push(`  varies in the ${facts.slots.every((slot) => slot.location === "name") ? "names" : "paths"}: ${slots.join(" · ")}`);
    if (facts.companions !== null && facts.companions.incompleteMembers > 0) {
        const { expected, incompleteMembers, incompleteSample } = facts.companions;
        const [first] = incompleteSample;
        lines.push(
            `  no ${expected.join(" or ")} for ${incompleteMembers} of ${facts.members}${first === undefined ? "" : `, for example ${rootPath(first.path)}`}`,
        );
    }
    if (note?.watchOut !== undefined) lines.push(`  watch out: ${clip(note.watchOut, limits.warning)}`);
    return lines;
}

function variationLine({ name, seenIn }: DataProfileVariation, rootPath: (path: string) => string, limits: Limits): string {
    const places = seenIn.map((place) => {
        if (place.kind === "name") return `${valuesText(place.values, limits.values)} in the file names`;
        const at = `column ${place.column} of ${rootPath(place.path)}`;
        if (place.values === null) return at;
        return `${valuesText(place.values, limits.values)} in ${place.values.wholeFile ? "" : "the first rows of "}${at}`;
    });
    return `- ${clip(name, 60)}: ${places.join("; ")}`;
}

/** A stored result as the reader gets it, and what it does not hold. */
type ReadResult = Pick<ProfiledIndexRoot, "withheld" | "withheldItems"> & { readonly result: DataProfileResult };

/** The text of a profile within `limits`, with the first `shown` items. */
function render({ result, withheld, withheldItems }: ReadResult, rootPath: (path: string) => string, limits: Limits, shown: number): string {
    const { overview, items } = result;
    const dropped = items.length - shown;
    return [
        accountingLine(result),
        ...(overview === null
            ? [withheld === null ? "No agent described these files yet." : WITHHELD_SUMMARY]
            : [`Summary: ${clip(overview.summary, limits.summary)}`, organismLine(overview.organism)]),
        ...(items.length === 0 ? [] : [`Items (${items.length}):`]),
        ...items.slice(0, shown).flatMap((item) => itemLines(item, withheldItems.get(item.id), rootPath, limits)),
        ...(dropped > 0 ? [`…and ${dropped} more ${dropped === 1 ? "item" : "items"}`] : []),
        ...(overview === null || overview.varies.length === 0
            ? []
            : ["Varies:", ...overview.varies.map((variation) => variationLine(variation, rootPath, limits))]),
    ].join("\n");
}

/** The text of a profile of at most `maxChars` characters. */
function projectProfile(read: ReadResult, rootPath: (path: string) => string, maxChars: number): string {
    for (const [index, limits] of LIMITS.entries()) {
        const text = render(read, rootPath, limits, read.result.items.length);
        const marked = index === 0 ? text : `${text}\n${ELISION_MARKER}`;
        if (marked.length <= maxChars) return marked;
    }
    const room = maxChars - ELISION_MARKER.length - 1;
    // Each step renders again, and an item is one line of the smallest limits, thus the bound of the submission bounds the loop.
    for (let shown = read.result.items.length - 1; shown >= 0; shown--) {
        const text = render(read, rootPath, SMALLEST, shown);
        if (text.length <= room) return `${text}\n${ELISION_MARKER}`;
    }
    return clamp(render(read, rootPath, SMALLEST, 0), maxChars);
}

/** The cost of lines once joined. */
function costOf(block: readonly string[]): number {
    return block.reduce((sum, line) => sum + line.length, 0) + Math.max(0, block.length - 1);
}

/** A headed list with as many entries as the bound holds. The head states the true total. */
function listSection(label: string, total: number, entries: readonly string[], budget: number): readonly string[] {
    for (let shown = entries.length; shown > 0; shown--) {
        const head = shown < total ? `${label} (${shown} of ${total}):` : `${label} (${total}):`;
        const block = [head, ...entries.slice(0, shown)];
        if (costOf(block) <= budget) return block;
    }
    return [];
}

/**
 * How many index roots an orientation projects within its one bound, the first ones of the view that hold a profile. A
 * reader reads the full result of these index roots only.
 */
export const MAX_PROJECTED_INDEX_ROOTS = 4;

/** The share of the bound that the names of the index roots past {@link MAX_PROJECTED_INDEX_ROOTS} can take. */
const PAST_INDEX_ROOTS_SHARE = 0.25;

const PAST_INDEX_ROOTS = "Other profiled index roots, by id and file count";

const PROVISIONAL = "PROVISIONAL";

/**
 * Whether the full profile gives a reader nothing past `orientation`. Each cut of this module leaves an ellipsis, an index
 * root past the bound stands in a list of its own, and a provisional profile can have a newer one.
 */
export function isWholeOrientation(orientation: string): boolean {
    return !["…", PAST_INDEX_ROOTS, PROVISIONAL].some((mark) => orientation.includes(mark));
}

/** The ceiling of the head line of one index root: its path, its name, and why its profile can be old. */
const MAX_INDEX_ROOT_HEAD_CHARS = 320;

/** An index root whose profile an orientation projects. An index root past the bound of the read has no result, only its file count. */
export type OrientedIndexRoot = Pick<
    ProfiledIndexRoot,
    "indexRootId" | "name" | "status" | "error" | "hasResult" | "result" | "withheld" | "withheldItems" | "fileCount"
>;

function indexRootHead(indexRoot: OrientedIndexRoot): string {
    const head = `Index root ${PROJECT_ROOT}/${indexRoot.indexRootId} ${JSON.stringify(indexRoot.name)}`;
    const reasons = profileStaleReasons(indexRoot);
    return clip(reasons.length > 0 ? `${head} — ${PROVISIONAL}: ${reasons.join("; ")}` : head, MAX_INDEX_ROOT_HEAD_CHARS);
}

function fileCountText(count: number | null): string {
    return count === null ? "file count unknown" : `${count} ${count === 1 ? "file" : "files"}`;
}

/**
 * Project the profiles of the index roots of a view into one orientation of at most `maxChars` characters, or
 * `undefined` when no index root holds a profile. The first {@link MAX_PROJECTED_INDEX_ROOTS} index roots that hold a
 * result are projected apart, in the order of the view, each under its path, its name, and the reason that its profile
 * can be old. Each other profiled index root is named by its id and its file count, on a reserved share of the bound.
 */
export function buildIndexRootProfilesOrientation(
    indexRoots: readonly OrientedIndexRoot[],
    maxChars: number = DATA_PROFILE_ORIENTATION_MAX_CHARS,
): string | undefined {
    const profiled = indexRoots.filter((indexRoot) => indexRoot.hasResult);
    const projected = profiled.filter((indexRoot) => indexRoot.result !== null).slice(0, MAX_PROJECTED_INDEX_ROOTS);
    const projectedIds = new Set(projected.map((indexRoot) => indexRoot.indexRootId));
    const past = profiled.filter((indexRoot) => !projectedIds.has(indexRoot.indexRootId));
    if (profiled.length === 0) return undefined;

    const tail =
        past.length === 0
            ? []
            : listSection(
                  PAST_INDEX_ROOTS,
                  past.length,
                  past.map((indexRoot) => `- ${indexRoot.indexRootId}: ${fileCountText(indexRoot.fileCount)}`),
                  projected.length === 0 ? maxChars : Math.floor(maxChars * PAST_INDEX_ROOTS_SHARE),
              );
    const tailCost = tail.length === 0 ? 0 : costOf(tail) + 2;

    const blocks: string[] = [];
    let used = 0;
    for (const [index, indexRoot] of projected.entries()) {
        const separator = blocks.length > 0 ? 2 : 0;
        const left = projected.length - index;
        const room = Math.floor((maxChars - tailCost - used - separator - 2 * (left - 1)) / left);
        const head = clamp(indexRootHead(indexRoot), room);
        const bodyRoom = room - head.length - 1;
        const block =
            bodyRoom > 0 && indexRoot.result !== null
                ? `${head}\n${projectProfile({ ...indexRoot, result: indexRoot.result }, (path) => toIndexRootFilePath(indexRoot.indexRootId, path), bodyRoom)}`
                : head;
        if (block.length === 0) continue;
        blocks.push(block);
        used += separator + block.length;
    }
    return [...blocks, ...(tail.length > 0 ? [tail.join("\n")] : [])].join("\n\n");
}
