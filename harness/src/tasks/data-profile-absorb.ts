/**
 * The replay of an earlier profile against a fresh scan.
 *
 * A stored item names one file by its key and its path, and the members of a group by template, by the values of a slot,
 * or by path. Thus it still says what its files are after the tree changed. An item that does not resolve goes alone, and
 * its files that are still there are new files. A replay that covers each kept file completes a profile with no sandbox
 * and no model. A replay that leaves files gives the agent the stored notes and only the new files.
 *
 * The ids of the groups come from their names, thus a replay gives each group the id that the notes and the variations
 * know.
 */

import type { DataProfileItem, DataProfileMembers, DataProfileOverview, DataProfileResult, DataProfileVariationPlace } from "../contracts/data-profile.js";
import type { FileNote, GroupMembers, NoteTarget } from "../contracts/file-notes.js";
import type { SetMenu } from "../input-scan/menu.js";
import { readoutTargets, type ReadoutTarget } from "../input-scan/readout-budget.js";
import type { DetectedSet, DetectedSets } from "../input-scan/set-types.js";
import { noteFormOf, scanMembers, type NotedTarget } from "../notes/note-targets.js";
import type { SubmittedOverview } from "../schemas/data-profile-schemas.js";
import { resolveProfile, type ProfileEntries, type ProfileResolution } from "./data-profile-resolve.js";
import type { ColumnReads } from "./profile-columns.js";

/** The new files that the seed names before the rest is a count. */
export const MAX_DELTA_PATHS = 30;

/** The words that a profile wrote on the key of a file or a dataset, at the path where the listing has it. */
export type WordsOnFile = { readonly path: string; readonly isDataset: boolean; readonly note: FileNote };

/**
 * The items whose words wait for a rewrite, because a file that they can speak about left into a protected drive: the ids
 * of groups and of folders, or each one. The overview waits with them. `null`: no words wait.
 */
export type WaitingItems = ReadonlySet<string> | "all" | null;

/** The words of an earlier profile about a group, with the id of its item. */
export type WordsOnGroup = { readonly id: string; readonly name: string; readonly note: FileNote };

/**
 * What the harness knows of a drive before an attempt: the stored result, the words on the keys that the drive lists, and
 * the words of the groups that the stored result does not describe, because they matched no file at the last save of the facts.
 */
export type EarlierProfile = {
    readonly result: DataProfileResult | null;
    readonly words: readonly WordsOnFile[];
    readonly groups: readonly WordsOnGroup[];
    readonly waiting: WaitingItems;
};

/** A scan of the files that a profile covers. */
export type ReplayScan = {
    readonly detected: DetectedSets;
    readonly menu: SetMenu;
    readonly columns: ColumnReads;
    readonly fileKeys: ReadonlyMap<string, string>;
};

type LostGroup = { readonly name: string; readonly note: FileNote };

export type ProfileReplay = {
    readonly replayed: ProfileEntries;
    readonly resolution: ProfileResolution;
    /** The kept files that the earlier profile left out. They need no note now. */
    readonly leftOut: ReadonlySet<string>;
    /** The described groups that match no file now, for example after a new name of their folder. */
    readonly lostGroups: readonly LostGroup[];
};

/** What a replay leaves for the agent. `partial`: `delta` holds the files that no stored item covers. */
export type Absorbed =
    | { readonly kind: "none"; readonly lostGroups: readonly LostGroup[] }
    | { readonly kind: "full"; readonly replay: ProfileReplay }
    | { readonly kind: "partial"; readonly replay: ProfileReplay; readonly delta: readonly string[] };

export type AbsorbKind = Absorbed["kind"];

/**
 * The stored result with the paths of now. A file with a key is where the listing has the key. Its stored path counts only
 * when the file there has no other key, because a new file can take the path of one that moved or went.
 */
export function followKeys(result: DataProfileResult, fileKeys: ReadonlyMap<string, string>): DataProfileResult {
    const pathOfKey = new Map([...fileKeys].map(([path, key]) => [key, path]));
    const now = new Map<string, string>();
    const taken = new Set<string>();
    for (const { target } of result.items) {
        if (target.kind === "group" || target.kind === "unclassified" || target.fileKey === null) continue;
        const { path, fileKey } = target;
        const there = fileKeys.get(path);
        if (there === fileKey) continue;
        const moved = pathOfKey.get(fileKey);
        if (moved !== undefined) now.set(path, moved);
        else if (there !== undefined) taken.add(path);
    }
    if (now.size + taken.size === 0) return result;

    const pathNow = (path: string): string => now.get(path) ?? path;
    const placeNow = (place: DataProfileVariationPlace): DataProfileVariationPlace[] => {
        if (place.kind === "name") return [place];
        return taken.has(place.path) ? [] : [{ ...place, path: pathNow(place.path) }];
    };
    const membersNow = (members: DataProfileMembers): DataProfileMembers =>
        members.kind === "paths" ? { kind: "paths", paths: members.paths.filter((path) => !taken.has(path)).map(pathNow) } : members;
    const itemNow = (item: DataProfileItem): DataProfileItem[] => {
        const { target } = item;
        switch (target.kind) {
            case "file":
            case "dataset": {
                if (taken.has(target.path)) return [];
                const { header } = item.facts;
                const facts = { ...item.facts, header: header === null ? null : { ...header, path: pathNow(header.path) } };
                return [{ ...item, target: { ...target, path: pathNow(target.path) }, facts }];
            }
            case "group":
                return [{ ...item, target: { ...target, members: target.members.map(membersNow) } }];
            case "unclassified":
                return [item];
            default: {
                const unhandled: never = target;
                throw new Error(`unhandled target: ${JSON.stringify(unhandled)}`);
            }
        }
    };
    return {
        ...result,
        items: result.items.flatMap(itemNow),
        overview:
            result.overview === null
                ? null
                : { ...result.overview, varies: result.overview.varies.map(({ name, seenIn }) => ({ name, seenIn: seenIn.flatMap(placeNow) })) },
    };
}

type ReplayContext = {
    readonly setsByTemplate: ReadonlyMap<string, DetectedSet>;
    readonly kept: ReadonlySet<string>;
};

/** One part of a group in the terms of the fresh scan, or `undefined` when no file of it is there. */
function replayMembers(ctx: ReplayContext, members: DataProfileMembers): GroupMembers | undefined {
    if (members.kind === "paths") {
        const paths = members.paths.filter((path) => ctx.kept.has(path));
        return paths.length === 0 ? undefined : { kind: "paths", paths };
    }
    const set = ctx.setsByTemplate.get(members.template);
    if (set === undefined) return undefined;
    if (members.kind === "template") return { kind: "set", setId: set.id };
    const slot = set.slots[members.slotIndex];
    return slot === undefined ? undefined : { kind: "slot", setId: set.id, slotId: slot.id, values: members.values };
}

/** The target of a stored item in the terms of the fresh scan, or `undefined` for an item that does not resolve. */
function replayTarget(ctx: ReplayContext, { target }: DataProfileItem): NoteTarget | undefined {
    switch (target.kind) {
        case "file":
            return ctx.kept.has(target.path) ? { kind: "file", path: target.path } : undefined;
        case "dataset":
            return { kind: "dataset", path: target.path };
        case "group": {
            const members = target.members.flatMap((part) => replayMembers(ctx, part) ?? []);
            return members.length === target.members.length ? { kind: "group", name: target.name, members } : undefined;
        }
        case "unclassified":
            return undefined;
        default: {
            const unhandled: never = target;
            throw new Error(`unhandled target: ${JSON.stringify(unhandled)}`);
        }
    }
}

type SubmittedVariation = SubmittedOverview["varies"][number];

/** The places of a variation that the fresh scan still has. */
function replayVariation(ctx: ReplayContext, { name, seenIn }: DataProfileOverview["varies"][number]): SubmittedVariation[] {
    const places = seenIn.flatMap((place): SubmittedVariation["seenIn"] => {
        if (place.kind === "column") return ctx.kept.has(place.path) ? [{ kind: "column", path: place.path, column: place.column }] : [];
        const set = ctx.setsByTemplate.get(place.template);
        const slot = set?.slots[place.slotIndex];
        return set === undefined || slot === undefined ? [] : [{ kind: "name", setId: set.id, slotId: slot.id }];
    });
    return places.length === 0 ? [] : [{ name, seenIn: places }];
}

/** The files whose headers a replay reads again: those of the scan, and each file that gave a header to a stored item. */
export function replayReadoutTargets(detected: DetectedSets, prior: DataProfileResult | null): ReadoutTarget[] {
    const members = scanMembers(detected);
    const targets = new Map(readoutTargets(detected).map((target) => [target.path, target] as const));
    for (const { facts } of prior?.items ?? []) {
        const file = facts.header === null ? undefined : members.get(facts.header.path)?.file;
        if (file !== undefined) targets.set(file.path, { path: file.path, format: file.format, wrapper: file.wrapper });
    }
    return [...targets.values()];
}

/**
 * Replay an earlier profile, whose result has the paths of now ({@link followKeys}). Each stored item that still resolves
 * keeps its place, and the words on the key of a file win over those of its item. Then comes each other file with words on
 * its key, for example from the profile of another drive. `null` for a drive whose data no agent described: the overview
 * needs one.
 *
 * Words that wait are not in the replay, also not as a hint. Then the replay has no overview, thus only an agent can
 * complete the profile.
 */
export function replayProfile({ result, words, groups, waiting }: EarlierProfile, { detected, menu, columns, fileKeys }: ReplayScan): ProfileReplay | null {
    if (result === null || result.overview === null) return null;
    const { items, overview } = result;
    const kept = new Set(scanMembers(detected).keys());
    const ctx: ReplayContext = { setsByTemplate: new Map(menu.sets.map((set) => [set.pathTemplate, set])), kept };
    const worded = new Map(words.map((word) => [word.path, word]));
    const entries: NotedTarget[] = [];
    const lostGroups: LostGroup[] = [];
    const isWaiting = (id: string): boolean => waiting !== null && (waiting === "all" || waiting.has(id));
    for (const { id, name, note } of groups) if (!isWaiting(id)) lostGroups.push({ name, note });
    for (const item of items) {
        const { target } = item;
        const word = target.kind === "file" || target.kind === "dataset" ? worded.get(target.path) : undefined;
        if (word !== undefined) worded.delete(word.path);
        // A folder with no key has a group note over its files.
        const isGroup = target.kind === "group" || (target.kind === "dataset" && target.fileKey === null);
        if (isGroup && isWaiting(item.id)) continue;
        const note = word?.note ?? item.note;
        if (note === null) continue;
        const now = replayTarget(ctx, item);
        if (now !== undefined) entries.push({ target: now, note });
        else if (target.kind === "group") lostGroups.push({ name: target.name, note });
    }
    for (const { path, isDataset, note } of worded.values()) if (kept.has(path)) entries.push({ target: { kind: isDataset ? "dataset" : "file", path }, note });
    const { summary, organism, varies } = overview;
    const replayed: ProfileEntries = {
        entries,
        overview: waiting === null ? { summary, organism, varies: varies.flatMap((variation) => replayVariation(ctx, variation)) } : null,
    };
    const leftOut = new Set(items.flatMap(({ target }) => (target.kind === "unclassified" ? target.paths.filter((path) => kept.has(path)) : [])));
    return { replayed, resolution: resolveProfile(replayed, { detected, menu, columns, fileKeys, final: true, leftOut }), leftOut, lostGroups };
}

/** Whether a replay completes the profile, or which files need the agent. */
export function absorb(replay: ProfileReplay | null): Absorbed {
    if (replay === null) return { kind: "none", lostGroups: [] };
    const delta = replay.resolution.unclaimed;
    if (delta.length === 0 && replay.replayed.overview !== null) return { kind: "full", replay };
    return replay.replayed.entries.length === 0 ? { kind: "none", lostGroups: replay.lostGroups } : { kind: "partial", replay, delta };
}

/** The part of the seed for a partial replay: the stored submission in the terms of the fresh menu, and the new files. */
export function renderAbsorbDelta({ replay: { replayed }, delta }: Extract<Absorbed, { kind: "partial" }>): string {
    const notes = replayed.entries.map((entry) => JSON.stringify(noteFormOf(entry)));
    return [
        "These files were profiled before. The earlier submission still resolves, and here it is in the ids of the menu above:",
        "",
        "notes:",
        ...notes,
        ...(replayed.overview === null ? [] : [`overview: ${JSON.stringify(replayed.overview)}`]),
        "",
        delta.length === 0 ? "No file is new." : `${delta.length} files are new, and no note covers them:`,
        ...delta.slice(0, MAX_DELTA_PATHS).map((path) => `- ${path}`),
        ...(delta.length > MAX_DELTA_PATHS ? [`- and ${delta.length - MAX_DELTA_PATHS} more`] : []),
        "",
        replayed.overview === null
            ? "Files left this source, thus it has no summary now. Write the summary, the organism, and what varies new, from the files of the menu. Submit the earlier notes as they are, with your notes on the new files."
            : "Look only at the new files. Submit the earlier notes and the overview as they are, with your notes on the new files.",
        "Change an earlier part only when the new files make it wrong. Add a title to an earlier note on a file or a dataset that has none.",
    ].join("\n");
}

/** The most described groups that the seed gives as a hint. */
const MAX_LOST_GROUPS = 30;

/** The words of the groups that match no file now, as a hint for the new files. */
export function renderLostGroups(lostGroups: readonly LostGroup[]): string {
    return [
        "The earlier profile also described these groups, and none of them matches the files now. The files of a group can have a new place or a new name.",
        "Use the words again for new files that they fit:",
        ...lostGroups.slice(0, MAX_LOST_GROUPS).map(({ name, note }) => `- ${JSON.stringify({ name, ...note })}`),
        ...(lostGroups.length > MAX_LOST_GROUPS ? [`- and ${lostGroups.length - MAX_LOST_GROUPS} more`] : []),
    ].join("\n");
}
