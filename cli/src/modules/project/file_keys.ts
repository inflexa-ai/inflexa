import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { listBelow, openBelow } from "@inflexa-ai/harness/workspace/confined-open.js";
import { randomUUIDv7 } from "bun";
import { ok, err, type Result } from "neverthrow";
import PQueue from "p-queue";

import type { DbError } from "../../db/errors.ts";
import { addFileKey, settleFileKeys, type NewFileKey } from "../../db/primary_mutation.ts";
import { listFileKeys, listStagedSince, STAGED_FILE_PAGE } from "../../db/primary_query.ts";
import type { FileKeyFact, FileKeyOwner, FileKeyRow } from "../../types/file_key.ts";

/** How many files one call looks at together. */
const LOOK_WIDTH = 16;

/** What an `lstat` shows of a file: enough to know it again after a rename. */
type Seen = {
    /** `null` when the file system gives no birth time, and then only the path and the content name the file. */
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

/** Look at files below a folder that a person or a sandbox can write. A path with a link in it is no file of the folder. */
async function lookAll(root: string, paths: readonly string[]): Promise<(Seen | null)[]> {
    const look = (path: string): Promise<Seen | null> =>
        openBelow(root, path, "file", ({ handle }) => handle.stat({ bigint: true })).match(
            (opened) => (opened.kind === "ok" ? seenOf(opened.value) : null),
            () => null,
        );
    const queue = new PQueue({ concurrency: LOOK_WIDTH });
    return Promise.all(paths.map((path) => queue.add(() => look(path))));
}

/** Look at staged entries. Only the server writes them, thus a plain look is safe, and a pass can have many of them. */
async function lookAtStaged(stagedDir: string, paths: readonly string[]): Promise<(Seen | null)[]> {
    const look = async (path: string): Promise<Seen | null> => {
        const facts = await lstat(join(stagedDir, path), { bigint: true }).catch(() => null);
        return facts?.isFile() === true ? seenOf(facts) : null;
    };
    const queue = new PQueue({ concurrency: LOOK_WIDTH });
    return Promise.all(paths.map((path) => queue.add(() => look(path))));
}

/** The identities of the files beside the files below `root`. It reads each folder one time. */
function identitiesBeside(root: string): (path: string) => Promise<ReadonlySet<string>> {
    const folders = new Map<string, Promise<ReadonlySet<string>>>();
    const read = async (folder: string): Promise<ReadonlySet<string>> => {
        const listed = await listBelow(root, folder, { from: "", limit: MAX_BESIDE });
        if (listed.isErr() || listed.value.kind !== "ok" || listed.value.value.next !== null) return new Set();
        const files = listed.value.value.entries.filter((entry) => entry.type === "file");
        const seen = await lookAll(
            root,
            files.map(({ name }) => (folder === "" ? name : `${folder}/${name}`)),
        );
        return new Set(seen.flatMap((file) => (file?.identity == null ? [] : [file.identity])));
    };
    return (path) => {
        const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
        const known = folders.get(folder) ?? read(folder);
        folders.set(folder, known);
        return known;
    };
}

const NO_IDENTITIES: Promise<ReadonlySet<string>> = Promise.resolve(new Set<string>());

type Known = { readonly byIdentity: Map<string, FileKeyRow>; readonly byPath: Map<string, FileKeyRow> };

function learn(known: Known, row: FileKeyRow): void {
    if (row.identity !== null) known.byIdentity.set(row.identity, row);
    if (row.goneAt === null) known.byPath.set(row.path, row);
}

function knownOf(rows: readonly FileKeyRow[]): Known {
    const known: Known = { byIdentity: new Map(), byPath: new Map() };
    for (const row of rows) learn(known, row);
    return known;
}

/**
 * The row of a file. A save that replaces the file and a new file at the path of a renamed one look the same at the
 * path. The renamed file still has its identity beside the path, thus the row of the path is not the one of the file here.
 */
async function rowOf(known: Known, path: string, seen: Seen | null, beside: () => Promise<ReadonlySet<string>>): Promise<FileKeyRow | undefined> {
    const same = seen?.identity == null ? undefined : known.byIdentity.get(seen.identity);
    if (same !== undefined) return same;
    const atPath = known.byPath.get(path);
    if (atPath === undefined || atPath.identity === null || seen === null) return atPath;
    return (await beside()).has(atPath.identity) ? undefined : atPath;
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
    const seen = await lookAll(directory, paths);
    const beside = identitiesBeside(directory);
    const keys: (string | null)[] = [];
    for (const [at, path] of paths.entries()) {
        const file = seen[at] ?? null;
        const row = await rowOf(known, path, file, () => beside(path));
        keys.push(row?.key ?? (file !== null && lasts(owner, file) ? file.identity : null));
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
export async function makeFileKeys(owner: FileKeyOwner, directory: string, paths: readonly string[]): Promise<Result<(string | null)[], DbError>> {
    const seen = await lookAll(directory, paths);
    const rows = listFileKeys(owner);
    if (rows.isErr()) return err(rows.error);
    const known = knownOf(rows.value);
    const beside = identitiesBeside(directory);
    const keys: (string | null)[] = [];
    for (const [at, path] of paths.entries()) {
        const entry = seen[at] ?? null;
        if (entry === null) {
            keys.push(null);
            continue;
        }
        const file = lasts(owner, entry) ? entry : { ...entry, identity: null };
        const key = await makeKey(owner, path, { ...file, recorded: true }, known, () => rowOf(known, path, entry, () => beside(path)));
        if (key.isErr()) return err(key.error);
        keys.push(key.value);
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
    const [seen] = await lookAll(place.root, [place.below]);
    return ok((await rowOfOpenFile(knownOf(rows.value), place, seen ?? null, stagedDir))?.key ?? null);
}

/** The key of the file that a person has open, made when it has none. `null`: there is no file to draw on. */
export async function makeKeyOfOpenFile(owner: FileKeyOwner, place: KeyPlace, stagedDir: string | null): Promise<Result<string | null, DbError>> {
    const [seen] = await lookAll(place.root, [place.below]);
    if (seen === undefined || seen === null) return ok(null);
    const rows = listFileKeys(owner);
    if (rows.isErr()) return err(rows.error);
    const known = knownOf(rows.value);
    return makeKey(owner, place.path, { ...seen, recorded: false }, known, () => rowOfOpenFile(known, place, seen, stagedDir));
}

async function rowOfOpenFile(known: Known, place: KeyPlace, seen: Seen | null, stagedDir: string | null): Promise<FileKeyRow | undefined> {
    const row = await rowOf(known, place.path, seen, () => (place.alone ? NO_IDENTITIES : identitiesBeside(place.root)(place.below)));
    if (row === undefined || seen === null || stagedDir === null || row.identity === null || row.identity === seen.identity) return row;
    // The person can also move the file to another folder. The staged entry then still holds it, and it has a second name.
    const [staged] = await lookAtStaged(stagedDir, [place.path]);
    return staged?.identity === row.identity && staged.names > 1n ? undefined : row;
}

/** The key of a file, made when `find` gives no row. It adds each row that it learns to `known`. */
async function makeKey(
    owner: FileKeyOwner,
    path: string,
    file: Seen & Pick<NewFileKey, "recorded">,
    known: Known,
    find: () => Promise<FileKeyRow | undefined>,
): Promise<Result<string, DbError>> {
    const row = await find();
    if (row !== undefined) return ok(row.key);
    const { identity, sizeBytes, mtimeNs, recorded } = file;
    const key = identity ?? randomUUIDv7();
    const over = known.byPath.get(path)?.key ?? null;
    const added = addFileKey(owner, { key, path, identity, sizeBytes, mtimeNs, recorded, over });
    if (added.isErr()) return err(added.error);
    learn(known, added.value);
    // Another call added a row at the path while this one looked. It can be the row of another file, thus look again with it.
    return added.value.key === key ? ok(key) : makeKey(owner, path, file, known, find);
}

/**
 * Bring the rows of a source up to date after a pass. `since` is a time before each pass that no call settled yet: a file
 * that a person renamed has a new record since then. The records give the content, because an entry that is a copy has
 * other times than its original.
 */
export async function settleKeysOfSource(sourceId: string, stagedDir: string, since: number): Promise<Result<number, DbError>> {
    const rows = listFileKeys({ kind: "index_root", id: sourceId });
    if (rows.isErr()) return err(rows.error);
    if (rows.value.length === 0) return ok(0);
    const { byIdentity } = knownOf(rows.value);
    /** The new path of each file with a new record, or `null` for two names of one file. */
    const moved = new Map<string, string | null>();
    for (let after: string | null = null; byIdentity.size > 0;) {
        const page = listStagedSince(sourceId, since, after);
        if (page.isErr()) return err(page.error);
        const looks = await lookAtStaged(stagedDir, page.value);
        for (const [at, path] of page.value.entries()) {
            const identity = looks[at]?.identity ?? null;
            const row = identity === null ? undefined : byIdentity.get(identity);
            if (row !== undefined) moved.set(row.key, moved.has(row.key) ? null : path);
        }
        if (page.value.length < STAGED_FILE_PAGE) break;
        after = page.value.at(-1) ?? null;
    }

    const here = await lookAtStaged(
        stagedDir,
        rows.value.map((row) => row.path),
    );
    const placed: FileKeyFact[] = [];
    const stay: FileKeyFact[] = [];
    for (const [at, row] of rows.value.entries()) {
        const seen = here[at] ?? null;
        const same = seen !== null && row.identity !== null && seen.identity === row.identity;
        // Two names of one file, and none is the known one: no path is sure.
        const path = same ? row.path : (moved.get(row.key) ?? null);
        if (path !== null) placed.push({ key: row.key, path, identity: row.identity, sure: true });
        else if (seen !== null && row.goneAt === null) {
            // The known file has no name in a linked source any more, thus a save replaced it, and a file with its content is a
            // copy. An entry that is a copy proves nothing: there the content can find the file at another path.
            const linked = seen.names > 1n;
            stay.push({ key: row.key, path: row.path, identity: linked ? seen.identity : row.identity, sure: linked });
        }
    }
    // The first sure fact of a path counts, thus a file that moved to a path is stronger than the one that was there.
    const facts = [...placed, ...stay];
    return settleFileKeys(sourceId, facts);
}
