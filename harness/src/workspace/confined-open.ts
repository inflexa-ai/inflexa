/**
 * The confinement of a host read and of a host write below a root: one rule for an open and a listing, selected by the
 * platform at the start of the process.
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
 * - win32: Node gives no `O_NOFOLLOW` there, thus the rule checks the real path before the open, and then proves the
 *   final path of the open handle (`GetFinalPathNameByHandleW` on the handle of the descriptor, through `bun:ffi`) inside
 *   the real root, with no regard to case. A junction that a writer swaps in between the check and the open thus reads no
 *   byte. A process that cannot prove a descriptor (Node has no `bun:ffi`) keeps only the check before the open, and its
 *   read access logs a warning at its start.
 * - Another platform keeps the check of the real path before the open.
 *
 * A write opens by the same rule. The open makes an absent file, and it truncates nothing: the bytes of a file change only
 * after the proof. Thus a swap can leave an empty file in the other directory, and it changes no file there.
 *
 * Each open is non-blocking, thus a named pipe does not block it, and `fstat` gives `not_found` unless the descriptor
 * has the type that the caller asks for.
 */

import { constants as fsConstants, type BigIntStats, type Dirent, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, type FileHandle } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { win32 as winPath } from "node:path";

import { err, ok, ResultAsync, type Result } from "neverthrow";

import { errnoOf, isAbsent, type FsError } from "../lib/fs-result.js";
import { isPrivate } from "./paths.js";

/** Darwin's `O_NOFOLLOW_ANY`. Node passes an unknown flag to `open(2)` as it is. */
const O_NOFOLLOW_ANY = 0x20000000;

export type ConfinementRule = "linux" | "darwin" | "win32" | "realpath";

/** The rule of this process. */
export const CONFINEMENT_RULE: ConfinementRule =
    process.platform === "linux" ? "linux" : process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "realpath";

/**
 * The final path of the object that an open handle names, or `undefined` when this process cannot prove a descriptor.
 * A failure of the proof for a descriptor that the process can prove is a throw.
 */
export type DescriptorPath = (handle: FileHandle) => Promise<string | undefined>;

/** What a confined open asks for: a regular file, a directory, or either. */
export type ConfinedKind = "file" | "directory" | "any";

/** An open descriptor below a root, with its real path and its `fstat`. */
export type OpenedBelow = { readonly handle: FileHandle; readonly realPath: string; readonly stats: Stats };

/** The bytes of a range of an open file, fewer when the file ends before the range. */
export async function readRange(handle: Pick<FileHandle, "read">, start: number, length: number): Promise<Buffer> {
    const bytes = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
        const { bytesRead } = await handle.read(bytes, filled, length - filled, start + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
    }
    return bytes.subarray(0, filled);
}

export type ConfinedOutcome<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "out_of_scope" } | { readonly kind: "not_found" };

/** An entry of a directory. A symlink is a file with its own size, and a pipe, a socket, or a device is no entry. */
export type ListedEntry =
    | { readonly name: string; readonly type: "directory" }
    | {
          readonly name: string;
          readonly type: "file";
          readonly size: number;
          readonly version: string;
          readonly modifiedAt: string;
      };

/** The part of a directory that a listing asks for: at most `limit` entries, from the name `from` on. */
export type ListPart = { readonly from: string; readonly limit: number };

/** Entries in the order of the code units of their names. `next` is the name that the next part starts from, `null` at the end. */
export type ListedPart = { readonly entries: readonly ListedEntry[]; readonly next: string | null };

/**
 * The version of a file on a disk. The status time catches a write that sets the change time back, and the inode catches
 * a replace inside one tick of the clock of the file system.
 */
export function diskVersionOf(stats: Pick<BigIntStats, "ino" | "size" | "mtimeNs" | "ctimeNs">): string {
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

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
    const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    return realPath === realRoot || realPath.startsWith(prefix);
}

/** {@link within} for the paths of win32, which compare with no regard to case. */
function withinFolded(realRoot: string, realPath: string): boolean {
    return within(realRoot.toLowerCase(), realPath.toLowerCase());
}

/** Whether a link led a path that names no record of the harness into the records. The names below the root decide it, not the target. */
function leadsToPrivate(realRoot: string, realPath: string, relative: string): boolean {
    const below = realPath.slice(realRoot.endsWith(sep) ? realRoot.length : realRoot.length + 1);
    return !isPrivate(relative) && isPrivate(below.split(sep).join("/"));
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
function openFlags(rule: ConfinementRule, access: Access): number {
    const base = fsConstants.O_NONBLOCK | (access === "write" ? fsConstants.O_WRONLY | fsConstants.O_CREAT : fsConstants.O_RDONLY);
    if (rule === "darwin") return base | O_NOFOLLOW_ANY;
    // The parent folder of a readable path can be a link inside the root. Linux proves the folder that a listing opened.
    const follows = rule === "win32" || (rule === "linux" && access === "list");
    return follows ? base : base | fsConstants.O_NOFOLLOW;
}

type Access = "read" | "list" | "write";

/** The flag that refuses a symlink at the end of a path, on macOS at each place of it. Node has none on win32, and a bitwise OR reads that as `0`. */
export const NO_SYMLINK_FLAG = CONFINEMENT_RULE === "darwin" ? O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW;

/**
 * The path that names the open directory itself. On Linux it leads through the descriptor, thus a directory that a
 * script swaps for a symlink after the open cannot re-aim a call on an entry. Each other platform has only the real path.
 */
export function pathThrough({ handle, realPath }: Pick<OpenedBelow, "handle" | "realPath">, rule: ConfinementRule = CONFINEMENT_RULE): string {
    return rule === "linux" ? `/proc/self/fd/${handle.fd}` : realPath;
}

type Opened = { readonly kind: "ok"; readonly handle: FileHandle; readonly realPath: string } | typeof OUT_OF_SCOPE | typeof NOT_FOUND;

/** Open `relative` below `root` by the rule, and prove that the descriptor is inside the real root. */
async function openConfined(
    root: string,
    relative: string,
    rule: ConfinementRule,
    descriptorPath: DescriptorPath,
    access: Access = "read",
): Promise<Result<Opened, FsError>> {
    if (!isBelow(relative)) return ok(OUT_OF_SCOPE);
    let realRoot: string;
    try {
        realRoot = await realpath(root);
    } catch (cause) {
        return isAbsent(cause) ? ok(NOT_FOUND) : err(readFailed("confined.realRoot", root, cause));
    }
    const target = relative === "" ? realRoot : join(realRoot, relative);
    // Linux proves a descriptor after the open, and the open of a write can make the file. Thus a write checks the path too.
    if (rule === "realpath" || rule === "win32" || (rule === "linux" && access === "write")) {
        try {
            const real = await realPathOf(target, access);
            if (!within(realRoot, real) || leadsToPrivate(realRoot, real, relative)) return ok(OUT_OF_SCOPE);
        } catch (cause) {
            return isAbsent(cause) ? ok(NOT_FOUND) : err(readFailed("confined.realPath", target, cause));
        }
    }
    let handle: FileHandle;
    try {
        handle = await open(target, openFlags(rule, access), 0o644);
    } catch (cause) {
        if (errnoOf(cause) === "ELOOP") return ok(OUT_OF_SCOPE);
        if (isAbsent(cause)) return ok(NOT_FOUND);
        return err(readFailed("confined.open", target, cause));
    }
    if (rule === "win32") {
        let finalPath: string | undefined;
        try {
            finalPath = await descriptorPath(handle);
        } catch (cause) {
            await handle.close();
            return err(readFailed("confined.descriptorPath", target, cause));
        }
        if (finalPath !== undefined && (!withinFolded(realRoot, finalPath) || leadsToPrivate(realRoot, finalPath, relative))) {
            await handle.close();
            return ok(OUT_OF_SCOPE);
        }
        return ok({ kind: "ok", handle, realPath: target });
    }
    if (rule !== "linux") return ok({ kind: "ok", handle, realPath: target });
    let realPath: string;
    try {
        realPath = await readlink(`/proc/self/fd/${handle.fd}`);
    } catch (cause) {
        await handle.close();
        return err(readFailed("confined.descriptorPath", target, cause));
    }
    if (!within(realRoot, realPath) || leadsToPrivate(realRoot, realPath, relative)) {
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
    descriptorPath: DescriptorPath = win32DescriptorPath,
): ResultAsync<ConfinedOutcome<T>, FsError> {
    return new ResultAsync(
        (async (): Promise<Result<ConfinedOutcome<T>, FsError>> => {
            const opened = await openConfined(root, relative, rule, descriptorPath);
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

/** The real path of a target. A write can make its file, thus an absent file reads as its directory. */
async function realPathOf(target: string, access: Access): Promise<string> {
    try {
        return await realpath(target);
    } catch (cause) {
        if (access !== "write" || !isAbsent(cause)) throw cause;
        return realpath(dirname(target));
    }
}

/** Write `data` as the whole content of the file `relative` below `root` by the confinement rule. Its directory must exist. */
export function writeBelow(
    root: string,
    relative: string,
    data: string | Uint8Array,
    rule: ConfinementRule = CONFINEMENT_RULE,
    descriptorPath: DescriptorPath = win32DescriptorPath,
): ResultAsync<ConfinedOutcome<void>, FsError> {
    return new ResultAsync(
        (async (): Promise<Result<ConfinedOutcome<void>, FsError>> => {
            const opened = await openConfined(root, relative, rule, descriptorPath, "write");
            if (opened.isErr()) return err(opened.error);
            if (opened.value.kind !== "ok") return ok(opened.value);
            const { handle, realPath } = opened.value;
            try {
                if (!(await handle.stat()).isFile()) return ok(NOT_FOUND);
                await handle.truncate(0);
                await handle.writeFile(data);
                return ok({ kind: "ok", value: undefined });
            } catch (cause) {
                return err({ type: "write_failed", op: "confined.write", path: realPath, cause });
            } finally {
                await handle.close();
            }
        })(),
    );
}

/** Only the entries of the part cost a stat. An entry that goes during the listing is absent from the part. */
async function partOf(directory: string, dirents: readonly Dirent[], { from, limit }: ListPart): Promise<ListedPart> {
    const names = dirents
        .filter((dirent) => dirent.name >= from && (dirent.isFile() || dirent.isDirectory() || dirent.isSymbolicLink()))
        .map((dirent) => dirent.name)
        .sort((a, b) => (a < b ? -1 : 1));
    const entries = await Promise.all(
        names.slice(0, limit).map(async (name): Promise<ListedEntry | undefined> => {
            // `lstat`, thus a symlink entry gives its own size, never the size of its target.
            const stats = await lstat(join(directory, name), { bigint: true }).catch((cause: unknown) => {
                if (isAbsent(cause)) return undefined;
                throw cause;
            });
            if (stats === undefined) return undefined;
            if (stats.isDirectory()) return { name, type: "directory" };
            // The type can change after the directory gave the name.
            if (!stats.isFile() && !stats.isSymbolicLink()) return undefined;
            return {
                name,
                type: "file",
                size: Number(stats.size),
                version: diskVersionOf(stats),
                modifiedAt: stats.mtime.toISOString(),
            };
        }),
    );
    return { entries: entries.filter((entry) => entry !== undefined), next: names[limit] ?? null };
}

/** List a part of the directory `relative` below `root` by the confinement rule. */
export function listBelow(
    root: string,
    relative: string,
    part: ListPart,
    rule: ConfinementRule = CONFINEMENT_RULE,
    descriptorPath: DescriptorPath = win32DescriptorPath,
): ResultAsync<ConfinedOutcome<ListedPart>, FsError> {
    return new ResultAsync(
        (async (): Promise<Result<ConfinedOutcome<ListedPart>, FsError>> => {
            const first = await openConfined(root, relative, rule, descriptorPath, "list");
            if (first.isErr()) return err(first.error);
            if (first.value.kind !== "ok") return ok(first.value);
            const { handle, realPath } = first.value;
            try {
                const stats = await handle.stat({ bigint: true });
                if (!stats.isDirectory()) return ok(NOT_FOUND);
                if (rule === "linux") {
                    const through = pathThrough({ handle, realPath }, rule);
                    const dirents = await readdir(through, { withFileTypes: true });
                    return ok({ kind: "ok", value: await partOf(through, dirents, part) });
                }
                const dirents = await readdir(realPath, { withFileTypes: true });
                const listed = await partOf(realPath, dirents, part);
                if (rule === "realpath") return ok({ kind: "ok", value: listed });
                const second = await openConfined(root, relative, rule, descriptorPath, "list");
                if (second.isErr()) return err(second.error);
                if (second.value.kind !== "ok") return ok(OUT_OF_SCOPE);
                const secondHandle = second.value.handle;
                let again: BigIntStats;
                try {
                    again = await secondHandle.stat({ bigint: true });
                } finally {
                    await secondHandle.close();
                }
                return again.dev === stats.dev && again.ino === stats.ino ? ok({ kind: "ok", value: listed }) : ok(OUT_OF_SCOPE);
            } catch (cause) {
                return isAbsent(cause) ? ok(NOT_FOUND) : err(readFailed("confined.list", realPath, cause));
            } finally {
                await handle.close();
            }
        })(),
    );
}

/** The longest path of win32 in UTF-16 units, with its terminating NUL. */
const WIN32_PATH_UNITS = 32_768;

/** The path of win32 that `GetFinalPathNameByHandleW` gives, without its `\\?\` prefix: `C:\x`, or `\\server\share\x`. */
export function fromFinalPathName(name: string): string {
    if (name.startsWith("\\\\?\\UNC\\")) return `\\\\${name.slice(8)}`;
    if (name.startsWith("\\\\?\\")) return name.slice(4);
    return name;
}

type FinalPathOfDescriptor = (fd: number) => string;

let finalPathOfDescriptor: Promise<FinalPathOfDescriptor | undefined> | undefined;

/**
 * Bind `uv_get_osfhandle` of the running executable and `GetFinalPathNameByHandleW` of `kernel32.dll` through `bun:ffi`, one
 * time for each process. `undefined` when the symbols do not load: Node has no `bun:ffi`.
 *
 * Bun links its C runtime into its executable, thus only a function of that executable knows its descriptors. The
 * `_get_osfhandle` of `ucrtbase.dll` has a table of its own, and it ends the process for a descriptor of Bun.
 */
async function bindFinalPathOfDescriptor(): Promise<FinalPathOfDescriptor | undefined> {
    try {
        const { dlopen, FFIType, linkSymbols } = await import("bun:ffi");
        const kernel = dlopen("kernel32.dll", {
            GetModuleHandleW: { args: [FFIType.ptr], returns: FFIType.u64 },
            GetProcAddress: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.ptr },
            GetFinalPathNameByHandleW: { args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.u32 },
        });
        const address = kernel.symbols.GetProcAddress(kernel.symbols.GetModuleHandleW(null), Buffer.from("uv_get_osfhandle\0"));
        if (address === null) return undefined;
        const self = linkSymbols({ uv_get_osfhandle: { ptr: address, args: [FFIType.i32], returns: FFIType.i64 } });
        const decoder = new TextDecoder("utf-16le");
        return (fd) => {
            const handle = self.symbols.uv_get_osfhandle(fd);
            const units = new Uint16Array(WIN32_PATH_UNITS);
            // Flags 0: the normalized name with the letter of the drive (`FILE_NAME_NORMALIZED | VOLUME_NAME_DOS`).
            const length = kernel.symbols.GetFinalPathNameByHandleW(handle, units, units.length, 0);
            if (length === 0 || length >= units.length) throw new Error("GetFinalPathNameByHandleW gave no path for the handle");
            return winPath.normalize(fromFinalPathName(decoder.decode(units.subarray(0, length))));
        };
    } catch {
        return undefined;
    }
}

/** The {@link DescriptorPath} of win32. Each other platform proves a descriptor by its own rule, and never calls it. */
async function win32DescriptorPath(handle: FileHandle): Promise<string | undefined> {
    finalPathOfDescriptor ??= bindFinalPathOfDescriptor();
    return (await finalPathOfDescriptor)?.(handle.fd);
}

/**
 * Whether this process proves the final path of a descriptor on win32: the symbols load, and the descriptor of an open
 * of the executable of the process gives the path of the executable. A reader logs a warning when it does not.
 */
export async function provesDescriptorsOnWin32(): Promise<boolean> {
    const handle = await open(process.execPath, fsConstants.O_RDONLY);
    try {
        const finalPath = await win32DescriptorPath(handle);
        return finalPath?.toLowerCase() === (await realpath(process.execPath)).toLowerCase();
    } catch {
        return false;
    } finally {
        await handle.close();
    }
}
