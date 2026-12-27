import { lstat } from "node:fs/promises";
import { join } from "node:path";

import type { FsError } from "@inflexa-ai/harness/lib/fs-result.js";
import { listBelow, openBelow } from "@inflexa-ai/harness/workspace/confined-open.js";
import { randomUUIDv7 } from "bun";
import { err, ok, Result } from "neverthrow";
import PQueue from "p-queue";

import type { DbError } from "../../db/errors.ts";
import { writeFileKeys } from "../../db/primary_mutation.ts";
import { getSourceState, listFileKeys, listStagedIdentities } from "../../db/primary_query.ts";
import type { FileKeyFact, FileKeyOwner, FileKeyRow } from "../../types/file_key.ts";
import { lastingIdentityOf } from "../staging/staging.ts";

/** How many files one call looks at together. */
const LOOK_WIDTH = 16;

/** How many files of a folder a search for a renamed file looks at. In a larger folder, a new file at an old path counts as a save. */
const MAX_BESIDE = 2_000;

/**
 * The files of an owner that have keys. The records of a source name the file of the person behind each staged entry, thus
 * a source needs no look at its disk. An analysis has no records, and `directory` is its workspace.
 */
export type KeyedFiles = Extract<FileKeyOwner, { kind: "index_root" }> | (Extract<FileKeyOwner, { kind: "analysis" }> & { readonly directory: string });

/** A file that a person has open: its path in its owner, and where the person has it, below a folder that the owner holds. */
export type KeyPlace = {
    readonly path: string;
    readonly root: string;
    readonly below: string;
    /** The project holds only this file of `root`, and not the files beside it. */
    readonly alone: boolean;
};

/**
 * Why no key was given or made. `out_of_scope`: a link leads out of the folder. `not_settled`: the file at the path is
 * new since the last pass, and only the end of a pass shows if it replaced the older file or came after a rename of it.
 */
export type FileKeyError =
    DbError | FsError | { readonly type: "out_of_scope"; readonly path: string } | { readonly type: "not_settled"; readonly path: string };

/** What a look at one path of a disk gives. Only a path with no file is `absent`: each doubt is `failed`. */
type Look =
    /** `identity` is `null` when the file system gives none. */
    | { readonly kind: "seen"; readonly identity: string | null; readonly names: bigint }
    | { readonly kind: "absent" }
    | { readonly kind: "failed"; readonly error: FileKeyError };

/** The staged entries of a source: the files that an agent reads. */
export function stagedDirIn(sourcesDir: string, sourceId: string): string {
    return join(sourcesDir, sourceId, "files");
}

async function lookAt(root: string, below: string): Promise<Look> {
    const opened = await openBelow(root, below, "file", ({ handle }) => handle.stat({ bigint: true }));
    if (opened.isErr()) return { kind: "failed", error: opened.error };
    switch (opened.value.kind) {
        case "ok":
            return { kind: "seen", identity: lastingIdentityOf(opened.value.value), names: opened.value.value.nlink };
        case "not_found":
            return { kind: "absent" };
        case "out_of_scope":
            return { kind: "failed", error: { type: "out_of_scope", path: below } };
        default: {
            const exhaustive: never = opened.value;
            throw new Error(`unhandled confined outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function lookAtAll(root: string, paths: readonly string[]): Promise<Look[]> {
    const queue = new PQueue({ concurrency: LOOK_WIDTH });
    return Promise.all(paths.map((below) => queue.add(() => lookAt(root, below))));
}

/** The files that are there, with the identity of each one: `null` when nothing gives it. */
type Shown = ReadonlyMap<string, string | null>;

/** What a call knows about the files of its owner. */
type View = {
    readonly shown: Shown;
    /** An identity that lives at a path that the view cannot name. */
    readonly away?: string;
    /** The paths where a new file counts as a save of the older one, when the older one is not shown. */
    readonly saves: "all" | ReadonlySet<string>;
    /** `shown` holds each file of the owner, thus a path that it lacks has no file. */
    readonly isWhole: boolean;
};

/**
 * Each row at the place of its file. The identity decides, and the path only names a file whose identity no row has. A row
 * that loses its path is not live, and it comes back with the identity of its file.
 *
 * `held` are the keys of rows that are newer than the view. They stay, and no other row gets their path.
 */
function placeRows(rows: readonly FileKeyRow[], { shown, away, saves, isWhole }: View, held: ReadonlySet<string> = new Set()): FileKeyFact[] {
    const owned = new Set(rows.flatMap((row) => row.identity ?? []));
    const pathsOf = new Map<string, string[]>();
    for (const [path, identity] of shown) {
        if (identity !== null && owned.has(identity)) pathsOf.set(identity, [...(pathsOf.get(identity) ?? []), path]);
    }
    const heldPaths = new Set(rows.filter((row) => held.has(row.key) && row.goneAt === null).map((row) => row.path));

    return rows.map(({ key, path, identity, goneAt }): FileKeyFact => {
        const row = { key, path, identity, isLive: goneAt === null };
        if (held.has(key)) return row;
        const lost = { ...row, isLive: false };
        const paths = identity === null ? undefined : pathsOf.get(identity);
        if (paths !== undefined) {
            const to = paths.includes(path) ? path : (paths[0] ?? path);
            return heldPaths.has(to) ? lost : { ...row, path: to, isLive: true };
        }
        if (!row.isLive) return row;
        const here = shown.get(path);
        if (here === undefined) return isWhole ? lost : row;
        if (here === null) return row;
        if (owned.has(here) || (identity !== null && identity === away)) return lost;
        if (saves !== "all" && !saves.has(path)) return row;
        owned.add(here);
        return { ...row, identity: here };
    });
}

/** The live rows change only where a row of `added` needs a path: the chain of the rows that make room for each other. */
function roomFor(added: readonly FileKeyFact[], before: readonly FileKeyRow[], placed: readonly FileKeyFact[]): FileKeyFact[] {
    const byPath = new Map(before.flatMap((row, at) => (row.goneAt === null ? [[row.path, placed[at]] as const] : [])));
    const room: FileKeyFact[] = [];
    const paths = added.map((row) => row.path);
    for (let path = paths.pop(); path !== undefined; path = paths.pop()) {
        const row = byPath.get(path);
        if (row === undefined) continue;
        byPath.delete(path);
        room.push(row);
        if (row.isLive) paths.push(row.path);
    }
    return room;
}

function changed(before: readonly FileKeyRow[], placed: readonly FileKeyFact[]): FileKeyFact[] {
    return placed.filter((row, at) => {
        const old = before[at];
        return old === undefined || old.path !== row.path || old.identity !== row.identity || (old.goneAt === null) !== row.isLive;
    });
}

/** The keys of `paths`, in their order, and the rows that they need and that `rows` does not have. */
type Answer = { readonly keys: (string | null)[]; readonly added: FileKeyFact[] };

/**
 * The key of each path that `shown` has, and `null` for each other one. A file with no row has its identity as its key,
 * thus the harness follows a rename also for a file with no region.
 */
function answer(rows: readonly FileKeyFact[], shown: Shown, paths: readonly string[], make: boolean): Result<Answer, FileKeyError> {
    const keysTaken = new Set(rows.map((row) => row.key));
    const byIdentity = new Map(rows.flatMap((row) => (row.identity === null ? [] : [[row.identity, row] as const])));
    const byPath = new Map(rows.flatMap((row) => (row.isLive ? [[row.path, row] as const] : [])));
    const keys: (string | null)[] = [];
    const added: FileKeyFact[] = [];
    for (const path of paths) {
        const identity = shown.get(path);
        if (identity === undefined) {
            keys.push(null);
            continue;
        }
        const atPath = byPath.get(path);
        const row = (identity === null ? undefined : byIdentity.get(identity)) ?? atPath;
        if (row !== undefined) {
            const isSettled = identity === null || row.identity === null || row.identity === identity;
            if (!isSettled && make) return err({ type: "not_settled", path });
            keys.push(isSettled ? row.key : null);
            continue;
        }
        // After a save, a row can have as its key the identity of a file that comes back.
        const own = identity === null || keysTaken.has(identity) ? null : identity;
        if (!make) {
            keys.push(own);
            continue;
        }
        const fresh: FileKeyFact = { key: own ?? randomUUIDv7(), path, identity, isLive: true };
        added.push(fresh);
        keysTaken.add(fresh.key);
        byPath.set(path, fresh);
        if (identity !== null) byIdentity.set(identity, fresh);
        keys.push(fresh.key);
    }
    return ok({ keys, added });
}

/** The records of `paths` and of the files of `rows`. */
function recordsFor(sourceId: string, rows: readonly FileKeyRow[], paths: readonly string[]): Result<Shown, DbError> {
    const asked = { paths: [...paths, ...rows.map((row) => row.path)], identities: rows.flatMap((row) => row.identity ?? []) };
    return listStagedIdentities(sourceId, asked).map((records) => new Map(records.map(({ path, identity }) => [path, identity])));
}

/** A part of a disk with files of an owner. The path in the owner is `above` before the path below `root`. */
type DiskPart = { readonly root: string; readonly above: string; readonly alone: boolean };

/**
 * The files at `paths` below the root of `part`. When a live row at a path has another identity, also the files beside
 * it, because its file can have another name now. One failed look fails the call.
 */
async function lookFor({ root, above, alone }: DiskPart, rows: readonly FileKeyRow[], paths: readonly string[]): Promise<Result<Shown, FileKeyError>> {
    const shown = new Map<string, string | null>();
    const live = new Map(rows.flatMap((row) => (row.goneAt === null ? [[row.path, row] as const] : [])));
    const folders = new Set<string>();
    for (const [at, look] of (await lookAtAll(root, paths)).entries()) {
        const below = paths[at] ?? "";
        if (look.kind === "absent") continue;
        if (look.kind === "failed") {
            // A link is no file of its folder, thus it has no key, and the answer is sure.
            if (look.error.type === "out_of_scope") continue;
            return err(look.error);
        }
        shown.set(above + below, look.identity);
        const row = live.get(above + below);
        const isOther = row !== undefined && row.identity !== null && look.identity !== null && row.identity !== look.identity;
        if (isOther && !alone) folders.add(below.slice(0, Math.max(0, below.lastIndexOf("/"))));
    }
    for (const folder of folders) {
        const beside = await filesIn(root, folder);
        if (beside.isErr()) return err(beside.error);
        for (const [below, identity] of beside.value) shown.set(above + below, identity);
    }
    return ok(shown);
}

/** The files of a folder that a look saw a file in. A folder of more than {@link MAX_BESIDE} names gives none. */
async function filesIn(root: string, folder: string): Promise<Result<Shown, FileKeyError>> {
    const listed = await listBelow(root, folder, { from: "", limit: MAX_BESIDE });
    if (listed.isErr()) return err(listed.error);
    // The folder held a file a moment before, thus each answer but a listing is a doubt.
    if (listed.value.kind !== "ok") {
        return err({ type: "read_failed", op: "fileKeys.list", path: join(root, folder), cause: new Error(`the folder of a file is ${listed.value.kind}`) });
    }
    if (listed.value.value.next !== null) return ok(new Map());
    const paths = listed.value.value.entries.flatMap(({ type, name }) => (type === "file" ? [folder === "" ? name : `${folder}/${name}`] : []));
    const shown = new Map<string, string | null>();
    for (const [at, look] of (await lookAtAll(root, paths)).entries()) {
        const below = paths[at] ?? "";
        if (look.kind === "seen") shown.set(below, look.identity);
        else if (look.kind === "failed" && !(look.error.type === "out_of_scope" && (await isLink(join(root, below))))) return err(look.error);
    }
    return ok(shown);
}

/** Whether the entry itself is a link. Else a folder above it became one during the look. */
function isLink(path: string): Promise<boolean> {
    return lstat(path).then(
        (facts) => facts.isSymbolicLink(),
        () => false,
    );
}

const turns = new Map<string, Promise<unknown>>();

/**
 * Run `work` after each earlier call of the owner. A call decides on a look that takes time, thus no other call can write
 * a row during it. One process of a data home has a runtime, thus a queue in the process is enough.
 */
function inTurn<T>({ kind, id }: FileKeyOwner, work: () => Promise<T>): Promise<T> {
    const name = `${kind}:${id}`;
    const next = (turns.get(name) ?? Promise.resolve()).then(work, work);
    const settled = next.then(
        () => undefined,
        () => undefined,
    );
    turns.set(name, settled);
    void settled.then(() => {
        if (turns.get(name) === settled) turns.delete(name);
    });
    return next;
}

/** The rows of an owner, what is known about its files, and the rows at their places by it. */
type Placed = { readonly rows: readonly FileKeyRow[]; readonly shown: Shown; readonly placed: readonly FileKeyFact[] };

async function placedOf(files: KeyedFiles, paths: readonly string[]): Promise<Result<Placed, FileKeyError>> {
    const rows = listFileKeys(files);
    if (rows.isErr()) return err(rows.error);
    const isSource = files.kind === "index_root";
    const shown = isSource ? recordsFor(files.id, rows.value, paths) : await lookFor({ root: files.directory, above: "", alone: false }, rows.value, paths);
    if (shown.isErr()) return err(shown.error);
    // During a pass, the record of a renamed file can come after the one of the new file at its old path.
    const saves: ReadonlySet<string> = new Set(isSource ? [] : paths);
    return ok({ rows: rows.value, shown: shown.value, placed: placeRows(rows.value, { shown: shown.value, saves, isWhole: false }) });
}

/** The key of each path of an owner, in the order of the paths, or `null` for a path with no file or with no sure key. It writes nothing. */
export async function findFileKeys(files: KeyedFiles, paths: readonly string[]): Promise<Result<(string | null)[], FileKeyError>> {
    const find = async (): Promise<Result<(string | null)[], FileKeyError>> =>
        (await placedOf(files, paths)).andThen(({ placed, shown }) => answer(placed, shown, paths, false)).map(({ keys }) => keys);
    // The rows and the records of a source are one read of SQLite, thus a slow disk of a person never holds an agent back.
    return files.kind === "index_root" ? find() : inTurn(files, find);
}

/** The key of each file that an agent draws on or describes, in the order of the paths, made when it has none. `null`: no file is there. */
export function makeFileKeys(files: KeyedFiles, paths: readonly string[]): Promise<Result<(string | null)[], FileKeyError>> {
    return inTurn(files, async () =>
        (await placedOf(files, paths)).andThen(({ rows, shown, placed }) =>
            answer(placed, shown, paths, true).andThen(({ keys, added }) => {
                const moved = files.kind === "analysis" ? changed(rows, placed) : roomFor(added, rows, placed);
                return writeFileKeys(files, [...moved, ...added]).map(() => keys);
            }),
        ),
    );
}

/**
 * What the disk of the person shows of a file that is open. The person can be ahead of the last pass, thus the disk decides
 * and not the record. `stagedDir` holds the staged entries of a source, and is `null` for an analysis.
 */
async function placedOfOpenFile(owner: FileKeyOwner, place: KeyPlace, stagedDir: string | null): Promise<Result<Placed, FileKeyError>> {
    const rows = listFileKeys(owner);
    if (rows.isErr()) return err(rows.error);
    // The path in the owner ends with the path below `root`.
    const above = place.path.slice(0, place.path.length - place.below.length);
    const shown = await lookFor({ root: place.root, above, alone: place.alone }, rows.value, [place.below]);
    if (shown.isErr()) return err(shown.error);
    let away: string | undefined;
    const older = rows.value.find((row) => row.goneAt === null && row.path === place.path)?.identity ?? null;
    if (stagedDir !== null && older !== null && shown.value.has(place.path) && ![...shown.value.values()].includes(older)) {
        // The person can also move the file to another folder. A staged entry that is a link then still holds it, and it has a second name.
        const staged = await lookAt(stagedDir, place.path);
        if (staged.kind === "failed") return err(staged.error);
        if (staged.kind === "seen" && staged.identity === older && staged.names > 1n) away = older;
    }
    const view: View = { shown: shown.value, away, saves: new Set([place.path]), isWhole: false };
    return ok({ rows: rows.value, shown: shown.value, placed: placeRows(rows.value, view) });
}

/** The key of the file that a person has open, or `null` when it has no region yet. A file that is gone has the key of the row at its path. It writes nothing. */
export function keyOfOpenFile(owner: FileKeyOwner, place: KeyPlace, stagedDir: string | null): Promise<Result<string | null, FileKeyError>> {
    return inTurn(owner, async () =>
        (await placedOfOpenFile(owner, place, stagedDir)).andThen(({ placed, shown }) => {
            if (!shown.has(place.path)) return ok(placed.find((row) => row.isLive && row.path === place.path)?.key ?? null);
            return answer(placed, shown, [place.path], false).map(({ keys: [key = null] }) => (placed.some((row) => row.key === key) ? key : null));
        }),
    );
}

/** The key of the file that a person has open, made when it has none. `null`: there is no file to draw on. */
export function makeKeyOfOpenFile(owner: FileKeyOwner, place: KeyPlace, stagedDir: string | null): Promise<Result<string | null, FileKeyError>> {
    return inTurn(owner, async () =>
        (await placedOfOpenFile(owner, place, stagedDir)).andThen(({ rows, shown, placed }) =>
            answer(placed, shown, [place.path], true).andThen(({ keys: [key = null], added }) => {
                // In a source, the pass brings a save into the rows. A row ahead of the record would not be found by the agent.
                const moved = owner.kind === "analysis" ? changed(rows, placed) : roomFor(added, rows, placed);
                return writeFileKeys(owner, [...moved, ...added]).map(() => key);
            }),
        ),
    );
}

/**
 * Bring the rows of a source up to date with its records after a pass, and give the count of the changed rows. `before` are
 * the rows at the start of the pass. A row that changed since then can be newer than the records, thus it stays for the
 * next pass. `lostSight`: a file that the pass could not read can be the older file of a path, thus no new file there
 * counts as a save. A file that stays unreadable must not hold each save back, thus only the first pass waits.
 */
export function settleKeysOfSource(sourceId: string, before: readonly FileKeyRow[], lostSight: boolean): Promise<Result<number, DbError>> {
    const owner: FileKeyOwner = { kind: "index_root", id: sourceId };
    return inTurn(owner, () =>
        Promise.resolve(
            Result.combine([listFileKeys(owner), getSourceState(sourceId)]).andThen(([rows, state]) => {
                if (rows.length === 0) return ok(0);
                // A file that the pass could not read can be the one of a row, thus a path with no file proves nothing.
                const isWhole = state?.state.recordsWhole === true;
                const old = new Map(before.map((row) => [row.key, row]));
                const held = rows.filter((row) => !Bun.deepEquals(row, old.get(row.key))).map((row) => row.key);
                return recordsFor(sourceId, rows, []).andThen((shown) => {
                    const moved = changed(rows, placeRows(rows, { shown, saves: lostSight ? new Set() : "all", isWhole }, new Set(held)));
                    return writeFileKeys(owner, moved).map(() => moved.length);
                });
            }),
        ),
    );
}
