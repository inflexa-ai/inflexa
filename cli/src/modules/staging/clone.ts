import { randomUUIDv7 } from "bun";
import { dlopen, ptr } from "bun:ffi";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "neverthrow";

import { env } from "../../lib/env.ts";
import { displayPath } from "../../lib/project_name.ts";
import type { FsError } from "../../lib/fs.ts";

/**
 * A copy-on-write clone of an open source descriptor into `name` of the staging folder; `false` when the file system
 * cannot clone. The clone takes the descriptor that the confinement rule opened, never a path, thus a writer that
 * swaps a folder of the source after the open cannot change what the pass stages.
 */
export type CloneCall = (sourceFd: number, stagingDir: string, name: string) => Promise<boolean>;

/** The bytes that a stage wrote into the staging folder. */
export type StagedBytes = { cloned: boolean; size: number; sha256: string };

/** The clone of the platform. A test gives `null`, thus it reaches the copy. */
export type CloneOpts = { readonly clone: CloneCall | null };

const READ_CHUNK = 1024 * 1024;

/** `ioctl(dst, FICLONE, src)` of Linux: `_IOW(0x94, 9, int)`. */
const FICLONE = 0x40049409n;

/** A NUL-terminated buffer of `text`, for a C string argument. */
function cString(text: string): Buffer {
    return Buffer.from(`${text}\0`, "utf8");
}

/**
 * `fclonefileat(srcfd, dirfd, name, 0)` of libSystem: it clones an open descriptor into a folder that an open
 * descriptor names (a probe on macOS 26 cloned 200 MB in 0.31 ms, and the clone kept its bytes after a write into
 * the source).
 */
function macosClone(): CloneCall {
    const lib = dlopen("/usr/lib/libSystem.B.dylib", { fclonefileat: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" } });
    return async (sourceFd, stagingDir, name) => {
        const dir = await open(stagingDir, constants.O_RDONLY | constants.O_DIRECTORY);
        try {
            const target = cString(name);
            return lib.symbols.fclonefileat(sourceFd, dir.fd, ptr(target), 0) === 0;
        } finally {
            await dir.close();
        }
    };
}

/** `ioctl(dstfd, FICLONE, srcfd)` of libc into a new file of the staging folder (Btrfs, XFS); {@link probedClone} probes it. */
function linuxClone(): CloneCall {
    const lib = dlopen("libc.so.6", { ioctl: { args: ["i32", "u64", "i32"], returns: "i32" } });
    return async (sourceFd, stagingDir, name) => {
        const target = await open(join(stagingDir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
            return lib.symbols.ioctl(target.fd, FICLONE, sourceFd) === 0;
        } finally {
            await target.close();
        }
    };
}

/**
 * The clone of this platform, or `null` when its symbol does not load. Bun marks `bun:ffi` experimental, thus a
 * failed load costs disk space (a copy), never data.
 */
function loadClone(platform: NodeJS.Platform): CloneCall | null {
    try {
        if (platform === "darwin") return macosClone();
        if (platform === "linux") return linuxClone();
        return null;
    } catch {
        return null;
    }
}

/** The SHA-256 of the file at `path`, read in chunks. */
async function hashFile(path: string): Promise<{ size: number; sha256: string }> {
    const handle = await open(path, constants.O_RDONLY);
    try {
        return await hashHandle(handle, null);
    } finally {
        await handle.close();
    }
}

/** Read `source` from its start, up to `limit` bytes when it is set, hash it, and write each chunk to `target`. */
async function hashHandle(source: FileHandle, limit: number | null, target?: FileHandle): Promise<{ size: number; sha256: string }> {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(READ_CHUNK);
    let size = 0;
    for (;;) {
        const want = limit === null ? READ_CHUNK : Math.min(READ_CHUNK, limit - size);
        if (want <= 0) break;
        const { bytesRead } = await source.read(chunk, 0, want, size);
        if (bytesRead === 0) break;
        const view = chunk.subarray(0, bytesRead);
        hash.update(view);
        if (target !== undefined) await target.write(view, 0, bytesRead, size);
        size += bytesRead;
    }
    return { size, sha256: hash.digest("hex") };
}

/**
 * Stage the open file `source` into `name` of the staging folder: a clone of the descriptor when the file system
 * can clone, else a copy from the same descriptor, up to `size`, the size of its `fstat`. A copy hashes the bytes
 * while they stream; a clone hashes the clone, which no other writer changes. The staging folder is a private folder
 * of the CLI, thus its path is safe to open again.
 */
export async function stageFromDescriptor(
    source: FileHandle,
    size: number,
    stagingDir: string,
    name: string,
    opts: CloneOpts = DEFAULT_CLONE_OPTS,
): Promise<Result<StagedBytes, FsError>> {
    const target = join(stagingDir, name);
    try {
        if (opts.clone !== null && (await opts.clone(source.fd, stagingDir, name))) return ok({ cloned: true, ...(await hashFile(target)) });
        // A failed clone of Linux leaves an empty file, which the copy truncates and fills.
        const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
        try {
            return ok({ cloned: false, ...(await hashHandle(source, size, handle)) });
        } finally {
            await handle.close();
        }
    } catch (cause) {
        return err({ type: "io_failed", op: "stageFromDescriptor", cause });
    }
}

/** The reads of {@link copyWarningOf}. Tests replace each one. */
export type CopyProbeOpts = {
    /** The sources dir of this channel. */
    readonly sourcesDir: string;
    /** Whether the sources dir can clone a file. Real: one probe clone for each process. */
    readonly clones: () => Promise<boolean>;
    /** The device of a path, from its `stat`, or `null` when it cannot be read. */
    readonly deviceOf: (path: string) => Promise<number | null>;
};

/** Make the sources dir with the mode `0700` when it is absent. No other user of the machine reaches a staged file. */
async function ensureSourcesDir(dir: string): Promise<Result<void, FsError>> {
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // `mkdir` gives its mode only to a folder that it makes.
        await chmod(dir, 0o700);
        return ok(undefined);
    } catch (cause) {
        return err({ type: "io_failed", op: "ensureSourcesDir", cause });
    }
}

/** One probe clone of a new file inside `dir`: `true` when the file system of `dir` clones. The probe files go after it. */
async function probeClone(dir: string, opts: CloneOpts): Promise<boolean> {
    if (opts.clone === null || (await ensureSourcesDir(dir)).isErr()) return false;
    const name = `.clone-probe-${randomUUIDv7()}`;
    const source = join(dir, name);
    try {
        await writeFile(source, "probe", { mode: 0o600, flag: "wx" });
        const handle = await open(source, constants.O_RDONLY);
        try {
            return await opts.clone(handle.fd, dir, `${name}-clone`);
        } finally {
            await handle.close();
        }
    } catch {
        return false;
    } finally {
        await rm(source, { force: true });
        await rm(`${source}-clone`, { force: true });
    }
}

/**
 * The clone `clone` behind one probe clone inside `probeDir`: each call clones only when the probe cloned. A file
 * system that cannot clone thus costs one failed clone for each process, not one for each file, and each file is
 * copied. `clones` gives the result of the probe, which runs at the first call of either.
 */
export function probedClone(clone: CloneCall | null, probeDir: string): { readonly opts: CloneOpts; readonly clones: () => Promise<boolean> } {
    if (clone === null) return { opts: { clone: null }, clones: () => Promise.resolve(false) };
    let probe: Promise<boolean> | null = null;
    const clones = (): Promise<boolean> => (probe ??= probeClone(probeDir, { clone }));
    return { opts: { clone: async (sourceFd, stagingDir, name) => (await clones()) && clone(sourceFd, stagingDir, name) }, clones };
}

/** The clone of the running platform behind the probe of the sources dir, loaded once for each process. */
const SOURCES_DIR_CLONE = probedClone(loadClone(process.platform), env.sourcesDir);

/** The clone of a stage: the clone of the platform when the sources dir clones, else a copy of each file. */
export const DEFAULT_CLONE_OPTS: CloneOpts = SOURCES_DIR_CLONE.opts;

/** The production {@link CopyProbeOpts}. The probe clone runs once for each process, and the server keeps its result. */
export const DEFAULT_COPY_PROBE_OPTS: CopyProbeOpts = {
    sourcesDir: env.sourcesDir,
    clones: SOURCES_DIR_CLONE.clones,
    deviceOf: (path) =>
        stat(path).then(
            (facts) => facts.dev,
            () => null,
        ),
};

/**
 * The copy warning of the paths of an attach, or `null` when staging can clone each of them: a warning when the
 * sources dir cannot clone, or when a path is on another device than the sources dir. Call it after the source rules
 * passed. It reads only the `stat` of each path and opens no file of it.
 */
export async function copyWarningOf(paths: readonly string[], opts: CopyProbeOpts = DEFAULT_COPY_PROBE_OPTS): Promise<string | null> {
    if (paths.length === 0) return null;
    if (!(await opts.clones())) {
        return "The data folder of Inflexa cannot clone files, thus staging copies each file of a source, and the copy uses disk space equal to the size of the source.";
    }
    const own = await opts.deviceOf(opts.sourcesDir);
    const devices = await Promise.all(paths.map((path) => opts.deviceOf(path)));
    const other = paths.filter((_, index) => own !== null && devices[index] !== null && devices[index] !== own);
    if (other.length === 0) return null;
    return `${other.map(displayPath).join(", ")} ${other.length === 1 ? "is" : "are"} on another volume than the data folder of Inflexa, thus staging copies each file, and the copy uses disk space equal to the size of the source.`;
}
