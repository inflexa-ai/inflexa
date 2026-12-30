/**
 * The notes of a completed profile (project-file-index spec), as a projection of its resolution with no model call.
 *
 * A group has one note, thus thousands of equal files give one hit. A file or a dataset has a note when an agent wrote
 * one. A variation has a note too, because a person asks for "the visits" and not for a file.
 */

import { type Result, type ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { DataProfileItem, DataProfileResult, DataProfileVariation, DataProfileVariationPlace } from "../contracts/data-profile.js";
import { describeDbError, type Connectable, type DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { presentFirst } from "../lib/present.js";
import { freeKey, slugify } from "../lib/slug.js";
import { embeddedText, embedNotes, noteText, type NoteToEmbed } from "../notes/embed-notes.js";
import type { EmbeddingProvider } from "../providers/types.js";
import type { Querier } from "../state/db.js";
import { updateIndexRootFacts, type FactsHolder, type NotesLanding } from "../state/index-root-profiles.js";
import {
    hasUnembeddedNote,
    queryEmbeddedDigests,
    readDescribedGroups,
    readProfileWords,
    replaceProfileNotes,
    setListedGroups,
    type NoteWrite,
    type ProfileNote,
} from "../state/file-notes.js";
import { isItemPath } from "../state/file-rows.js";
import { writeListedColumns, writeListedKeys } from "../state/listed-files.js";
import { isParquetFile, isTableFile, readColumnsOf, type ReadColumns } from "../workspace/table-columns.js";
import type { ReadAccess } from "../workspace/read-access.js";
import type { WordsOnFile, WordsOnGroup } from "./data-profile-absorb.js";
import type { KeyedFile } from "./index-root-items.js";
import { belowRoot, canonicalRootOf } from "./listed-items.js";

/** A key that the host made for a listed file. `path` is canonical, and `version` is that of the listing. */
export type MadeKey = { readonly path: string; readonly version: string; readonly fileKey: string };

/** A result, with the files of each of its items by the id of the item. */
export type ProfileFacts = { readonly result: DataProfileResult; readonly memberPaths: ReadonlyMap<string, readonly string[]> };

/** A completed profile. `"empty"`: it covers no file. */
export type NotedProfile = (ProfileFacts & { readonly madeKeys: readonly MadeKey[] }) | "empty";

type Columns = ReadonlyMap<string, ReadColumns>;

/** Gives the path of a file below its index root, or `undefined` for a path outside it. */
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

function dimensionNote({ name, seenIn }: DataProfileVariation, used: Set<string>): NoteToEmbed<ProfileNote> {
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
    const key = path === undefined ? "" : `${FOLDER_GROUP}${path}`;
    return isItemPath(key) ? key : undefined;
}

/** What the group key of a folder that an agent calls a dataset starts with. The rest is its path below the root. */
const FOLDER_GROUP = "dataset/";

/** The id of the item whose files have the group `key`. */
export function itemIdOf(indexRootId: string, key: string): string {
    return key.startsWith(FOLDER_GROUP) ? `${FOLDER_GROUP}${canonicalRootOf(indexRootId)}/${key.slice(FOLDER_GROUP.length)}` : key;
}

/** The group key of the item `id`: the inverse of {@link itemIdOf}. */
function groupKeyOfId(indexRootId: string, id: string): string {
    const folder = `${FOLDER_GROUP}${canonicalRootOf(indexRootId)}/`;
    return id.startsWith(folder) ? `${FOLDER_GROUP}${id.slice(folder.length)}` : id;
}

/** The one file of a group whose header speaks for the group: the file that the scan read, else the first table. */
function headerPathOf(item: DataProfileItem, members: readonly string[]): string | undefined {
    const read = item.facts.header?.path;
    return read !== undefined && isTableFile(read) ? read : members.find(isTableFile);
}

function itemNotes(item: DataProfileItem, members: readonly string[], below: Below, columns: Columns): NoteToEmbed<ProfileNote>[] {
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
            const { fileKey } = target;
            if (path === undefined || note === null || fileKey === null) return [];
            return [
                {
                    note: { target: "item", fileKey, note },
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

/** The tables whose columns a search has: one file of each group, and each file that `ownsColumns`. */
function tablesOf({ result, memberPaths }: ProfileFacts, below: Below, ownsColumns: (item: DataProfileItem) => boolean): string[] {
    return result.items.flatMap((item) => {
        const members = memberPaths.get(item.id) ?? [];
        if (groupKeyOf(item, members, below) !== undefined) return headerPathOf(item, members) ?? [];
        return item.target.kind === "file" && ownsColumns(item) ? [item.target.path] : [];
    });
}

/** The notes of a profile, and the group of each file. */
export function profileNotes(
    profile: NotedProfile,
    below: Below,
    columns: Columns,
): { readonly notes: NoteToEmbed<ProfileNote>[]; readonly groups: { readonly path: string; readonly key: string }[] } {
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

/** The words of the newest groups of the index root that `result` does not describe, because they matched no file at its save. */
export function readWordsOnLostGroups(q: Querier, indexRootId: string, result: DataProfileResult | null): ResultAsync<WordsOnGroup[], DbError> {
    const described = (result?.items ?? []).flatMap(({ id, note }) => (note === null ? [] : [groupKeyOfId(indexRootId, id)]));
    return readDescribedGroups(q, indexRootId, described).map((groups) =>
        groups.map(({ key, name, note }) => ({ id: itemIdOf(indexRootId, key), name, note })),
    );
}

/** The words that a profile wrote on the files that the index root lists, also the profile of another drive. */
export function readWordsOnFiles(q: Querier, indexRootId: string): ResultAsync<WordsOnFile[], DbError> {
    const root = canonicalRootOf(indexRootId);
    return readProfileWords(q, indexRootId).map((words) => words.map(({ path, isDataset, note }) => ({ path: `${root}/${path}`, isDataset, note })));
}

/**
 * The result with a key for each described file and dataset that had none, because their words hang on it. `madeKeys` holds
 * these keys, for the listed rows. A folder that no
 * metadata proves has no key, and its words are a group note. `isWhole` is false when a later attempt can give a key
 * that this one did not: a file that the host does not have is no such case.
 */
export async function withKeysOfNotedFiles(args: {
    readonly readAccess: ReadAccess;
    readonly session: AgentSession;
    readonly result: DataProfileResult;
    /** The files of the listing by path. */
    readonly files: ReadonlyMap<string, KeyedFile>;
    readonly logger: Logger;
}): Promise<{ readonly result: DataProfileResult; readonly madeKeys: readonly MadeKey[]; readonly isWhole: boolean }> {
    const { readAccess, session, result, files, logger } = args;
    const noted = result.items.flatMap(({ target, note }) => {
        if (note === null || target.kind === "group" || target.kind === "unclassified" || target.fileKey !== null) return [];
        const file = files.get(target.path);
        return file === undefined ? [] : [{ path: target.path, entryPath: file.entryPath, version: file.version }];
    });
    const asked = noted.flatMap(({ path, entryPath, version }) => (entryPath === null ? [] : [{ path, entryPath, version }]));
    if (noted.length === 0) return { result, madeKeys: [], isWhole: true };
    const answered = await readAccess.fileKeysOf(
        session,
        asked.map(({ entryPath }) => entryPath),
        { make: true },
    );
    if (answered.isErr()) {
        logger.warn("the host gave no key for the described files, thus their words are in the stored profile only", {
            files: noted.map(({ path }) => path),
            ...logger.errorFields(answered.error.cause),
        });
        return { result, madeKeys: [], isWhole: false };
    }
    const madeKeys: MadeKey[] = [];
    const absent = new Set<string>();
    for (const [index, { path, version }] of asked.entries()) {
        const answer = answered.value[index];
        if (answer?.status === "key") madeKeys.push({ path, version, fileKey: answer.fileKey });
        else if (answer?.status === "none") absent.add(path);
    }
    const keys = new Map(madeKeys.map(({ path, fileKey }) => [path, fileKey] as const));
    const missing = noted.map(({ path }) => path).filter((path) => !keys.has(path));
    if (missing.length > 0) logger.warn("described files have no key, thus their words are in the stored profile only", { files: missing });
    const items = result.items.map((item) => {
        const { target } = item;
        if (target.kind === "group" || target.kind === "unclassified") return item;
        return { ...item, target: { ...target, fileKey: keys.get(target.path) ?? target.fileKey } };
    });
    return { result: { ...result, items }, madeKeys, isWhole: missing.every((path) => absent.has(path)) };
}

/** The words on files before the notes on groups, and the words in the byte order of their keys. */
function byLockOrder({ note: a }: NoteToEmbed<ProfileNote>, { note: b }: NoteToEmbed<ProfileNote>): number {
    if (a.target === "item" && b.target === "item") return Buffer.compare(Buffer.from(a.fileKey), Buffer.from(b.fileKey));
    return Number(b.target === "item") - Number(a.target === "item");
}

/**
 * Prepare the notes of the profile of one index root, and give their {@link NotesLanding}: the replace of the notes and the
 * group of each file, for the transaction of the end. The keys that the host made, the columns that the harness read, and
 * the vectors come before it, thus no lock is held during a read of a file or a request to the embedding provider. A
 * failure of a key or of the columns goes to the log and never fails the profile.
 *
 * Only a text that the store has no vector of goes to the embedding provider. The landing gives `true` when each part
 * landed and the store holds a vector for each text.
 */
export async function prepareProfileNotes(args: {
    readonly pool: Querier;
    readonly embedding: EmbeddingProvider;
    readonly readAccess: ReadAccess;
    readonly indexRootId: string;
    readonly session: AgentSession;
    readonly profile: NotedProfile;
    /** The listing behind the profile does not prove that the files of the other notes are gone. */
    readonly keepsOlder: boolean;
    /** The folders of the known analyses, below the root. No profile describes a file there, thus its words stay. */
    readonly outputFolders: readonly string[];
    /** The caller stopped during a read of Parquet, thus a read here could stop the process again. */
    readonly skipParquet?: boolean;
    readonly logger: Logger;
}): Promise<NotesLanding> {
    const { pool, embedding, readAccess, indexRootId, session, profile, keepsOlder, outputFolders, skipParquet = false, logger } = args;
    const root = canonicalRootOf(indexRootId);
    const lost: string[] = [];
    const failed = (part: string) => (error: DbError) => {
        lost.push(part);
        logger.warn("a part of the notes of the profile did not land", { part, reason: describeDbError(error), ...logger.errorFields(error.cause) });
    };
    const below: Below = (path) => (path.startsWith(`${root}/`) ? belowRoot(root, path) : undefined);
    const tables = profile === "empty" ? [] : tablesOf(profile, below, ({ note }) => note !== null);
    const asked = tables.filter((path) => !skipParquet || !isParquetFile(path));
    if (asked.length < tables.length) {
        lost.push("headers");
        logger.warn("a restart skips the headers of Parquet, thus the next attempt reads them", { files: tables.length - asked.length });
    }
    const columns: Columns = await readColumnsOf(readAccess, session, asked, logger);
    const { notes, groups } = profileNotes(profile, below, columns);

    const ignore = (): void => undefined;
    // A search finds the words of a file by the key of its listed row.
    const madeKeys = (profile === "empty" ? [] : profile.madeKeys).flatMap((made) => {
        const path = below(made.path);
        return path === undefined ? [] : [{ ...made, path }];
    });
    (await writeListedKeys(pool, indexRootId, madeKeys)).match(ignore, failed("keys"));
    (await writeListedColumns(pool, indexRootId, [...columns.values()])).match(ignore, failed("columns"));
    // With no digests, each text goes to the provider again. That costs less than the work of the model, which the end can still store.
    const digests =
        notes.length === 0
            ? new Map<string, string>()
            : (await queryEmbeddedDigests(pool, indexRootId)).match(
                  (stored) => stored,
                  (error) => {
                      logger.warn("the digests of the stored notes did not read, thus each note gets a new vector", {
                          reason: describeDbError(error),
                          ...logger.errorFields(error.cause),
                      });
                      return new Map<string, string>();
                  },
              );
    // One transaction locks the words of all pages, thus their order over the pages is the lock order of `unlisted-keys.ts`.
    const pages: NoteWrite<ProfileNote>[][] = [];
    for await (const page of embedNotes({ embedding, logger }, session, [...notes].sort(byLockOrder), digests)) pages.push(page);
    return (client) =>
        replaceProfileNotes(client, indexRootId, pages, { keepsOlder, outputFolders }).andThen(({ written, refused, deleted, generation }) =>
            setListedGroups(client, indexRootId, groups, generation)
                .andThen(() => hasUnembeddedNote(client, indexRootId, generation))
                .map((unembedded) => {
                    logger.info("the notes of the profile landed", { written, refused, deleted });
                    return lost.length === 0 && !unembedded;
                }),
        );
}

/**
 * Save the facts of an index root: its result, and the columns and the groups for a search. It changes no words, computes
 * no embedding, and gives `false` when the holder no longer holds the row.
 */
export async function saveProfileFacts(
    args: {
        readonly pool: Querier & Connectable;
        readonly readAccess: ReadAccess;
        readonly indexRootId: string;
        readonly session: AgentSession;
        readonly holder: FactsHolder;
        /** The files of the listing behind the facts, by path. */
        readonly files: ReadonlyMap<string, KeyedFile>;
        /** The caller stopped during a read of Parquet, thus a read here could stop the process again. */
        readonly skipParquet?: boolean;
        readonly logger: Logger;
    },
    facts: ProfileFacts,
): Promise<Result<boolean, DbError>> {
    const { pool, readAccess, indexRootId, session, holder, files, skipParquet = false, logger } = args;
    const root = canonicalRootOf(indexRootId);
    const below: Below = (path) => (path.startsWith(`${root}/`) ? belowRoot(root, path) : undefined);
    const tables = tablesOf(facts, below, () => true).filter((path) => !skipParquet || !isParquetFile(path));
    const read = await readColumnsOf(readAccess, session, tables, logger);
    const columns = new Map([...read].filter(([path, { version }]) => files.get(path)?.version === version));
    const { notes, groups: members } = profileNotes({ ...facts, madeKeys: [] }, below, columns);
    const groups = notes.flatMap(({ note }) => (note.target === "group" && note.note === null ? [note] : []));
    const headers = [
        ...facts.result.items.flatMap(({ target, note, facts: { header } }) =>
            target.kind === "group" && note === null && header !== null ? [header.path] : [],
        ),
        ...groups.flatMap(({ header }) => (header === null ? [] : [`${root}/${header.path}`])),
    ];
    const versions = new Map(
        headers.flatMap((canonical) => {
            const path = below(canonical);
            const version = files.get(canonical)?.version;
            return path === undefined || version === undefined ? [] : [[path, version] as const];
        }),
    );
    return updateIndexRootFacts(pool, indexRootId, holder, facts.result, { columns: [...columns.values()], groups, members, versions });
}
