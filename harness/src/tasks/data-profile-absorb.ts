/**
 * The replay of a stored profile against a fresh scan.
 *
 * A stored item names its members by template, by the values of a slot, or by path, thus it still says what its files are
 * after the tree gained files. A replay that covers each kept file completes a profile with no sandbox and no model. A
 * replay that leaves files gives the agent the stored notes and only the new files.
 *
 * A stored target that no longer resolves strands the replay, and the profile runs in full. To drop it in silence would
 * store a profile that lost a part of its notes and claims to cover the tree. The ids of the groups come from their names,
 * thus a replay gives each group the id that the notes and the variations know.
 */

import type { DataProfileItem, DataProfileMembers, DataProfileOverview, DataProfileResult } from "../contracts/data-profile.js";
import type { GroupMembers, NoteTarget } from "../contracts/file-notes.js";
import type { SetMenu } from "../input-scan/menu.js";
import { readoutTargets, type ReadoutTarget } from "../input-scan/readout-budget.js";
import type { DetectedSet, DetectedSets } from "../input-scan/set-types.js";
import { noteFormOf, scanMembers, type NotedTarget } from "../notes/note-targets.js";
import type { SubmittedOverview } from "../schemas/data-profile-schemas.js";
import { resolveProfile, type ProfileEntries, type ProfileResolution } from "./data-profile-resolve.js";
import type { ColumnReads } from "./profile-columns.js";

/** The new files that the seed names before the rest is a count. */
export const MAX_DELTA_PATHS = 30;

export type AbsorbKind = "none" | "full" | "partial" | "stranded";

export type AbsorbOutcome =
    | { readonly kind: "none" }
    | { readonly kind: "stranded"; readonly reason: string }
    | { readonly kind: "full"; readonly resolution: ProfileResolution }
    /** `delta` holds the kept files that no stored item covers and that the earlier profile did not leave out. */
    | {
          readonly kind: "partial";
          readonly replayed: ProfileEntries;
          readonly resolution: ProfileResolution;
          readonly delta: readonly string[];
          /** The files that the earlier profile left out. They need no note now. */
          readonly rest: ReadonlySet<string>;
      };

type ReplayContext = {
    readonly menu: SetMenu;
    readonly setsByTemplate: ReadonlyMap<string, DetectedSet>;
    readonly kept: ReadonlySet<string>;
};

function replayContext(detected: DetectedSets, menu: SetMenu): ReplayContext {
    return { menu, setsByTemplate: new Map(menu.sets.map((set) => [set.pathTemplate, set])), kept: new Set(scanMembers(detected).keys()) };
}

class Stranded extends Error {}

function replayMembers(ctx: ReplayContext, name: string, members: DataProfileMembers): GroupMembers {
    if (members.kind === "paths") {
        const paths = members.paths.filter((path) => ctx.kept.has(path));
        if (paths.length === 0) throw new Stranded(`each path of the group "${name}" is gone`);
        return { kind: "paths", paths };
    }
    const set = ctx.setsByTemplate.get(members.template);
    if (set === undefined) throw new Stranded(`the template "${members.template}" of the group "${name}" is not on the fresh menu`);
    if (members.kind === "template") return { kind: "set", setId: set.id };
    const slot = set.slots[members.slotIndex];
    if (slot === undefined) throw new Stranded(`the template "${members.template}" has no slot at position ${members.slotIndex}`);
    return { kind: "slot", setId: set.id, slotId: slot.id, values: members.values };
}

/** The target of a stored item in the terms of the fresh scan, or `undefined` for an item that a replay leaves out. */
function replayTarget(ctx: ReplayContext, item: DataProfileItem): NoteTarget | undefined {
    const { target } = item;
    switch (target.kind) {
        case "file":
            if (ctx.kept.has(target.path)) return target;
            // The group still covers its files when one of them is gone, thus only the note on that file goes.
            if (item.within !== null) return undefined;
            throw new Stranded(`the file ${target.path} is gone`);
        case "dataset":
            return target;
        case "group":
            return { kind: "group", name: target.name, members: target.members.map((members) => replayMembers(ctx, target.name, members)) };
        case "unclassified":
            return undefined;
        default: {
            const unhandled: never = target;
            throw new Error(`unhandled target: ${JSON.stringify(unhandled)}`);
        }
    }
}

type SubmittedVariation = SubmittedOverview["varies"][number];

function replayVariation(ctx: ReplayContext, variation: DataProfileOverview["varies"][number]): SubmittedVariation {
    const seenIn = variation.seenIn.map((place): SubmittedVariation["seenIn"][number] => {
        if (place.kind === "column") {
            if (!ctx.kept.has(place.path)) throw new Stranded(`the file ${place.path} that shows "${variation.name}" is gone`);
            return { kind: "column", path: place.path, column: place.column };
        }
        const set = ctx.setsByTemplate.get(place.template);
        const slot = set?.slots[place.slotIndex];
        if (set === undefined || slot === undefined)
            throw new Stranded(`the slot of "${place.template}" that shows "${variation.name}" is not on the fresh menu`);
        return { kind: "name", setId: set.id, slotId: slot.id };
    });
    return { name: variation.name, seenIn };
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

function storedRest(prior: DataProfileResult): readonly string[] {
    return prior.items.flatMap(({ target }) => (target.kind === "unclassified" ? target.paths : []));
}

/** Resolve replayed entries, and strand when an item or a variation of them did not come back. */
function resolveReplay(entries: ProfileEntries, detected: DetectedSets, menu: SetMenu, columns: ColumnReads, leftOut: ReadonlySet<string>): ProfileResolution {
    const resolution = resolveProfile(entries, { detected, menu, columns, final: true, leftOut });
    const covered = resolution.items.filter((item) => item.target.kind !== "unclassified").length;
    if (covered !== entries.entries.length) throw new Stranded(resolution.errors[0] ?? "a stored item holds no file");
    const places = (varies: readonly { readonly seenIn: readonly unknown[] }[]): number => varies.reduce((sum, { seenIn }) => sum + seenIn.length, 0);
    if (places(resolution.overview?.varies ?? []) !== places(entries.overview?.varies ?? [])) {
        throw new Stranded(resolution.errors[0] ?? "a place that shows a variation did not come back");
    }
    return resolution;
}

/**
 * Replay a stored profile against a fresh scan. Only an item with a note replays: the files of an item with no note are
 * new to the agent, except the files of the rest, which the agent left out before.
 */
export function absorbProfile(prior: DataProfileResult | null, detected: DetectedSets, menu: SetMenu, columns: ColumnReads): AbsorbOutcome {
    if (prior === null || prior.overview === null) return { kind: "none" };
    const noted = prior.items.filter((item) => item.note !== null);
    if (noted.length === 0) return { kind: "none" };
    const ctx = replayContext(detected, menu);
    try {
        const entries = noted.flatMap((item): NotedTarget[] => {
            const target = replayTarget(ctx, item);
            return target === undefined ? [] : [{ target, note: item.note }];
        });
        const { summary, organism, varies } = prior.overview;
        const replayed: ProfileEntries = { entries, overview: { summary, organism, varies: varies.map((variation) => replayVariation(ctx, variation)) } };
        const rest = new Set(storedRest(prior));
        const resolution = resolveReplay(replayed, detected, menu, columns, rest);
        const delta = resolution.unclaimed;
        return delta.length === 0 ? { kind: "full", resolution } : { kind: "partial", replayed, resolution, delta, rest };
    } catch (err) {
        if (err instanceof Stranded) return { kind: "stranded", reason: err.message };
        throw err;
    }
}

/** What a fresh scan keeps of a profile that an agent wrote. */
export type DescribedPart = {
    readonly replayed: ProfileEntries;
    readonly resolution: ProfileResolution;
    /** The kept files that the earlier profile left out. */
    readonly leftOut: ReadonlySet<string>;
};

/**
 * Replay each stored item that still resolves, and leave out each one that does not. {@link absorbProfile} strands the
 * whole replay for one such item, because a profile then runs. A refresh of the facts runs no profile, thus one deleted
 * file must not take the note of each other item.
 */
export function absorbDescribed(prior: DataProfileResult | null, detected: DetectedSets, menu: SetMenu, columns: ColumnReads): DescribedPart | null {
    if (prior === null || prior.overview === null) return null;
    const { overview, items } = prior;
    const ctx = replayContext(detected, menu);
    const resolves = (replay: () => unknown): boolean => {
        try {
            replay();
            return true;
        } catch (err) {
            if (err instanceof Stranded) return false;
            throw err;
        }
    };
    const entries = items.flatMap((item): NotedTarget[] => {
        if (item.note === null || !resolves(() => replayTarget(ctx, item))) return [];
        const target = replayTarget(ctx, item);
        return target === undefined ? [] : [{ target, note: item.note }];
    });
    const varies = overview.varies.filter((variation) => resolves(() => replayVariation(ctx, variation))).map((variation) => replayVariation(ctx, variation));
    const replayed: ProfileEntries = { entries, overview: { summary: overview.summary, organism: overview.organism, varies } };
    const leftOut = new Set(storedRest(prior).filter((path) => ctx.kept.has(path)));
    return { replayed, resolution: resolveProfile(replayed, { detected, menu, columns, final: true, leftOut }), leftOut };
}

/** The part of the seed for a partial replay: the stored submission in the terms of the fresh menu, and the new files. */
export function renderAbsorbDelta({ replayed, delta }: Extract<AbsorbOutcome, { kind: "partial" }>): string {
    const notes = replayed.entries.map((entry) => JSON.stringify(noteFormOf(entry)));
    return [
        "These files were profiled before. The earlier submission still resolves, and here it is in the ids of the menu above:",
        "",
        "notes:",
        ...notes,
        `overview: ${JSON.stringify(replayed.overview)}`,
        "",
        `${delta.length} files are new, and no note covers them:`,
        ...delta.slice(0, MAX_DELTA_PATHS).map((path) => `- ${path}`),
        ...(delta.length > MAX_DELTA_PATHS ? [`- and ${delta.length - MAX_DELTA_PATHS} more`] : []),
        "",
        "Look only at the new files. Submit the earlier notes and the overview as they are, with your notes on the new files.",
        "Change an earlier part only when the new files make it wrong. Add a title to an earlier note on a file or a dataset that has none.",
    ].join("\n");
}
