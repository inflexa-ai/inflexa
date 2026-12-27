/**
 * The files of the targets that an agent names (file-notes spec), for a profile and for the outputs of a step.
 *
 * An agent selects sets, slot values, and paths of a scan. This module computes which files each target holds, and it
 * gives each target back in terms that outlive the scan. It is pure: it returns each fault as a text for the agent, and
 * the caller decides if a fault refuses the submission.
 */

import type { DataProfileFacts, DataProfileHeader, DataProfileMembers, DataProfileSlot } from "../contracts/data-profile.js";
import type { FileNote, NoteTarget } from "../contracts/file-notes.js";
import { assessCompleteness, fileCountOf } from "../input-scan/companions.js";
import type { SetMenu } from "../input-scan/menu.js";
import type { DetectedSet, DetectedSets, MemberFile } from "../input-scan/set-types.js";
import { MAX_SLOT_SAMPLE_VALUES } from "../input-scan/tuning.js";
import { presentAt } from "../lib/present.js";
import { freeKey, slugify } from "../lib/slug.js";
import type { Note } from "../schemas/file-notes.js";

/** The id of the item of the files that no note covers. */
export const UNCLASSIFIED_ID = "unclassified";

/** The most unclassified files that a stored item names, because each reader of a profile loads the row. */
export const MAX_STORED_PATHS = 1000;

/**
 * How many times the targets of a submission can select each file of the scan, on average. A correct submission selects a
 * file one time, and the bound keeps the cost of a wrong one in proportion to the scan.
 */
const MAX_SELECTIONS_PER_FILE = 4;

/** The selections that a small scan always permits. */
const MIN_SELECTION_BOUND = 1_000;

/** The most values or paths that one fault names. */
const MAX_NAMED = 10;

/** A target with its note, or with none when the host lists files that no agent described. */
export type NotedTarget = { readonly target: NoteTarget; readonly note: FileNote | null };

/** One file of a scan, with its place in its set. */
export type ScanMember = { readonly file: MemberFile; readonly set?: { readonly of: DetectedSet; readonly index: number } };

export type ResolvedTarget = {
    readonly id: string;
    readonly target:
        | { readonly kind: "file" | "dataset"; readonly path: string }
        | { readonly kind: "group"; readonly name: string; readonly members: DataProfileMembers[] };
    readonly note: FileNote | null;
    readonly members: readonly ScanMember[];
    readonly pattern: string;
    /** The group or the dataset that holds this file, or `null`. */
    readonly within: string | null;
};

export type ResolvedTargets = {
    /** Groups and datasets first, then single files. A target that holds no file is absent. */
    readonly targets: readonly ResolvedTarget[];
    readonly errors: readonly string[];
    /** The files that more than one group or dataset names. */
    readonly contested: readonly string[];
};

/** The target and the note of an entry of a submission. The title is words of the agent, thus it goes into the note. */
export function notedTargetOf({ target, ...words }: Note): NotedTarget {
    if (target.kind === "group") return { target, note: words };
    const { title, ...named } = target;
    return { target: named, note: { title, ...words } };
}

/** The inverse of {@link notedTargetOf}. A note with no title gives an entry that the form refuses until it has one. */
export function noteFormOf({ target, note }: NotedTarget): unknown {
    if (target.kind === "group" || note === null) return { target, ...note };
    const { title, ...words } = note;
    return { target: { ...target, title }, ...words };
}

/** Each kept file of a scan by path. A companion file is a part of its data file. */
export function scanMembers(detected: DetectedSets): Map<string, ScanMember> {
    const members = new Map<string, ScanMember>();
    for (const set of detected.sets) for (const [index, file] of set.members.entries()) members.set(file.path, { file, set: { of: set, index } });
    for (const file of detected.leftoverMembers) members.set(file.path, { file });
    return members;
}

function named(values: readonly string[]): string {
    const more = values.length - MAX_NAMED;
    return `${values.slice(0, MAX_NAMED).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** The files that one part of a group selects, with their count before a member is made of them. */
type Selection = { readonly stored: DataProfileMembers; readonly pattern: string; readonly count: number; readonly members: () => readonly ScanMember[] };

/** The scan as the targets look into it. */
type Lookup = {
    readonly sets: ReadonlyMap<string, DetectedSet>;
    readonly members: ReadonlyMap<string, ScanMember>;
    /** The positions of the members of a set by the value of one of its slots. */
    readonly positionsOf: (slotId: string) => ReadonlyMap<string, readonly number[]>;
};

function lookupOf(detected: DetectedSets, menu: SetMenu): Lookup {
    const bySlot = new Map<string, ReadonlyMap<string, readonly number[]>>();
    return {
        sets: new Map(menu.sets.map((set) => [set.id, set])),
        members: scanMembers(detected),
        positionsOf: (slotId) => {
            const known = bySlot.get(slotId);
            if (known !== undefined) return known;
            const positions = new Map<string, number[]>();
            for (const [position, value] of (detected.memberSlotValues.get(slotId) ?? []).entries()) {
                const held = positions.get(value);
                if (held === undefined) positions.set(value, [position]);
                else held.push(position);
            }
            bySlot.set(slotId, positions);
            return positions;
        },
    };
}

type GroupTarget = Extract<NoteTarget, { kind: "group" }>;

function selectFiles({ sets, members, positionsOf }: Lookup, group: string, selected: GroupTarget["members"][number], errors: string[]): Selection | undefined {
    if (selected.kind === "paths") {
        const paths = [...new Set(selected.paths)];
        const found = paths.flatMap((path) => members.get(path) ?? []);
        const missing = paths.filter((path) => !members.has(path));
        if (missing.length > 0)
            errors.push(`group "${group}": the scan holds no file at ${named(missing)}. An index or checksum file is a part of its data file.`);
        return {
            stored: { kind: "paths", paths: found.map((member) => member.file.path) },
            pattern: pathsPattern(found),
            count: found.length,
            members: () => found,
        };
    }
    const set = sets.get(selected.setId);
    if (set === undefined) {
        errors.push(`group "${group}": no set "${selected.setId}" is on the menu.`);
        return undefined;
    }
    const pattern = set.pathTemplate;
    const memberAt = (index: number): ScanMember => ({ file: presentAt(set.members, index, "the member of a set"), set: { of: set, index } });
    if (selected.kind === "set") {
        return {
            stored: { kind: "template", template: pattern },
            pattern,
            count: set.members.length,
            members: () => set.members.map((_, index) => memberAt(index)),
        };
    }

    const slotIndex = set.slots.findIndex((slot) => slot.id === selected.slotId);
    if (slotIndex < 0) {
        errors.push(`group "${group}": ${set.id} has no slot "${selected.slotId}". Its slots: ${named(set.slots.map((slot) => slot.id)) || "none"}.`);
        return undefined;
    }
    const positions = positionsOf(selected.slotId);
    const values = [...new Set(selected.values)];
    const absent = values.filter((value) => !positions.has(value));
    if (absent.length > 0) errors.push(`group "${group}": ${selected.slotId} never takes ${named(absent)}. Its values: ${named([...positions.keys()])}.`);
    const known = values.filter((value) => positions.has(value));
    const held = known.map((value) => positions.get(value) ?? []);
    return {
        stored: { kind: "slot", template: pattern, slotIndex, values: known },
        pattern,
        count: held.reduce((sum, part) => sum + part.length, 0),
        members: () =>
            held
                .flat()
                .sort((a, b) => a - b)
                .map(memberAt),
    };
}

/** One path, or the folder that the paths share. */
function pathsPattern(members: readonly ScanMember[]): string {
    const paths = members.map((member) => member.file.path);
    const [first] = paths;
    if (first === undefined || paths.length === 1) return first ?? "";
    let shared = first.split("/").slice(0, -1);
    for (const path of paths) {
        const segments = path.split("/");
        const end = shared.findIndex((segment, index) => segments[index] !== segment);
        if (end >= 0) shared = shared.slice(0, end);
    }
    return `${shared.length === 0 ? "" : `${shared.join("/")}/`}…`;
}

type Holder = Omit<ResolvedTarget, "within">;

export type ResolveOptions = {
    /** True when no agent can repair the submission: a file that two targets hold leaves both. Else the first keeps it, and the fault names it. */
    readonly final: boolean;
    /** The files that the earlier profile left out. No group takes one, and it can have a note of its own. */
    readonly leftOut: ReadonlySet<string>;
};

/** Resolve the targets of a submission. */
export function resolveTargets(entries: readonly NotedTarget[], detected: DetectedSets, menu: SetMenu, options: ResolveOptions): ResolvedTargets {
    const errors: string[] = [];
    const lookup = lookupOf(detected, menu);
    const { members } = lookup;
    const groupKeys = new Set<string>();
    const holders: Holder[] = [];
    const files: Holder[] = [];
    let selections = 0;
    const bound = Math.max(members.size * MAX_SELECTIONS_PER_FILE, MIN_SELECTION_BOUND);

    /** A note on one member of the scan. A group can hold that member too. */
    const addSingle = (member: ScanMember, note: FileNote | null): void => {
        const { path, dataset } = member.file;
        const kind = dataset === undefined ? "file" : "dataset";
        if (files.some((file) => file.members[0] === member)) errors.push(`${kind}: two notes speak about ${path}.`);
        else files.push({ id: dataset === undefined ? path : `dataset/${path}`, target: { kind, path }, note, members: [member], pattern: path });
    };

    for (const { target, note } of entries) {
        if (selections > bound) break;
        switch (target.kind) {
            case "file": {
                const member = members.get(target.path);
                if (member === undefined) errors.push(`file: the scan holds no file at ${target.path}. An index or checksum file is a part of its data file.`);
                else addSingle(member, note);
                break;
            }
            case "dataset": {
                const path = target.path.endsWith("/") ? target.path.slice(0, -1) : target.path;
                const found = members.get(path);
                if (found?.file.dataset !== undefined) {
                    addSingle(found, note);
                    break;
                }
                const id = `dataset/${path}`;
                const held = [...members.values()].filter((member) => member.file.path.startsWith(`${path}/`));
                selections += held.length;
                if (selections > bound) break;
                if (held.length === 0) errors.push(`dataset: the scan holds no file below ${path}/. A single file is a target of the kind "file".`);
                else if (holders.some((holder) => holder.id === id)) errors.push(`dataset: two notes speak about ${path}.`);
                else holders.push({ id, target: { kind: "dataset", path }, note, members: held, pattern: `${path}/` });
                break;
            }
            case "group": {
                const selected = target.members.flatMap((part) => selectFiles(lookup, target.name, part, errors) ?? []);
                selections += selected.reduce((sum, selection) => sum + selection.count, 0);
                if (selections > bound) break;
                const held = new Map(selected.flatMap((selection) => selection.members()).map((member) => [member.file.path, member] as const));
                if (held.size === 0) break;
                holders.push({
                    id: `group/${freeKey(slugify(target.name, { maxLength: 60, fallback: "group" }), groupKeys)}`,
                    target: { kind: "group", name: target.name, members: selected.map((selection) => selection.stored) },
                    note,
                    members: [...held.values()],
                    pattern: [...new Set(selected.map((selection) => selection.pattern))].join(" | "),
                });
                break;
            }
            default: {
                const unhandled: never = target;
                throw new Error(`unhandled target: ${JSON.stringify(unhandled)}`);
            }
        }
    }

    if (selections > bound) errors.push("the targets select the same files too many times. A file is in one group at most.");

    const holdersOf = new Map<string, string[]>();
    for (const holder of holders) {
        for (const { file } of holder.members) {
            if (!options.leftOut.has(file.path)) holdersOf.set(file.path, [...(holdersOf.get(file.path) ?? []), holder.id]);
        }
    }
    const contested = [...holdersOf].filter(([, ids]) => ids.length > 1);
    for (const [path, ids] of contested.slice(0, MAX_NAMED)) errors.push(`${path} is in "${ids.join('" and "')}". A file is in one group at most.`);
    if (contested.length > MAX_NAMED) errors.push(`${contested.length - MAX_NAMED} more files are in two groups.`);

    const ownerOf = (path: string): string | null => {
        const ids = holdersOf.get(path) ?? [];
        return ids.length > 1 && options.final ? null : (ids[0] ?? null);
    };
    return {
        targets: [
            ...holders
                .map((holder): ResolvedTarget => ({ ...holder, members: holder.members.filter(({ file }) => ownerOf(file.path) === holder.id), within: null }))
                .filter((holder) => holder.members.length > 0),
            ...files.map((file): ResolvedTarget => ({ ...file, within: ownerOf(file.pattern) })),
        ],
        errors,
        contested: contested.map(([path]) => path).sort((a, b) => a.localeCompare(b, "en")),
    };
}

/** The distinct values of a place, sorted, with a bounded sample. */
export function valuesOf(values: Iterable<string>): { distinct: number; sample: string[] } {
    const distinct = [...new Set(values)].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    return { distinct: distinct.length, sample: distinct.slice(0, MAX_SLOT_SAMPLE_VALUES) };
}

/** The slots of the sets of `members`, over the values of these members only: a part of a set takes fewer values. */
function slotsOf(detected: DetectedSets, members: readonly ScanMember[]): DataProfileSlot[] {
    const bySet = new Map<DetectedSet, number[]>();
    for (const { set } of members) {
        if (set === undefined) continue;
        const indices = bySet.get(set.of);
        if (indices === undefined) bySet.set(set.of, [set.index]);
        else indices.push(set.index);
    }
    return [...bySet].flatMap(([set, indices]) =>
        set.slots.map((slot): DataProfileSlot => {
            const values = detected.memberSlotValues.get(slot.id) ?? [];
            return { location: slot.location, index: slot.index, tokenClass: slot.tokenClass, ...valuesOf(indices.map((index) => values[index] ?? "")) };
        }),
    );
}

function headerOf(menu: SetMenu, members: readonly ScanMember[]): DataProfileHeader | null {
    for (const { file } of members) {
        const readout = menu.headers.get(file.path);
        if (readout !== undefined && readout.unavailable === undefined) return { path: readout.path, fields: readout.fields };
    }
    return null;
}

/** What the scan knows about the files of an item. */
export function factsOf(detected: DetectedSets, menu: SetMenu, item: { readonly pattern: string; readonly members: readonly ScanMember[] }): DataProfileFacts {
    const files = item.members.map((member) => member.file);
    const formats = new Map<string, number>();
    for (const file of files) formats.set(file.format, (formats.get(file.format) ?? 0) + 1);
    const { completeness } = assessCompleteness(files);
    return {
        pattern: item.pattern,
        members: files.length,
        files: fileCountOf(files),
        bytes: files.reduce((sum, file) => sum + file.size + file.companions.reduce((total, companion) => total + companion.size, 0), 0),
        formats: [...formats].map(([format, count]) => ({ format, count })).sort((a, b) => b.count - a.count || a.format.localeCompare(b.format, "en")),
        slots: files.length > 1 ? slotsOf(detected, item.members) : [],
        companions:
            completeness.expectedCompanions.length === 0
                ? null
                : {
                      expected: [...completeness.expectedCompanions],
                      completeMembers: completeness.completeMembers,
                      incompleteMembers: completeness.incompleteMembers,
                      incompleteSample: completeness.incompleteSample.map(({ path, missingCompanions }) => ({ path, missing: [...missingCompanions] })),
                  },
        header: headerOf(menu, item.members),
    };
}
