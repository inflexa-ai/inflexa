import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { listBelow, openBelow } from "@inflexa-ai/harness/workspace/confined-open.js";
import { randomUUIDv7 } from "bun";
import { ok, err, ResultAsync, type Result } from "neverthrow";
import PQueue from "p-queue";

import type { DbError } from "../../db/errors.ts";
import { addFileKey, settleFileKeys, type NewFileKey } from "../../db/primary_mutation.ts";
import { listFileKeys, listItemsOfSource, listStagedAt, listStagedSince, STAGED_FILE_PAGE, type WalkItem } from "../../db/primary_query.ts";
import type { FileKeyFact, FileKeyOwner, FileKeyRow } from "../../types/file_key.ts";

/** How many files one call looks at together. */
const LOOK_WIDTH = 16;

/** What an `lstat` shows of a file: enough to know it again after a rename. */
type Seen = {
    /** `null` when the file system gives no birth time, and then only the path names the file. */
    readonly identity: string | null;
    readonly names: bigint;
    readonly sizeBytes: number;
    readonly mtimeNs: bigint;
};

/** The staged entries of a source: the files that an agent reads. */
export function stagedDirIn(sourcesDir: string, sourceId: string): string {
    return join(sourcesDir, sourceId, "files");
}

/** A file that a person has open: its path in its owner, and where the person has it, below a folder that the owner holds. */
export type KeyPlace = {
    readonly path: string;
    readonly root: string;
    readonly below: string;
    /** The project holds only this file of `root`, and not the files beside it. */
    readonly alone: boolean;
};

/** A file below a folder that a person or a sandbox can write. */
type Place = { readonly root: string; readonly below: string };

/** How many files of a folder a search for a renamed file looks at. In a larger folder, a new file at an old path counts as a save. */
const MAX_BESIDE = 2_000;

/**
 * The inode and the birth time. Both stay through a rename, an edit in place, and the hard link that a pass makes. Each
 * copy gets others, and so does a save that replaces the file. The device is left out, because an external drive gets a
 * new one when it connects again.
 */
function identityOf(facts: BigIntStats): string | null {
    return facts.birthtimeNs > 0n && facts.ino > 0n ? `${facts.ino.toString(36)}-${facts.birthtimeNs.toString(36)}` : null;
}

function seenOf(facts: BigIntStats): Seen {
    return { identity: identityOf(facts), names: facts.nlink, sizeBytes: Number(facts.size), mtimeNs: facts.mtimeNs };
}

/** Look at files. A path with a link in it is no file of its folder. */
async function lookAll(places: readonly Place[]): Promise<(Seen | null)[]> {
    const look = ({ root, below }: Place): Promise<Seen | null> =>
        openBelow(root, below, "file", ({ handle }) => handle.stat({ bigint: true })).match(
            (opened) => (opened.kind === "ok" ? seenOf(opened.value) : null),
            () => null,
        );
    const queue = new PQueue({ concurrency: LOOK_WIDTH });
    return Promise.all(places.map((place) => queue.add(() => look(place))));
}

const allBelow = (root: string, paths: readonly string[]): Place[] => paths.map((below) => ({ root, below }));

/** Look at staged entries. Only the server writes them, thus a plain look is safe, and a pass can have many of them. */
export async function lookAtStaged(entries: readonly string[]): Promise<(Seen | null)[]> {
    const look = async (path: string): Promise<Seen | null> => {
        const facts = await lstat(path, { bigint: true }).catch(() => null);
        return facts?.isFile() === true ? seenOf(facts) : null;
    };
    const queue = new PQueue({ concurrency: LOOK_WIDTH });
    return Promise.all(entries.map((path) => queue.add(() => look(path))));
}

/** Where the original of a staged entry is, by the items of the source. */
type OriginalOf = (path: string) => Place | null;

function originalsOf(sourceId: string): Result<OriginalOf, DbError> {
    const items = new Map<string, WalkItem>();
    for (let after = ""; ;) {
        const page = listItemsOfSource(sourceId, after, STAGED_FILE_PAGE);
        if (page.isErr()) return err(page.error);
        for (const item of page.value) items.set(item.entry, item);
        const last = page.value.at(-1);
        if (last === undefined || page.value.length < STAGED_FILE_PAGE) break;
        after = last.walkKey;
    }
    return ok((path) => {
        const file = items.get(path);
        if (file !== undefined && !file.isDir) return { root: dirname(file.path), below: basename(file.path) };
        for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
            const folder = items.get(path.slice(0, end));
            if (folder?.isDir === true) return { root: folder.path, below: path.slice(end + 1) };
        }
        return null;
    });
}

/**
 * The identities of the originals of entries that are copies, in the order of the paths. `null`: the original is not
 * there, or it is not the file that the pass copied, because a person changed the path after the pass.
 */
async function identitiesOfCopies(sourceId: string, originalOf: OriginalOf, paths: readonly string[]): Promise<Result<(string | null)[], DbError>> {
    if (paths.length === 0) return ok([]);
    const listed = listStagedAt(sourceId, paths);
    if (listed.isErr()) return err(listed.error);
    const records = new Map(listed.value.map((record) => [record.path, record]));
    const places = paths.map(originalOf);
    const looks = await lookAll(places.filter((place) => place !== null));
    const seen = places.map((place) => (place === null ? null : (looks.shift() ?? null)));
    return ok(
        paths.map((path, at) => {
            const [original, record] = [seen[at], records.get(path)];
            if (original == null || record === undefined) return null;
            return original.sizeBytes === record.sizeBytes && original.mtimeNs.toString() === record.mtimeNs ? original.identity : null;
        }),
    );
}

/** A staged entry with the identity of the file of the person, or `null` when nothing shows it. */
type Entry = { readonly identity: string | null };

/** The identity of each entry, in the order of `entries`. An entry that is a copy has the one of its original. */
async function entriesOf(
    sourceId: string,
    originalOf: OriginalOf,
    paths: readonly string[],
    seen: readonly (Seen | null)[],
): Promise<Result<(Entry | null)[], DbError>> {
    const isCopy = (at: number): boolean => seen[at]?.names === 1n;
    const copies = await identitiesOfCopies(
        sourceId,
        originalOf,
        paths.filter((_, at) => isCopy(at)),
    );
    if (copies.isErr()) return err(copies.error);
    const left = [...copies.value];
    return ok(seen.map((entry, at) => (entry === null ? null : { identity: isCopy(at) ? (left.shift() ?? null) : entry.identity })));
}

/** A path and the identity of the file there. */
type At = readonly [path: string, identity: string];

/**
 * The other path of the file with an identity, or `null`: among the `asked` files, or in the folder of `path` below
 * `root`. It reads each folder one time. A folder that cannot be listed is a rejection, because the file can be in it.
 */
function elsewhereIn(root: string, asked: readonly At[] = []): (path: string, identity: string) => Promise<string | null> {
    const folders = new Map<string, Promise<readonly At[]>>();
    const read = async (folder: string): Promise<readonly At[]> => {
        const listed = await listBelow(root, folder, { from: "", limit: MAX_BESIDE });
        if (listed.isErr()) throw new Error(`the folder of a file was not listed: ${folder}`, { cause: listed.error });
        if (listed.value.kind !== "ok" || listed.value.value.next !== null) return [];
        const paths = listed.value.value.entries.flatMap(({ type, name }) => (type === "file" ? [folder === "" ? name : `${folder}/${name}`] : []));
        return atOf(paths, await lookAll(allBelow(root, paths)));
    };
    return async (path, identity) => {
        const isOther = ([at, other]: At): boolean => other === identity && at !== path;
        const among = asked.find(isOther);
        if (among !== undefined) return among[0];
        const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
        const beside = folders.get(folder) ?? read(folder);
        folders.set(folder, beside);
        return (await beside).find(isOther)?.[0] ?? null;
    };
}

function atOf(paths: readonly string[], seen: readonly ({ readonly identity: string | null } | null)[]): At[] {
    return paths.flatMap((path, at): At[] => {
        const identity = seen[at]?.identity;
        return identity == null ? [] : [[path, identity]];
    });
}

type Known = {
    readonly byKey: ReadonlyMap<string, FileKeyRow>;
    readonly byIdentity: ReadonlyMap<string, FileKeyRow>;
    readonly byPath: ReadonlyMap<string, FileKeyRow>;
};

function knownOf(rows: readonly FileKeyRow[]): Known {
    return {
        byKey: new Map(rows.map((row) => [row.key, row])),
        byIdentity: new Map(rows.flatMap((row) => (row.identity === null ? [] : [[row.identity, row] as const]))),
        byPath: new Map(rows.filter((row) => row.goneAt === null).map((row) => [row.path, row])),
    };
}

/** The row of a file, or no row with the row of another file that is at its path. */
type Found = { readonly row: FileKeyRow } | { readonly row: null; readonly over: NewFileKey["over"] };

/**
 * The row of a file. A save that replaces the file and a new file at the path of a renamed one look the same at the
 * path. The renamed file still has its identity at another path, thus the row of the path is not the one of the file here.
 */
async function rowOf(known: Known, path: string, seen: Entry | null, elsewhere: (identity: string) => Promise<string | null>): Promise<Found> {
    const same = seen?.identity == null ? undefined : known.byIdentity.get(seen.identity);
    if (same !== undefined) return { row: same };
    const atPath = known.byPath.get(path);
    if (atPath === undefined) return { row: null, over: null };
    if (atPath.identity === null || seen === null) return { row: atPath };
    const movedTo = await elsewhere(atPath.identity);
    return movedTo === null ? { row: atPath } : { row: null, over: { key: atPath.key, movedTo } };
}

/**
 * The key of each path of an owner, in the order of the paths, or `null` for a file with none. It writes nothing.
 * `directory` holds the files that an agent reads: the staged entries of a source, or the workspace of an analysis.
 *
 * A linked entry with no row has its identity as its key, thus the harness follows a rename also for a file with no
 * region. An entry that is a copy has the identity of the copy, which goes with the next copy, thus it has no key.
 */
export async function findFileKeys(owner: FileKeyOwner, directory: string, paths: readonly string[]): Promise<Result<(string | null)[], DbError>> {
    const rows = listFileKeys(owner);
    if (rows.isErr()) return err(rows.error);
    const known = knownOf(rows.value);
    const seen = await lookAll(allBelow(directory, paths));
    const elsewhere = elsewhereIn(directory, atOf(paths, seen));
    const keys: (string | null)[] = [];
    for (const [at, path] of paths.entries()) {
        const file = seen[at] ?? null;
        const { row } = await rowOf(known, path, file, (identity) => elsewhere(path, identity));
        const own = file !== null && lasts(owner, file) ? file.identity : null;
        // After a save, a row can have as its key the identity of a file that comes back.
        keys.push(row?.key ?? (own === null || known.byKey.has(own) ? null : own));
    }
    return ok(keys);
}

/** Whether the identity of an entry stays: the next pass can replace an entry that is a copy. */
function lasts(owner: FileKeyOwner, entry: Seen): boolean {
    return owner.kind === "analysis" || entry.names > 1n;
}

/**
 * The key of each entry that an agent draws on or describes, in the order of the paths, made when it has none. `null`: no
 * file is there. `directory` is the one of {@link findFileKeys}.
 */
export function makeFileKeys(owner: FileKeyOwner, directory: string, paths: readonly string[]): Promise<Result<(string | null)[], DbError>> {
    return untilNoRace(() => tryFileKeys(owner, directory, paths));
}

/** What a look decided, or `"raced"`: another call added a row while this one looked, thus nothing that it saw is sure. */
type Attempt<T> = Result<T | "raced", DbError>;

/** The most attempts of one call. Each race needs another call that added a row at the same moment. */
const MAX_ATTEMPTS = 20;

/** Each attempt looks at the disk and the rows again, because a decision on an older look can take the row of a living file. */
async function untilNoRace<T>(attempt: () => Promise<Attempt<T>>): Promise<Result<T, DbError>> {
    for (let count = 0; count < MAX_ATTEMPTS; count++) {
        const made = await attempt();
        if (made.isErr()) return err(made.error);
        if (made.value !== "raced") return ok(made.value);
    }
    return err({ type: "query_failed", op: "makeFileKeys", cause: new Error(`other calls added keys during each of ${MAX_ATTEMPTS} attempts`) });
}

async function tryFileKeys(owner: FileKeyOwner, directory: string, paths: readonly string[]): Promise<Attempt<(string | null)[]>> {
    const seen = await lookAll(allBelow(directory, paths));
    const entries =
        owner.kind === "analysis"
            ? ok(seen)
            : await originalsOf(owner.id).asyncAndThen((originalOf) => new ResultAsync(entriesOf(owner.id, originalOf, paths, seen)));
    if (entries.isErr()) return err(entries.error);
    const rows = listFileKeys(owner);
    if (rows.isErr()) return err(rows.error);
    const elsewhere = elsewhereIn(directory, atOf(paths, entries.value));
    let known = knownOf(rows.value);
    const keys: (string | null)[] = [];
    for (const [at, path] of paths.entries()) {
        const entry = entries.value[at] ?? null;
        if (entry === null) {
            keys.push(null);
            continue;
        }
        const found = await rowOf(known, path, entry, (identity) => elsewhere(path, identity));
        const key = keyOf(owner, path, entry.identity, known, found);
        if (key.isErr()) return err(key.error);
        if (key.value === "raced") return ok("raced");
        keys.push(key.value);
        if (found.row !== null) continue;
        const now = listFileKeys(owner);
        if (now.isErr()) return err(now.error);
        known = knownOf(now.value);
    }
    return ok(keys);
}

/**
 * The key of the file that a person has open, or `null` when it has no region yet. It writes nothing. The person can
 * be ahead of the last pass, thus the file of the person decides and not the staged entry.
 */
export async function keyOfOpenFile(owner: FileKeyOwner, place: KeyPlace, stagedDir: string | null): Promise<Result<string | null, DbError>> {
    const rows = listFileKeys(owner);
    if (rows.isErr()) return err(rows.error);
    const [seen] = await lookAll([place]);
    return ok((await rowOfOpenFile(knownOf(rows.value), place, seen ?? null, stagedDir)).row?.key ?? null);
}

/** The key of the file that a person has open, made when it has none. `null`: there is no file to draw on. */
export function makeKeyOfOpenFile(owner: FileKeyOwner, place: KeyPlace, stagedDir: string | null): Promise<Result<string | null, DbError>> {
    return untilNoRace(() => tryKeyOfOpenFile(owner, place, stagedDir));
}

async function tryKeyOfOpenFile(owner: FileKeyOwner, place: KeyPlace, stagedDir: string | null): Promise<Attempt<string | null>> {
    const [seen] = await lookAll([place]);
    if (seen === undefined || seen === null) return ok(null);
    const rows = listFileKeys(owner);
    if (rows.isErr()) return err(rows.error);
    const known = knownOf(rows.value);
    return keyOf(owner, place.path, seen.identity, known, await rowOfOpenFile(known, place, seen, stagedDir));
}

async function rowOfOpenFile(known: Known, place: KeyPlace, seen: Seen | null, stagedDir: string | null): Promise<Found> {
    // The path in the owner ends with the path below `root`.
    const above = place.path.slice(0, place.path.length - place.below.length);
    const found = await rowOf(known, place.path, seen, async (identity) => {
        const other = place.alone ? null : await elsewhereIn(place.root)(place.below, identity);
        return other === null ? null : above + other;
    });
    const { row } = found;
    if (row === null || seen === null || stagedDir === null || row.identity === null || row.identity === seen.identity) return found;
    // The person can also move the file to another folder. The staged entry then still holds it, and it has a second name.
    const [staged] = await lookAtStaged([join(stagedDir, place.path)]);
    return staged?.identity === row.identity && staged.names > 1n ? { row: null, over: { key: row.key, movedTo: null } } : found;
}

/** The key of a file, made when it has no row. */
function keyOf(owner: FileKeyOwner, path: string, identity: string | null, known: Known, found: Found): Attempt<string> {
    if (found.row !== null) return ok(found.row.key);
    // After a save, a row can have as its key the identity of a file that comes back.
    const key = identity === null || known.byKey.has(identity) ? randomUUIDv7() : identity;
    return addFileKey(owner, { key, path, identity, over: found.over }).map((added) => (added.key === key ? key : "raced"));
}

/**
 * Bring the rows of a source up to date after a pass. `since` is a time before each pass that no call settled yet: a file
 * that a person renamed has a new record since then. A file is known only by its identity. When a look does not show the
 * identity of an entry, for example on a disk that is not connected, the row of its path stays as it is.
 */
export async function settleKeysOfSource(sourceId: string, stagedDir: string, since: number): Promise<Result<number, DbError>> {
    const rows = listFileKeys({ kind: "index_root", id: sourceId });
    if (rows.isErr()) return err(rows.error);
    if (rows.value.length === 0) return ok(0);
    const originals = originalsOf(sourceId);
    if (originals.isErr()) return err(originals.error);
    const look = async (paths: readonly string[]): Promise<Result<(Entry | null)[], DbError>> =>
        entriesOf(sourceId, originals.value, paths, await lookAtStaged(paths.map((path) => join(stagedDir, path))));
    const { byIdentity } = knownOf(rows.value);
    /** The new path of each file with a new record, or `null` for two names of one file. */
    const moved = new Map<string, string | null>();
    let isEachShown = true;
    for (let after: string | null = null; byIdentity.size > 0;) {
        const page = listStagedSince(sourceId, since, after);
        if (page.isErr()) return err(page.error);
        const looks = await look(page.value);
        if (looks.isErr()) return err(looks.error);
        for (const [at, path] of page.value.entries()) {
            const identity = looks.value[at]?.identity ?? null;
            if (identity === null) isEachShown = false;
            const row = identity === null ? undefined : byIdentity.get(identity);
            if (row !== undefined) moved.set(row.key, moved.has(row.key) ? null : path);
        }
        if (page.value.length < STAGED_FILE_PAGE) break;
        after = page.value.at(-1) ?? null;
    }

    const placed: FileKeyFact[] = [];
    const stay: FileKeyFact[] = [];
    for (let from = 0; from < rows.value.length; from += STAGED_FILE_PAGE) {
        const part = rows.value.slice(from, from + STAGED_FILE_PAGE);
        const here = await look(part.map((row) => row.path));
        if (here.isErr()) return err(here.error);
        for (const [at, { key, path, identity, goneAt }] of part.entries()) {
            const entry = here.value[at] ?? null;
            // Two names of one file, and none is the known one: no path is sure.
            const to = identity !== null && entry?.identity === identity ? path : (moved.get(key) ?? null);
            if (to !== null) placed.push({ key, path: to, identity });
            // A save replaced the known file, because no name of the source has it. When a new entry does not show its
            // identity, it can be the known file, thus the row keeps the identity that finds it.
            else if (entry !== null && goneAt === null) stay.push({ key, path, identity: (isEachShown ? entry.identity : null) ?? identity });
        }
    }
    // The first fact of a path counts, thus a file that moved to a path is stronger than the one that was there.
    return settleFileKeys(sourceId, [...placed, ...stay]);
}
