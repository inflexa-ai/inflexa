/**
 * The confinement of a host read below a root: one rule for an open and a listing, selected by the platform at the
 * start of the process.
 *
 * Node gives no `openat2` and no path of a descriptor. Thus each rule checks the open descriptor itself, not a path
 * before the open, and a script that swaps a directory for a symlink between a check and an open cannot move a byte
 * read outside the root:
 *
 * - Linux: the open refuses a symlink at the end of the path (`O_NOFOLLOW`). Then the link `/proc/self/fd/{fd}` gives
 *   the real path of the descriptor, which must be inside the real root. A failed read of that link is an error of the
 *   read. A listing reads the directory through that link.
 * - macOS: the open of the real root joined with the relative path refuses each symlink on the path
 *   (`O_NOFOLLOW_ANY`, never with `O_NOFOLLOW`, which gives `EINVAL` with it). Node cannot list a directory through its
 *   descriptor on macOS, thus a listing reads the real path between two opens whose device and inode must match. A
 *   double swap during a listing can show the names of another directory, never a byte of a file.
 * - Another platform keeps the check of the real path before the open.
 *
 * Each open is non-blocking, thus a named pipe does not block it, and `fstat` gives `not_found` unless the descriptor
 * has the type that the caller asks for.
 */

import { constants as fsConstants, type Dirent, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";

import { err, ok, ResultAsync, type Result } from "neverthrow";

import { errnoOf, isAbsent, type FsError } from "../lib/fs-result.js";

/** Darwin's `O_NOFOLLOW_ANY`. Node passes an unknown flag to `open(2)` as it is. */
const O_NOFOLLOW_ANY = 0x20000000;

export type ConfinementRule = "linux" | "darwin" | "realpath";

/** The rule of this process. */
export const CONFINEMENT_RULE: ConfinementRule = process.platform === "linux" ? "linux" : process.platform === "darwin" ? "darwin" : "realpath";

/** What a confined open asks for: a regular file, a directory, or either. */
export type ConfinedKind = "file" | "directory" | "any";

/** An open descriptor below a root, with its real path and its `fstat`. */
export type OpenedBelow = { readonly handle: FileHandle; readonly realPath: string; readonly stats: Stats };

export type ConfinedOutcome<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "out_of_scope" } | { readonly kind: "not_found" };

export type ListedEntry = { readonly name: string; readonly type: "file" | "directory"; readonly size?: number };

const OUT_OF_SCOPE = { kind: "out_of_scope" } as const;
const NOT_FOUND = { kind: "not_found" } as const;

function readFailed(op: string, path: string, cause: unknown): FsError {
    if (errnoOf(cause) === "EACCES" || errnoOf(cause) === "EPERM") return { type: "permission_denied", op, path, cause };
    return { type: "read_failed", op, path, cause };
}

/** A relative path below a root: no absolute path, no `.` or `..` segment, no empty segment. `""` names the root. */
function isBelow(relative: string): boolean {
    if (relative === "") return true;
    if (relative.startsWith("/") || relative.includes("\0")) return false;
    return relative.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function within(realRoot: string, realPath: string): boolean {
    return realPath === realRoot || realPath.startsWith(realRoot === sep ? sep : realRoot + sep);
}

function typeFits(stats: Stats, kind: ConfinedKind): boolean {
    if (kind === "file") return stats.isFile();
    if (kind === "directory") return stats.isDirectory();
    return stats.isFile() || stats.isDirectory();
}

/**
 * No `O_DIRECTORY`: Linux gives `ENOTDIR` for it on a symlink, which would read as an absent path, and `fstat` checks
 * the type after the open on each rule.
 */
function openFlags(rule: ConfinementRule): number {
    const base = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK;
    return rule === "darwin" ? base | O_NOFOLLOW_ANY : base | fsConstants.O_NOFOLLOW;
}

type Opened = { readonly kind: "ok"; readonly handle: FileHandle; readonly realPath: string } | typeof OUT_OF_SCOPE | typeof NOT_FOUND;

/** Open `relative` below `root` by the rule, and prove that the descriptor is inside the real root. */
async function openConfined(root: string, relative: string, rule: ConfinementRule): Promise<Result<Opened, FsError>> {
    if (!isBelow(relative)) return ok(OUT_OF_SCOPE);
    let realRoot: string;
    try {
        realRoot = await realpath(root);
    } catch (cause) {
        return isAbsent(cause) ? ok(NOT_FOUND) : err(readFailed("confined.realRoot", root, cause));
    }
    const target = relative === "" ? realRoot : join(realRoot, relative);
    if (rule === "realpath") {
        try {
            if (!within(realRoot, await realpath(target))) return ok(OUT_OF_SCOPE);
        } catch (cause) {
            return isAbsent(cause) ? ok(NOT_FOUND) : err(readFailed("confined.realPath", target, cause));
        }
    }
    let handle: FileHandle;
    try {
        handle = await open(target, openFlags(rule));
    } catch (cause) {
        if (errnoOf(cause) === "ELOOP") return ok(OUT_OF_SCOPE);
        if (isAbsent(cause)) return ok(NOT_FOUND);
        return err(readFailed("confined.open", target, cause));
    }
    if (rule !== "linux") return ok({ kind: "ok", handle, realPath: target });
    let realPath: string;
    try {
        realPath = await readlink(`/proc/self/fd/${handle.fd}`);
    } catch (cause) {
        await handle.close();
        return err(readFailed("confined.descriptorPath", target, cause));
    }
    if (!within(realRoot, realPath)) {
        await handle.close();
        return ok(OUT_OF_SCOPE);
    }
    return ok({ kind: "ok", handle, realPath });
}

/**
 * Open `relative` below `root` by the confinement rule, and give the open handle, its real path, and its `fstat` to
 * `use`. The handle closes when the promise of `use` settles. A throw of `use` is an error of the read.
 */
export function openBelow<T>(
    root: string,
    relative: string,
    kind: ConfinedKind,
    use: (opened: OpenedBelow) => Promise<T>,
    rule: ConfinementRule = CONFINEMENT_RULE,
): ResultAsync<ConfinedOutcome<T>, FsError> {
    return new ResultAsync(
        (async (): Promise<Result<ConfinedOutcome<T>, FsError>> => {
            const opened = await openConfined(root, relative, rule);
            if (opened.isErr()) return err(opened.error);
            if (opened.value.kind !== "ok") return ok(opened.value);
            const { handle, realPath } = opened.value;
            try {
                const stats = await handle.stat();
                if (!typeFits(stats, kind)) return ok(NOT_FOUND);
                return ok({ kind: "ok", value: await use({ handle, realPath, stats }) });
            } catch (cause) {
                return err(readFailed("confined.use", realPath, cause));
            } finally {
                await handle.close();
            }
        })(),
    );
}

async function entriesOf(directory: string, dirents: readonly Dirent[]): Promise<ListedEntry[]> {
    return Promise.all(
        dirents.map(async (dirent): Promise<ListedEntry> => {
            if (dirent.isDirectory()) return { name: dirent.name, type: "directory" };
            // `lstat`, thus a symlink entry gives its own size, never the size of its target.
            const size = await lstat(join(directory, dirent.name)).then(
                (stats) => stats.size,
                () => undefined,
            );
            return size === undefined ? { name: dirent.name, type: "file" } : { name: dirent.name, type: "file", size };
        }),
    );
}

/** List the directory `relative` below `root` by the confinement rule. */
export function listBelow(
    root: string,
    relative: string,
    rule: ConfinementRule = CONFINEMENT_RULE,
): ResultAsync<ConfinedOutcome<readonly ListedEntry[]>, FsError> {
    return new ResultAsync(
        (async (): Promise<Result<ConfinedOutcome<readonly ListedEntry[]>, FsError>> => {
            const first = await openConfined(root, relative, rule);
            if (first.isErr()) return err(first.error);
            if (first.value.kind !== "ok") return ok(first.value);
            const { handle, realPath } = first.value;
            try {
                const stats = await handle.stat();
                if (!stats.isDirectory()) return ok(NOT_FOUND);
                if (rule === "linux") {
                    const through = `/proc/self/fd/${handle.fd}`;
                    const dirents = await readdir(through, { withFileTypes: true });
                    return ok({ kind: "ok", value: await entriesOf(through, dirents) });
                }
                const dirents = await readdir(realPath, { withFileTypes: true });
                const entries = await entriesOf(realPath, dirents);
                if (rule === "realpath") return ok({ kind: "ok", value: entries });
                const second = await openConfined(root, relative, rule);
                if (second.isErr() || second.value.kind !== "ok") return ok(OUT_OF_SCOPE);
                const secondHandle = second.value.handle;
                let again: Stats;
                try {
                    again = await secondHandle.stat();
                } finally {
                    await secondHandle.close();
                }
                return again.dev === stats.dev && again.ino === stats.ino ? ok({ kind: "ok", value: entries }) : ok(OUT_OF_SCOPE);
            } catch (cause) {
                return isAbsent(cause) ? ok(NOT_FOUND) : err(readFailed("confined.list", realPath, cause));
            } finally {
                await handle.close();
            }
        })(),
    );
}
