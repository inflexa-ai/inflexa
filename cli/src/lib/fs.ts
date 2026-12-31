import {
    closeSync,
    constants,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
    type Stats,
} from "node:fs";
import { access, lstat, mkdir, open, opendir, readlink, realpath, rename, rm, rmdir, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { dirname } from "node:path";

import { randomUUIDv7 } from "bun";
import { dlopen, FFIType, read, type Pointer } from "bun:ffi";
import { type Result, ResultAsync, ok, err } from "neverthrow";
import PQueue from "p-queue";

import { present } from "./present.ts";

/**
 * Filesystem error for operations that can fail with an OS-level I/O error.
 * `op` names the logical operation so callers can distinguish "which read
 * failed" without inspecting the cause.
 */
export type FsError = { type: "io_failed"; op: string; cause: unknown };

// A platform that has no such flag (Windows) opens the file without it, which the Node types of `constants` do not show.
function platformFlag(flag: number | undefined): number {
    return flag ?? 0;
}

/**
 * The flags of an open for a read that refuses a final symbolic link and never waits on a FIFO. A caller then reads the
 * type and the size from the open descriptor, thus a swap of the path after the open changes nothing.
 */
export const READ_NO_FOLLOW_FLAGS = constants.O_RDONLY | platformFlag(constants.O_NOFOLLOW) | platformFlag(constants.O_NONBLOCK);

/**
 * The flags of an open for a read that follows a top-level symbolic link (user-supplied path) while never waiting on a FIFO.
 * Windows has no such flag. The caller must examine the type of the open file, because the open of a FIFO succeeds.
 */
export const READ_NONBLOCK_FLAGS = constants.O_RDONLY | platformFlag(constants.O_NONBLOCK);

/** Read a UTF-8 text file, wrapping `readFileSync` throws into `Result`. */
export function readFileResult(path: string, op: string): Result<string, FsError> {
    try {
        return ok(readFileSync(path, "utf8"));
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

const READ_CHUNK_BYTES = 64 * 1024;

/** The part of a `FileHandle` that {@link fillFromHandle} uses. */
export type PositionedReader = { read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> };

/** Read from `position` until `buffer` is full or the file ends, and give the count of the bytes. One read can give fewer. */
export async function fillFromHandle(handle: PositionedReader, buffer: Buffer, position: number): Promise<number> {
    let filled = 0;
    while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, position + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
    }
    return filled;
}

/**
 * Read up to `limit + 1` bytes from an already-open regular-file handle, starting at byte 0.
 * Stops as soon as `limit + 1` bytes are observed so a growing file cannot exceed the bound.
 */
export async function readBoundedFromHandle(handle: PositionedReader, limit: number): Promise<Uint8Array> {
    const target = limit + 1;
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < target) {
        const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, target - total));
        const filled = await fillFromHandle(handle, buf, total);
        chunks.push(buf.subarray(0, filled));
        total += filled;
        if (filled < buf.length) break;
    }
    return Buffer.concat(chunks, total);
}

/** Close a handle that was only read. A failure of the close changes nothing for the caller. */
export async function closeQuietly(handle: FileHandle): Promise<void> {
    try {
        await handle.close();
    } catch {
        // A read-only handle has no data to lose.
    }
}

/**
 * Why {@link readRegularFileBounded} gives no bytes. `absent` is ENOENT or ENOTDIR, which the code of `cause` tells apart. A
 * link that leads nowhere is also ENOENT: a caller that must refuse such a link asks {@link isLink}.
 */
export type BoundedReadError = { kind: "absent"; cause: unknown } | { kind: "not_file" } | { kind: "too_large" } | { kind: "io"; cause: unknown };

/**
 * Open a top-level user-supplied regular file (following a symbolic link on any segment,
 * never blocking on a FIFO) of at most `limit` bytes. Returns `too_large` with no read when
 * `stats.size > limit`, and after `limit + 1` bytes when the file grows past `limit`.
 */
export async function readRegularFileBounded(path: string, limit: number): Promise<Result<Uint8Array, BoundedReadError>> {
    let handle: FileHandle;
    try {
        handle = await open(path, READ_NONBLOCK_FLAGS);
    } catch (cause) {
        return isAbsence(cause) ? err({ kind: "absent", cause }) : err({ kind: "io", cause });
    }
    try {
        const info = await handle.stat();
        if (!info.isFile()) return err({ kind: "not_file" });
        if (info.size > limit) return err({ kind: "too_large" });
        const bytes = await readBoundedFromHandle(handle, limit);
        if (bytes.length > limit) return err({ kind: "too_large" });
        return ok(bytes);
    } catch (cause) {
        return err({ kind: "io", cause });
    } finally {
        await closeQuietly(handle);
    }
}

/** Write a text file, wrapping `writeFileSync` throws into `Result`. */
export function writeFileResult(path: string, data: string, op: string, opts?: Parameters<typeof writeFileSync>[2]): Result<void, FsError> {
    try {
        writeFileSync(path, data, opts);
        return ok(undefined);
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

/**
 * {@link writeFileResult} off the event loop, for a caller that must not stop on a hung mount. With the flag `wx`, one
 * system call makes the file, and it fails when something is at `path` already, also a link.
 */
export function writeFileResultAsync(path: string, data: string | Uint8Array, op: string, flag: "w" | "wx" = "w"): ResultAsync<void, FsError> {
    return ResultAsync.fromPromise(writeFile(path, data, { flag }), (cause): FsError => ({ type: "io_failed", op, cause }));
}

/**
 * {@link writeFileResultAsync}, then a flush of the file to the disk before the result. A caller that renames the
 * file over an old one needs the data on disk first: else a crash after the rename can leave an empty file. On macOS the data
 * stops at the cache of the drive, and a {@link syncFolderResult} after this call empties it.
 */
export function writeFileDurableResultAsync(path: string, data: string, op: string): ResultAsync<void, FsError> {
    return ResultAsync.fromPromise(
        (async () => {
            const handle = await open(path, "w");
            try {
                await handle.writeFile(data);
                await handle.sync();
            } finally {
                await handle.close();
            }
        })(),
        (cause): FsError => ({ type: "io_failed", op, cause }),
    );
}

/**
 * The C library of macOS. The path is absolute and never comes from a setting: for a name with no folder, `dlopen` looks in the
 * working folder first, thus a file in a project folder would run in this process. Exported for the test.
 */
export const DARWIN_C_LIBRARY = "/usr/lib/libSystem.B.dylib";

/** The commands of `<fcntl.h>` on macOS that flush through the cache of the drive, where `fsync` stops, and that keep the order of the writes. */
const F_FULLFSYNC = 51;
const F_BARRIERFSYNC = 85;

/** The answers of a volume that has no full flush, for example a network folder. Each other error says that the drive did not write its cache. */
const NO_FULL_FLUSH: ReadonlySet<number> = new Set([osConstants.errno.ENOTSUP, osConstants.errno.ENOTTY, osConstants.errno.EINVAL]);

type DarwinLibrary = { readonly fcntl: (fd: number, command: number) => number; readonly __error: () => Pointer | bigint | null };
let darwin: DarwinLibrary | undefined;

function darwinLibrary(): DarwinLibrary {
    // `fcntl` is variadic in C. Two fixed arguments are correct only for a command with no argument, as these two are.
    darwin ??= dlopen(DARWIN_C_LIBRARY, {
        fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        __error: { args: [], returns: FFIType.ptr },
    }).symbols;
    return darwin;
}

/** The `errno` of the full flush of macOS, or `null` for a flush that is good. */
function fullFlushErrno(fd: number): number | null {
    const { fcntl, __error } = darwinLibrary();
    // The place of `errno` comes before the flush, because each call of the system between the flush and the read can change its value.
    const place = present(__error(), "the place of errno");
    return fcntl(fd, F_FULLFSYNC) === 0 ? null : read.i32(place, 0);
}

/**
 * Writes the content of the file at `path` to the disk, also what another process wrote, thus it outlives a power loss. An `ok`
 * comes only from the strongest flush of the platform: on macOS, `fsync` stops at the cache of the drive, thus it does not take
 * the place of an `F_FULLFSYNC` that a volume refuses.
 *
 * On macOS, an `ok` also says that the volume takes an `F_BARRIERFSYNC`. When a checkpoint moves the pages of a WAL, SQLite
 * trusts that barrier. If the volume refuses it, SQLite uses an `fsync` and says nothing, and a power loss can then take away
 * the pages that this flush wrote to the WAL.
 */
export function syncFileResult(path: string, op: string): Result<void, FsError> {
    try {
        // Not read-only: `FlushFileBuffers` of Windows needs write access.
        const fd = openSync(path, "r+");
        try {
            if (process.platform !== "darwin") fsyncSync(fd);
            else {
                const { fcntl } = darwinLibrary();
                const failed = fcntl(fd, F_FULLFSYNC) !== 0 ? "F_FULLFSYNC" : fcntl(fd, F_BARRIERFSYNC) !== 0 ? "F_BARRIERFSYNC" : null;
                if (failed !== null) return err({ type: "io_failed", op, cause: new Error(`${failed} of ${path} failed`) });
            }
        } finally {
            closeSync(fd);
        }
        return ok(undefined);
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

/**
 * Writes the entries of the folder `dir` to the disk, thus a rename in it outlives a power loss. On macOS, a file outlives it too
 * when it had its `fsync` before this call, because the full flush empties the whole cache of the drive. A volume with no full flush
 * gets an `fsync`, which is the most that it gives. After each other failure of the full flush, an `fsync` can be a false success.
 */
export function syncFolderResult(dir: string, op: string): Result<void, FsError> {
    // Windows gives no sync of a folder handle: `fsyncSync` calls `FlushFileBuffers`, which needs write access, and the
    // folder opens for read only, thus the sync fails with EPERM.
    if (process.platform === "win32") return ok(undefined);
    try {
        const fd = openSync(dir, "r");
        try {
            if (process.platform === "darwin") {
                const errno = fullFlushErrno(fd);
                if (errno === null) return ok(undefined);
                if (!NO_FULL_FLUSH.has(errno)) {
                    return err({ type: "io_failed", op, cause: new Error(`the drive did not write its cache for ${dir} (errno ${String(errno)})`) });
                }
            }
            fsyncSync(fd);
            return ok(undefined);
        } catch (cause) {
            // Linux gives EINVAL for a file system that has no flush of a folder, for example a shared folder of a virtual machine.
            if (errnoCode(cause) === "EINVAL") return ok(undefined);
            throw cause;
        } finally {
            closeSync(fd);
        }
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

/** Create directories recursively, wrapping `mkdirSync` throws into `Result`. */
export function mkdirResult(path: string, op: string): Result<void, FsError> {
    try {
        mkdirSync(path, { recursive: true });
        return ok(undefined);
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

/** {@link mkdirResult} off the event loop, for a caller that must not stop on a hung mount. */
export function mkdirResultAsync(path: string, op: string, mode?: number): ResultAsync<void, FsError> {
    return ResultAsync.fromPromise(mkdir(path, { recursive: true, mode }), (cause): FsError => ({ type: "io_failed", op, cause })).map(() => undefined);
}

/**
 * Make the folder `path` in a parent that exists. `false` when something is at `path` already: a folder, a file, or a
 * link. One system call decides, thus two callers never get `true` for one path.
 */
export function mkdirNewAsync(path: string, op: string): ResultAsync<boolean, FsError> {
    return ResultAsync.fromPromise(mkdir(path), (cause) => cause)
        .map(() => true)
        .orElse((cause) => (errnoCode(cause) === "EEXIST" ? ok(false) : err<never, FsError>({ type: "io_failed", op, cause })));
}

/** `path`, or the first one of `<path>-2`, `<path>-3`, and so on, where nothing is, also no link. */
export function freePathAsync(path: string, op: string): ResultAsync<string, FsError> {
    return ResultAsync.fromPromise(
        (async () => {
            for (let count = 1; ; count++) {
                const candidate = count === 1 ? path : `${path}-${String(count)}`;
                const isTaken = await lstat(candidate).then(
                    () => true,
                    (cause: unknown) => {
                        if (isAbsence(cause)) return false;
                        throw cause;
                    },
                );
                if (!isTaken) return candidate;
            }
        })(),
        (cause): FsError => ({ type: "io_failed", op, cause }),
    );
}

/** Remove the folder `path` only when it is empty. An absent folder, and one that holds something, is a success. */
export function rmdirIfEmptyAsync(path: string, op: string): ResultAsync<void, FsError> {
    return ResultAsync.fromPromise(rmdir(path), (cause) => cause).orElse((cause) => {
        const code = errnoCode(cause);
        // POSIX lets a system give EEXIST for a folder that is not empty.
        return code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST" ? ok(undefined) : err<never, FsError>({ type: "io_failed", op, cause });
    });
}

/** Move/rename a path, wrapping `renameSync` throws into `Result`. */
export function renameResult(from: string, to: string, op: string): Result<void, FsError> {
    try {
        renameSync(from, to);
        return ok(undefined);
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

/** {@link renameResult} off the event loop, for a caller that must not stop on a hung mount. */
export function renameResultAsync(from: string, to: string, op: string): ResultAsync<void, FsError> {
    return ResultAsync.fromPromise(rename(from, to), (cause): FsError => ({ type: "io_failed", op, cause }));
}

/** Recursively remove a path, wrapping `rmSync` throws into `Result`. An absent path is a success. */
export function rmResult(path: string, op: string): Result<void, FsError> {
    try {
        rmSync(path, { recursive: true, force: true });
        return ok(undefined);
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

/**
 * Write `data` to `path` through a temporary file and a rename: a reader never sees a part of it, and `mode` holds from
 * the first byte, whatever the mode of the old file was.
 */
export function writeFileAtomicResult(path: string, data: string, op: string, mode: number): Result<void, FsError> {
    // A name for each write: a dev server, a production server, and `inflexa auth logout` can write one file at the same time.
    const temporary = `${path}.${randomUUIDv7()}.tmp`;
    return mkdirResult(dirname(path), op).andThen(() =>
        writeFileResult(temporary, data, op, { mode })
            .andThen(() => renameResult(temporary, path, op))
            // A failed write or rename must not leave a copy of a secret behind under a name that no later write reuses.
            .orElse((e) => rmResult(temporary, op).andThen(() => err(e))),
    );
}

/** Remove a file or a link, never a folder, wrapping `unlinkSync` throws into `Result`. An absent path is a success. */
export function unlinkResult(path: string, op: string): Result<void, FsError> {
    try {
        unlinkSync(path);
        return ok(undefined);
    } catch (cause) {
        return errnoCode(cause) === "ENOENT" ? ok(undefined) : err({ type: "io_failed", op, cause });
    }
}

/** {@link unlinkResult} off the event loop, for a caller that must not stop on a hung mount. */
export function unlinkResultAsync(path: string, op: string): ResultAsync<void, FsError> {
    return ResultAsync.fromPromise(unlink(path), (cause) => cause).orElse((cause) =>
        errnoCode(cause) === "ENOENT" ? ok(undefined) : err<never, FsError>({ type: "io_failed", op, cause }),
    );
}

/** Remove the file or the folder at `path` with all that it holds. An absent `path` is an err: a folder on a drive that went away was not removed. */
export function rmResultAsync(path: string, op: string): ResultAsync<void, FsError> {
    return ResultAsync.fromPromise(rm(path, { recursive: true }), (cause): FsError => ({ type: "io_failed", op, cause }));
}

/** Stat a path, wrapping `statSync` throws into `Result`. */
export function statResult(path: string, op: string): Result<Stats, FsError> {
    try {
        return ok(statSync(path));
    } catch (cause) {
        return err({ type: "io_failed", op, cause });
    }
}

/** Stat a path off the event loop, wrapping the `stat` rejection into `ResultAsync`. */
export function statResultAsync(path: string, op: string): ResultAsync<Stats, FsError> {
    return ResultAsync.fromPromise(stat(path), (cause): FsError => ({ type: "io_failed", op, cause }));
}

/**
 * Whether a path exists, off the event loop. It has the meaning of `existsSync`: each failure of the `stat`, not
 * only `ENOENT`, reads as absent, thus a caller that moves from `existsSync` keeps its decisions.
 */
export function pathExistsAsync(path: string): Promise<boolean> {
    return stat(path).then(
        () => true,
        () => false,
    );
}

/** What a look at a path found. `unreadable`: the system gave a failure that does not say that nothing is there. */
export type PathLook = "there" | "gone" | "unreadable";

/**
 * The read of `path` in `pending`, or a new one from `start`. A read on a hung mount cannot be canceled and keeps its
 * thread until the mount answers, thus each later read of the path joins it.
 */
function joinPending<T>(pending: Map<string, Promise<T>>, path: string, start: () => Promise<T>): Promise<T> {
    const running = pending.get(path);
    if (running !== undefined) return running;
    const started = start();
    pending.set(path, started);
    const drop = (): boolean => pending.delete(path);
    void started.then(drop, drop);
    return started;
}

/** The looks of {@link lookAtPath} that have not settled, by path. */
const pendingLooks = new Map<string, Promise<PathLook>>();

/**
 * What the system says about `path`. Only its answer that nothing is there is `gone`. Each other failure, for example no
 * permission or a stale mount, is `unreadable`: a caller that deletes data must not read it as an absent path. A second
 * look at a path that does not answer joins the first one.
 */
export function lookAtPath(path: string, look: (path: string) => Promise<unknown> = stat): Promise<PathLook> {
    return joinPending(pendingLooks, path, () =>
        look(path).then(
            (): PathLook => "there",
            (cause: unknown): PathLook => (isAbsence(cause) ? "gone" : "unreadable"),
        ),
    );
}

/** Whether a thrown file system error says that nothing is at the path. */
export function isAbsence(cause: unknown): boolean {
    return ["ENOENT", "ENOTDIR"].includes(errnoCode(cause) ?? "");
}

/** The reads of {@link isLink} that have not settled, by path. */
const pendingLinks = new Map<string, Promise<Result<boolean, FsError>>>();

/** Whether a link is at `path`, also when nothing is at its target. An absent path is `false`. */
export function isLink(path: string, op: string): ResultAsync<boolean, FsError> {
    const read = async (): Promise<Result<boolean, FsError>> => {
        try {
            return ok((await lstat(path)).isSymbolicLink());
        } catch (cause) {
            return isAbsence(cause) ? ok(false) : err({ type: "io_failed", op, cause });
        }
    };
    return new ResultAsync(joinPending(pendingLinks, path, read));
}

/** The reads of {@link realPathOf} that have not settled, by path. */
const pendingRealPaths = new Map<string, Promise<string | null>>();

/** The real path of `path`, or `null` when the system gives none. */
export function realPathOf(path: string): Promise<string | null> {
    return joinPending(pendingRealPaths, path, () =>
        realpath(path).then(
            (real) => real,
            () => null,
        ),
    );
}

/** The reads of {@link isEmptyFolder} that have not settled, by path. */
const pendingFolders = new Map<string, Promise<Result<boolean, FsError>>>();

/** Whether the folder at `path` holds nothing. It reads one entry at most. */
export function isEmptyFolder(path: string, op: string): ResultAsync<boolean, FsError> {
    const read = async (): Promise<Result<boolean, FsError>> => {
        try {
            const folder = await opendir(path);
            try {
                return ok((await folder.read()) === null);
            } finally {
                await folder.close();
            }
        } catch (cause) {
            return err({ type: "io_failed", op, cause });
        }
    };
    return new ResultAsync(joinPending(pendingFolders, path, read));
}

/**
 * True when files can be created under `dir`. Uses access(W_OK) rather than a
 * temp-file probe so it never leaves litter; any error (missing dir, read-only mount,
 * foreign ownership) is treated as not writable.
 */
export function isDirWritable(dir: string): Promise<boolean> {
    return access(dir, constants.W_OK).then(
        () => true,
        () => false,
    );
}

/** True when the process can read the file at `path`. Each error (missing, foreign ownership) reads as not readable. */
export function isFileReadable(path: string): Promise<boolean> {
    return access(path, constants.R_OK).then(
        () => true,
        () => false,
    );
}

/**
 * {@link pathExistsAsync} for each path, in the order of `paths`, with at most `width` checks in flight. The width
 * bounds a list that a request or a model gives, and a path on a hung mount holds one slot only.
 */
export function pathsExistAsync(paths: readonly string[], width: number): Promise<boolean[]> {
    const queue = new PQueue({ concurrency: width });
    return Promise.all(paths.map((path) => queue.add(() => pathExistsAsync(path))));
}

/** Read the stored target of a symbolic link off the event loop, wrapping the `readlink` rejection into `ResultAsync`. */
export function readlinkResultAsync(path: string, op: string): ResultAsync<string, FsError> {
    return ResultAsync.fromPromise(readlink(path), (cause): FsError => ({ type: "io_failed", op, cause }));
}

/**
 * The identity a readability decision is made against: this process's effective user, its effective
 * group, and every supplementary group it belongs to. Read ONCE per listing (the ids cannot change
 * mid-render) and passed down, so {@link isReadableBy} stays a pure function of two inputs.
 */
export type ProcessIdentity = { uid: number; gid: number; groups: readonly number[] };

/**
 * This process's identity, or `null` on a platform without POSIX ids.
 *
 * `process.getuid` is undefined on Windows, where Node also synthesizes mode bits that describe no
 * real permission — so "no identity" is the honest answer there, not a fabricated one, and every
 * caller must render no readability signal rather than a wrong one.
 */
export function processIdentity(): ProcessIdentity | null {
    // Feature-detected rather than branched on `process.platform`: these are documented as
    // POSIX-only, and the presence of the function is the exact condition that makes the read safe.
    if (!process.getuid || !process.getgid || !process.getgroups) return null;
    return { uid: process.getuid(), gid: process.getgid(), groups: process.getgroups() };
}

/**
 * Whether `identity` can read the file `stats` describes, decided from the mode bits and the owning
 * ids alone — NO syscall.
 *
 * This exists to avoid an `accessSync(R_OK)` pass over a directory listing. A `stat` is already
 * taken for the size and the mtime, and it carries everything this needs; measured over a 468-entry
 * directory, the extra `access` pass cost 2.5–4.7ms against `stat`'s 0.69ms, for an answer the
 * `Stats` object already implies.
 *
 * ACCEPTED IMPRECISION: mode bits are not the whole access story. A POSIX ACL, a macOS TCC rule, or
 * a file flag can deny a read this reports as permitted. A directory is a second such case, and one
 * this deliberately does not model: `r` lists its names but `x` is what reaches the entries inside,
 * so a directory with `r` and no `x` reports readable and still refuses every path through it. Both
 * bits would answer "can I browse it", which is a different question from the one asked here.
 *
 * The result is therefore advisory — it colors a row, and never refuses a selection. The
 * authoritative refusal stays where the file is actually opened (staging), which already reports a
 * failure the user can act on.
 */
export function isReadableBy(stats: Pick<Stats, "mode" | "uid" | "gid">, identity: ProcessIdentity): boolean {
    // Root bypasses the permission bits for reads, so the mode check below would report false for a
    // 0600 file owned by someone else — a "you cannot read this" that is simply untrue as root.
    if (identity.uid === 0) return true;
    if (stats.uid === identity.uid) return (stats.mode & 0o400) !== 0;
    // Supplementary groups count, not just the effective gid: a file group-readable by `staff` is
    // readable by a user who merely belongs to `staff`, which `getgid()` alone would miss.
    if (stats.gid === identity.gid || identity.groups.includes(stats.gid)) return (stats.mode & 0o040) !== 0;
    return (stats.mode & 0o004) !== 0;
}

/**
 * Whether `identity` can write the file `stats` describes, decided from the mode bits and the owning
 * ids alone — NO syscall. It mirrors {@link isReadableBy} with the write bits, and it has the same
 * ACCEPTED IMPRECISION: an ACL, a read-only mount, or a file flag can deny a write that this reports
 * as permitted. The result is advisory.
 */
export function isWritableBy(stats: Pick<Stats, "mode" | "uid" | "gid">, identity: ProcessIdentity): boolean {
    // Root bypasses the permission bits for writes, as it does for reads.
    if (identity.uid === 0) return true;
    if (stats.uid === identity.uid) return (stats.mode & 0o200) !== 0;
    if (stats.gid === identity.gid || identity.groups.includes(stats.gid)) return (stats.mode & 0o020) !== 0;
    return (stats.mode & 0o002) !== 0;
}

/** The `code` string of a thrown `node:fs` error, for example `ENOENT`, or `undefined` for a value that carries none. */
export function errnoCode(cause: unknown): string | undefined {
    return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
}
