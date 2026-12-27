/**
 * What a submission of the profiler means over the scanned files: the items with the facts of the host, the places
 * where something varies with their values, and the accounting of the files.
 *
 * The accounting is the invariant: each kept file counts one time, in the group or the dataset that holds it, as an item
 * of its own, or in the rest. A target that two groups share is a fault for the agent to repair, never a win of the
 * first one. With no agent left to repair it, the file leaves both groups and goes into the rest.
 */

import type { DataProfileItem, DataProfileOverview, DataProfilePartition, DataProfileVariation, DataProfileVariationPlace } from "../contracts/data-profile.js";
import type { SetMenu } from "../input-scan/menu.js";
import type { DetectedSets } from "../input-scan/set-types.js";
import {
    factsOf,
    MAX_STORED_PATHS,
    resolveTargets,
    type ResolveOptions,
    scanMembers,
    UNCLASSIFIED_ID,
    valuesOf,
    type NotedTarget,
    type ResolvedTarget,
} from "../notes/note-targets.js";
import type { SubmittedOverview } from "../schemas/data-profile-schemas.js";
import { columnKey, type ColumnReads } from "./profile-columns.js";

/** The most contested paths that the accounting names. */
const MAX_CONTESTED_SAMPLE = 10;

/** The most columns of a table that a fault names. */
const MAX_NAMED_COLUMNS = 40;

/** What a resolution takes: the targets with their notes, and the overview, or none for a profile of facts only. */
export type ProfileEntries = { readonly entries: readonly NotedTarget[]; readonly overview: SubmittedOverview | null };

export type ProfileResolution = {
    /** The faults that the agent can repair. */
    readonly errors: readonly string[];
    /** The kept files that wait for a note: no note covers them, and no earlier profile left them out. They are in the rest. */
    readonly unclaimed: readonly string[];
    readonly items: readonly DataProfileItem[];
    readonly overview: DataProfileOverview | null;
    readonly partition: DataProfilePartition;
    /** The files of each item by its id. The stored record holds counts only. */
    readonly memberPaths: ReadonlyMap<string, readonly string[]>;
};

export type ResolveContext = ResolveOptions & {
    readonly detected: DetectedSets;
    readonly menu: SetMenu;
    /** The values of the columns that the overview names (`readColumns`). */
    readonly columns: ColumnReads;
    /** The key of each file and each dataset of the listing that has one, by path. */
    readonly fileKeys: ReadonlyMap<string, string>;
};

function resolveVaries(overview: SubmittedOverview, targets: readonly ResolvedTarget[], ctx: ResolveContext, errors: string[]): DataProfileVariation[] {
    const { detected, menu, columns } = ctx;
    const itemsOf = (setId: string): string[] =>
        targets.filter((target) => target.within === null && target.members.some((member) => member.set?.of.id === setId)).map((target) => target.id);

    const resolvePlace = (name: string, place: SubmittedOverview["varies"][number]["seenIn"][number]): DataProfileVariationPlace | undefined => {
        if (place.kind === "name") {
            const set = menu.sets.find((candidate) => candidate.id === place.setId);
            const slotIndex = set?.slots.findIndex((slot) => slot.id === place.slotId) ?? -1;
            if (set === undefined || slotIndex < 0) {
                errors.push(`varies "${name}": no slot "${place.slotId}" of "${place.setId}" is on the menu.`);
                return undefined;
            }
            return {
                kind: "name",
                template: set.pathTemplate,
                slotIndex,
                items: itemsOf(set.id),
                values: valuesOf(detected.slotValues.get(place.slotId) ?? []),
            };
        }
        const { path, column } = place;
        const read = columns.get(columnKey(place)) ?? { kind: "unreadable" };
        switch (read.kind) {
            case "values":
                return { kind: "column", path, column, values: { ...read.values, sample: [...read.values.sample] } };
            case "unreadable":
                return { kind: "column", path, column, values: null };
            case "no_file":
                errors.push(`varies "${name}": the scan holds no file at ${path}.`);
                return undefined;
            case "no_column":
                errors.push(`varies "${name}": ${path} has no column "${column}". Its columns: ${read.columns.slice(0, MAX_NAMED_COLUMNS).join(", ")}.`);
                return undefined;
            default: {
                const unhandled: never = read;
                throw new Error(`unhandled column read: ${JSON.stringify(unhandled)}`);
            }
        }
    };

    return overview.varies.flatMap(({ name, seenIn }) => {
        const places = seenIn.flatMap((place) => resolvePlace(name, place) ?? []);
        return places.length === 0 ? [] : [{ name, seenIn: places }];
    });
}

/**
 * Resolve the entries of a submission against the scan that the agent saw. Pure and total: the caller decides what a
 * fault or an uncovered file means.
 */
export function resolveProfile({ entries, overview }: ProfileEntries, ctx: ResolveContext): ProfileResolution {
    const { detected, menu } = ctx;
    const { targets, errors: targetErrors, contested } = resolveTargets(entries, detected, menu, ctx);
    const errors = [...targetErrors];

    const members = scanMembers(detected);
    const covered = new Set(targets.flatMap((target) => target.members.map((member) => member.file.path)));
    const uncovered = [...members.keys()].filter((path) => !covered.has(path)).sort((a, b) => a.localeCompare(b, "en"));

    const items = targets.map((target): DataProfileItem => ({
        id: target.id,
        target: target.target.kind === "group" ? target.target : { ...target.target, fileKey: ctx.fileKeys.get(target.target.path) ?? null },
        facts: factsOf(detected, menu, target),
        note: target.note,
        within: target.within,
    }));
    if (uncovered.length > 0) {
        const rest = uncovered.flatMap((path) => members.get(path) ?? []);
        items.push({
            id: UNCLASSIFIED_ID,
            target: { kind: "unclassified", paths: uncovered.slice(0, MAX_STORED_PATHS) },
            facts: factsOf(detected, menu, { pattern: "(unclassified)", members: rest }),
            note: null,
            within: null,
        });
    }

    return {
        errors,
        unclaimed: uncovered.filter((path) => !ctx.leftOut.has(path)),
        items,
        overview: overview === null ? null : { summary: overview.summary, organism: overview.organism, varies: resolveVaries(overview, targets, ctx, errors) },
        partition: {
            scannedFiles: detected.fileCount,
            keptFiles: items.reduce((sum, item) => sum + (item.within === null ? item.facts.files : 0), 0),
            unclassifiedFiles: items.find((item) => item.target.kind === "unclassified")?.facts.files ?? 0,
            quarantine: {
                count: detected.quarantine.count,
                totalBytes: detected.quarantine.totalBytes,
                reasons: detected.quarantine.reasons.map((entry) => ({ reason: entry.reason, count: entry.count })),
                sample: [...detected.quarantine.sample],
            },
            contested: { files: contested.length, sample: contested.slice(0, MAX_CONTESTED_SAMPLE) },
            scanTruncated: menu.truncated,
        },
        memberPaths: new Map([
            ...targets.map((target) => [target.id, target.members.map((member) => member.file.path)] as const),
            [UNCLASSIFIED_ID, uncovered] as const,
        ]),
    };
}

/** The faults of a submission as the agent reads them. */
export function formatResolutionErrors(resolution: ProfileResolution, unclaimedSample = 10): string {
    const lines: string[] = resolution.errors.map((error) => `- ${error}`);
    if (resolution.unclaimed.length > 0) {
        lines.push(`- ${resolution.unclaimed.length} files have no note, no group, and no dataset:`);
        for (const path of resolution.unclaimed.slice(0, unclaimedSample)) lines.push(`  - ${path}`);
        if (resolution.unclaimed.length > unclaimedSample) lines.push(`  - and ${resolution.unclaimed.length - unclaimedSample} more`);
    }
    return ["The submission is not accepted:", ...lines, "Submit the whole profile again, corrected."].join("\n");
}
