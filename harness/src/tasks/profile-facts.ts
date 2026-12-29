/**
 * The facts of a profile: what the harness knows of the files with no model. A refresh saves them, and a profile saves
 * them before it asks a model.
 */

import type { DataProfileInputSignature, DataProfileItem, DataProfileOverview, DataProfileVariationPlace } from "../contracts/data-profile.js";
import type { GroupMembers } from "../contracts/file-notes.js";
import { detectSets } from "../input-scan/detect-sets.js";
import { buildSetMenu, type SetMenu } from "../input-scan/menu.js";
import { MAX_LEFTOVER_READOUTS } from "../input-scan/readout-budget.js";
import { scanListing, type TreeListing } from "../input-scan/scan.js";
import type { DetectedSets } from "../input-scan/set-types.js";
import type { HeaderReadout } from "../input-scan/types.js";
import { MAX_STORED_PATHS, scanMembers, UNCLASSIFIED_ID, type NotedTarget } from "../notes/note-targets.js";
import { replayProfile, type EarlierProfile, type ProfileReplay, type ReplayScan } from "./data-profile-absorb.js";
import { resolveProfile } from "./data-profile-resolve.js";
import type { KeyedFile } from "./index-root-items.js";
import type { ProfileFacts } from "./profile-notes.js";

/** Scan the listed files, and find their groups. */
export async function scanFiles(
    source: Parameters<typeof scanListing>[0],
    listing: TreeListing,
): Promise<{ readonly detected: DetectedSets; readonly menu: SetMenu; readonly truncated: boolean }> {
    const { files, manifest } = await scanListing(source, listing);
    const detected = detectSets(files);
    return { detected, menu: buildSetMenu(detected, { truncated: manifest.truncated }), truncated: manifest.truncated };
}

/** The headers whose bytes come from the version of the file in the listing. The rights on a file of the listing say nothing about other bytes. */
export function headersOfListing(headers: ReadonlyMap<string, HeaderReadout>, files: ReadonlyMap<string, KeyedFile>): ReadonlyMap<string, HeaderReadout> {
    return new Map([...headers].filter(([path, { version }]) => version !== undefined && files.get(path)?.version === version));
}

/** The kept files of the scan that no stored note covers, and that no earlier profile left out. */
function freshPaths({ detected }: ReplayScan, described: ProfileReplay | null): Set<string> {
    const fresh = new Set(scanMembers(detected).keys());
    for (const path of described?.leftOut ?? []) fresh.delete(path);
    for (const [id, paths] of described?.resolution.memberPaths ?? []) if (id !== UNCLASSIFIED_ID) for (const path of paths) fresh.delete(path);
    return fresh;
}

/** One target with no note for each listed set with a fresh member, and one for each of the first leftovers. */
function factTargets({ detected, menu }: ReplayScan, fresh: ReadonlySet<string>, nameOf: (path: string) => string): NotedTarget[] {
    const sets = menu.sets.flatMap((set): NotedTarget[] => {
        const paths = set.members.map((member) => member.path).filter((path) => fresh.has(path));
        if (paths.length === 0) return [];
        const members: GroupMembers = paths.length === set.members.length ? { kind: "set", setId: set.id } : { kind: "paths", paths };
        return [{ target: { kind: "group", name: nameOf(set.pathTemplate), members: [members] }, note: null }];
    });
    const leftovers = detected.leftoverMembers
        .map((member) => member.path)
        .filter((path) => fresh.has(path))
        .sort((a, b) => a.localeCompare(b, "en"))
        .slice(0, MAX_LEFTOVER_READOUTS);
    return [...sets, ...leftovers.map((path): NotedTarget => ({ target: { kind: "file", path }, note: null }))];
}

/** A bounded form of an item with no note. Its paths serve a reader only, because no replay reads an item with no note. */
function boundedItem(item: DataProfileItem): DataProfileItem {
    if (item.note !== null || item.target.kind !== "group") return item;
    const members = item.target.members.map((part) => (part.kind === "paths" ? { ...part, paths: part.paths.slice(0, MAX_STORED_PATHS) } : part));
    return { ...item, target: { ...item.target, members } };
}

const isSamePlace = (a: DataProfileVariationPlace, b: DataProfileVariationPlace): boolean =>
    a.kind === "column"
        ? b.kind === "column" && a.path === b.path && a.column === b.column
        : b.kind === "name" && a.template === b.template && a.slotIndex === b.slotIndex;

/** A place that the scan does not have. Nothing proves the cells of its column now, and a file name has no cell. */
function awayPlace(place: DataProfileVariationPlace): DataProfileVariationPlace {
    return place.kind === "column" ? { ...place, values: null } : place;
}

/**
 * The overview with the values of now, and with each variation and place of `prior` that the scan does not have. No other
 * store holds them, thus a file that is away for one listing would take the words of the agent with it.
 */
function overviewOf(prior: DataProfileOverview | null, now: DataProfileOverview | null): DataProfileOverview | null {
    if (prior === null) return null;
    const varies = prior.varies.map(({ name, seenIn }) => {
        const present = now?.varies.find((variation) => variation.name === name)?.seenIn ?? [];
        return { name, seenIn: [...present, ...seenIn.filter((place) => !present.some((each) => isSamePlace(each, place))).map(awayPlace)] };
    });
    return { ...prior, varies };
}

/** The profile of a scan with no model: the items of `prior` that still match keep their notes, and each other file has its facts. */
export function factsProfile(args: {
    /** Its result has the paths of now. */
    readonly prior: EarlierProfile;
    readonly scanned: ReplayScan;
    /** The canonical root of the index root, which each scanned path starts with. */
    readonly root: string;
    readonly inputSignature: DataProfileInputSignature;
    readonly profiledAt: string;
}): ProfileFacts {
    const { prior, scanned, root, inputSignature, profiledAt } = args;
    const described = replayProfile(prior, scanned);
    const fresh = freshPaths(scanned, described);
    const nameOf = (path: string): string => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);
    const resolution = resolveProfile(
        { entries: [...(described?.replayed.entries ?? []), ...factTargets(scanned, fresh, nameOf)], overview: described?.replayed.overview ?? null },
        { ...scanned, final: true, leftOut: described?.leftOut ?? new Set() },
    );
    // Only a file that an agent left out is in the stored rest. A fresh leftover past the bound of the facts must reach the agent as new.
    const items = resolution.items.map((item) =>
        item.target.kind === "unclassified"
            ? { ...item, target: { ...item.target, paths: item.target.paths.filter((path) => !fresh.has(path)) } }
            : boundedItem(item),
    );
    return {
        result: {
            overview: overviewOf(prior.result?.overview ?? null, resolution.overview),
            items,
            partition: resolution.partition,
            inputSignature,
            profiledAt,
        },
        memberPaths: resolution.memberPaths,
    };
}
