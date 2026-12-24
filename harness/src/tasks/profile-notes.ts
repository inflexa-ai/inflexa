/**
 * The notes of a completed profile (project-file-index spec), as a projection of its resolution with no model call.
 *
 * A group has one note, thus thousands of equal files give one hit. A file or a dataset has a note when an agent wrote
 * one. A variation has a note too, because a person asks for "the visits" and not for a file.
 */

import { ok } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { DataProfileItem, DataProfileResult, DataProfileVariation, DataProfileVariationPlace } from "../contracts/data-profile.js";
import { describeDbError, type DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { presentFirst } from "../lib/present.js";
import { freeKey, slugify } from "../lib/slug.js";
import { embeddedText, embedNotes, noteText, type NoteToEmbed } from "../notes/embed-notes.js";
import type { EmbeddingProvider } from "../providers/types.js";
import type { Querier } from "../state/db.js";
import { hasUnembeddedNote, queryEmbeddedDigests, replaceProfileNotes, setItemGroups } from "../state/file-notes.js";
import { isItemPath, writeItemColumns, type WriteOwner } from "../state/items.js";
import { isTableFile, readColumnsOf, type ReadColumns } from "../workspace/table-columns.js";
import type { ReadAccess } from "../workspace/read-access.js";

/** A completed profile, with the files of each of its items by the id of the item. `"empty"`: it covers no file. */
export type NotedProfile = { readonly result: DataProfileResult; readonly memberPaths: ReadonlyMap<string, readonly string[]> } | "empty";

type Columns = ReadonlyMap<string, ReadColumns>;

/** Gives the path of a file below the root of its owner, or `undefined` for a path outside it. */
type Below = (path: string) => string | undefined;

/**
 * A place that shows a variation, with no cell of a column: its text goes to the embedding provider and to the agents of
 * other projects, and a cell can hold data of a person. The values of a file name are in the paths already.
 */
function withoutCells(place: DataProfileVariationPlace): DataProfileVariationPlace {
    if (place.kind === "name" || place.values === null) return place;
    return { ...place, values: { ...place.values, sample: [] } };
}

function placeText(place: DataProfileVariationPlace): string {
    if (place.kind === "column") {
        const at = `column ${place.column} of ${place.path}`;
        return place.values === null ? at : `${at}: ${place.values.distinct} values${place.values.wholeFile ? "" : " in the first rows"}`;
    }
    const { distinct, sample } = place.values;
    return `file names ${place.template}: ${distinct} values (${sample.join(", ")}${distinct > sample.length ? ", …" : ""})`;
}

function dimensionNote({ name, seenIn }: DataProfileVariation, used: Set<string>): NoteToEmbed {
    const key = `dimension/${freeKey(slugify(name, { maxLength: 60, fallback: "unnamed" }), used)}`;
    return {
        note: { target: "dimension", key, name, seenIn: seenIn.map(withoutCells) },
        text: `${name} varies across these files. Seen in: ${seenIn.map(placeText).join("; ")}.`,
    };
}

/**
 * The key of the group note of an item, or `undefined` for an item with no group note. A folder that an agent calls a
 * dataset, and that no metadata proves, has no item, thus its files have a group note.
 */
function groupKeyOf({ id, target, note }: DataProfileItem, members: readonly string[], below: Below): string | undefined {
    if (target.kind === "group") return id;
    if (target.kind !== "dataset" || note === null || members.includes(target.path)) return undefined;
    const path = below(target.path);
    const key = path === undefined ? "" : `dataset/${path}`;
    return isItemPath(key) ? key : undefined;
}

/** The one file of a group whose header speaks for the group: the file that the scan read, else the first table. */
function headerPathOf(item: DataProfileItem, members: readonly string[]): string | undefined {
    const read = item.facts.header?.path;
    return read !== undefined && isTableFile(read) ? read : members.find(isTableFile);
}

function itemNotes(item: DataProfileItem, members: readonly string[], below: Below, columns: Columns): NoteToEmbed[] {
    const { target, note, facts } = item;
    const groupKey = groupKeyOf(item, members, below);
    const format = facts.formats.length === 1 ? presentFirst(facts.formats, "the one format").format : null;
    if (groupKey !== undefined) {
        const name = target.kind === "group" ? target.name : (note?.title ?? groupKey);
        const read = columns.get(headerPathOf(item, members) ?? "");
        const header = read === undefined ? null : { path: read.path, columns: read.columns };
        return [
            {
                note: { target: "group", key: groupKey, name, pattern: facts.pattern, files: facts.members, note, header },
                text: note === null ? null : embeddedText([name, facts.pattern, note.kind, format, noteText(note), header?.columns.join(", ")]),
            },
        ];
    }
    switch (target.kind) {
        case "file":
        case "dataset": {
            const path = below(target.path);
            if (path === undefined || note === null) return [];
            return [
                {
                    note: { target: "item", path, note },
                    text: embeddedText([path, note.kind, format, note.title, noteText(note), columns.get(target.path)?.columns.join(", ")]),
                },
            ];
        }
        case "group":
        case "unclassified":
            return [];
        default: {
            const unhandled: never = target;
            throw new Error(`unhandled target: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** The tables whose header the notes of a profile need: each described table, and one file of each group. */
function tablesOf({ result, memberPaths }: Exclude<NotedProfile, "empty">, below: Below): string[] {
    return result.items.flatMap((item) => {
        const members = memberPaths.get(item.id) ?? [];
        if (groupKeyOf(item, members, below) !== undefined) return headerPathOf(item, members) ?? [];
        return item.target.kind === "file" && item.note !== null ? [item.target.path] : [];
    });
}

/** The notes of a profile, and the group of each file. */
export function profileNotes(
    profile: NotedProfile,
    below: Below,
    columns: Columns,
): { readonly notes: NoteToEmbed[]; readonly groups: { readonly path: string; readonly key: string }[] } {
    if (profile === "empty") return { notes: [], groups: [] };
    const { result, memberPaths } = profile;
    const used = new Set<string>();
    return {
        notes: [
            ...result.items.flatMap((item) => itemNotes(item, memberPaths.get(item.id) ?? [], below, columns)),
            ...(result.overview?.varies ?? []).map((variation) => dimensionNote(variation, used)),
        ],
        groups: result.items.flatMap((item) => {
            const members = memberPaths.get(item.id) ?? [];
            const key = groupKeyOf(item, members, below);
            if (key === undefined) return [];
            return members.flatMap((member) => {
                const path = below(member);
                return path === undefined ? [] : [{ path, key }];
            });
        }),
    };
}

/**
 * Replace the notes of the profile of one owner, and write the columns that the harness read and the group of each item.
 * Best-effort: a failure goes to the log and never fails the profile. After a failure, the notes of the earlier profile
 * stay next to those that landed, until the next profile of the owner deletes them. A replace that failed writes no
 * group.
 *
 * Only a text that the store has no vector of goes to the embedding provider. Gives `true` when each part landed and the
 * store holds a vector for each text.
 */
export async function writeProfileNotes(args: {
    readonly pool: Querier;
    readonly embedding: EmbeddingProvider;
    readonly readAccess: ReadAccess;
    readonly owner: WriteOwner;
    /** The root that each path of the profile starts with: `""` for an analysis, `/project/{indexRootId}` for an index root. */
    readonly root: string;
    readonly session: AgentSession;
    readonly profile: NotedProfile;
    /** The listing behind the profile does not prove that the files of the other notes are gone. */
    readonly keepsOlder: boolean;
    readonly logger: Logger;
}): Promise<boolean> {
    const { pool, embedding, readAccess, owner, root, session, profile, keepsOlder, logger } = args;
    const lost: string[] = [];
    const failed = (part: string) => (error: DbError) => {
        lost.push(part);
        logger.warn("a part of the notes of the profile did not land", { part, reason: describeDbError(error), ...logger.errorFields(error.cause) });
    };
    const below: Below = (path) => {
        if (root === "") return path;
        return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : undefined;
    };
    const columns: Columns = profile === "empty" ? new Map() : await readColumnsOf(readAccess, session, tablesOf(profile, below), logger);
    const { notes, groups } = profileNotes(profile, below, columns);

    const ignore = (): void => undefined;
    (await writeItemColumns(pool, owner, [...columns.values()])).match(ignore, failed("columns"));
    // With no digests, each note would go to the embedding provider again. The next attempt writes the notes.
    const digests = notes.length === 0 ? ok(new Map<string, string>()) : await queryEmbeddedDigests(pool, owner);
    if (digests.isErr()) {
        failed("digests")(digests.error);
        return false;
    }
    const generation = (await replaceProfileNotes(pool, owner, embedNotes({ embedding, logger }, session, notes, digests.value), { keepsOlder })).match(
        ({ written, refused, deleted, generation }) => {
            logger.info("the notes of the profile landed", { written, refused, deleted });
            return generation;
        },
        (error) => {
            failed("notes")(error);
            return undefined;
        },
    );
    if (generation === undefined) return false;
    (await setItemGroups(pool, owner, groups, { kind: "listed", generation })).match(ignore, failed("groups"));
    const unembedded = await hasUnembeddedNote(pool, owner, generation);
    if (unembedded.isErr()) failed("embeddings")(unembedded.error);
    return lost.length === 0 && unembedded.isOk() && !unembedded.value;
}
