import { randomUUIDv7 } from "bun";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, mkdir, open, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "neverthrow";

import { env } from "../../lib/env.ts";
import type { FsError } from "../../lib/fs.ts";
import { displayPath } from "../../lib/project_name.ts";

/** Make the hard link `target` to the file at `existing`. A test gives a link that fails with an errno. */
export type LinkCall = (existing: string, target: string) => Promise<void>;

/**
 * The errors of a link after which a pass copies the file: another file system (`EXDEV`, also a mount inside an item),
 * a link that the kernel refuses (`EPERM` and `EACCES`, Linux `protected_hardlinks` for a file of another user that
 * the person cannot write), too many links (`EMLINK`), and a file system with no links (`ENOTSUP`, `EOPNOTSUPP`).
 */
export const COPY_ON_LINK_ERRORS: ReadonlySet<string> = new Set(["EXDEV", "EPERM", "EACCES", "EMLINK", "ENOTSUP", "EOPNOTSUPP"]);

/** The bytes that a copy or a hash read from a descriptor. */
export type ReadBytes = { size: number; sha256: string };

const READ_CHUNK = 1024 * 1024;

/** The write of a copy target: a file handle, or a test double that writes fewer bytes than it gets. */
export type CopyTarget = { write(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesWritten: number }> };

/** Read `source` from its start up to `limit` bytes, hash the bytes, and write each chunk to `target` when it is set. */
export async function readDescriptor(source: FileHandle, limit: number, target?: CopyTarget): Promise<ReadBytes> {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(READ_CHUNK);
    let size = 0;
    while (size < limit) {
        const { bytesRead } = await source.read(chunk, 0, Math.min(READ_CHUNK, limit - size), size);
        if (bytesRead === 0) break;
        const view = chunk.subarray(0, bytesRead);
        hash.update(view);
        if (target !== undefined) {
            // A write can take fewer bytes than it was given: write the rest of the chunk until each byte is in the copy.
            for (let written = 0; written < bytesRead;) {
                const { bytesWritten } = await target.write(view, written, bytesRead - written, size + written);
                // A write that takes no byte cannot finish the copy: fail so the caller removes the partial target.
                if (bytesWritten === 0) throw new Error("short write: target wrote 0 bytes");
                written += bytesWritten;
            }
        }
        size += bytesRead;
    }
    return { size, sha256: hash.digest("hex") };
}

/** The SHA-256 of the open file `source`, up to `size`, the size of the `fstat` that the caller compares after the read. */
export async function hashDescriptor(source: FileHandle, size: number): Promise<Result<ReadBytes, FsError>> {
    try {
        return ok(await readDescriptor(source, size));
    } catch (cause) {
        return err({ type: "io_failed", op: "hashDescriptor", cause });
    }
}

/**
 * Copy the open file `source` into the new file `target`, up to `size`, the size of its `fstat`, and hash the bytes
 * while they stream. The copy reads the descriptor that the confinement rule opened, never a path, thus a writer that
 * swaps a folder after the open cannot change what is copied. The target must not exist.
 */
export async function copyFromDescriptor(source: FileHandle, size: number, target: string): Promise<Result<ReadBytes, FsError>> {
    let handle: FileHandle;
    try {
        handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (cause) {
        return err({ type: "io_failed", op: "copyFromDescriptor", cause });
    }
    try {
        return ok(await readDescriptor(source, size, handle));
    } catch (cause) {
        await rm(target, { force: true });
        return err({ type: "io_failed", op: "copyFromDescriptor", cause });
    } finally {
        await handle.close();
    }
}

/** Make the sources dir with the mode `0700` when it is absent. No other user of the machine reaches a staged file. */
async function ensureSourcesDir(dir: string): Promise<Result<void, FsError>> {
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // `mkdir` gives its mode only to a folder that it makes.
        if (process.platform !== "win32") await chmod(dir, 0o700);
        return ok(undefined);
    } catch (cause) {
        return err({ type: "io_failed", op: "ensureSourcesDir", cause });
    }
}

/** One probe link of a new file inside `dir`: `true` when the file system of `dir` links. The probe files go after it. */
async function probeLink(dir: string, call: LinkCall): Promise<boolean> {
    if ((await ensureSourcesDir(dir)).isErr()) return false;
    const probe = join(dir, `.link-probe-${randomUUIDv7()}`);
    try {
        await writeFile(probe, "probe", { mode: 0o600, flag: "wx" });
        await call(probe, `${probe}-link`);
        return true;
    } catch {
        return false;
    } finally {
        await rm(probe, { force: true });
        await rm(`${probe}-link`, { force: true });
    }
}

/** Whether the sources dir `probeDir` can link, from one probe link at the first call, kept for the process. */
export function probedLink(probeDir: string, call: LinkCall): { readonly links: () => Promise<boolean> } {
    let probe: Promise<boolean> | null = null;
    return { links: () => (probe ??= probeLink(probeDir, call)) };
}

/** The link of the file system. */
export const DEFAULT_LINK: LinkCall = (existing, target) => link(existing, target);

/** The reads of {@link copyWarningOf}. Tests replace each one. */
export type CopyProbeOpts = {
    /** The sources dir of this channel. */
    readonly sourcesDir: string;
    /** Whether the sources dir can link a file. Real: one probe link for each process. */
    readonly links: () => Promise<boolean>;
    /** The device of a path, from its `stat`, or `null` when it cannot be read. */
    readonly deviceOf: (path: string) => Promise<number | null>;
};

/** The production {@link CopyProbeOpts}. The probe link runs once for each process, and the server keeps its result. */
export const DEFAULT_COPY_PROBE_OPTS: CopyProbeOpts = {
    sourcesDir: env.sourcesDir,
    links: probedLink(env.sourcesDir, DEFAULT_LINK).links,
    deviceOf: (path) =>
        stat(path).then(
            (facts) => facts.dev,
            () => null,
        ),
};

/** A copy warning: its text, and the paths of the add that it names. A consent to the copy covers these paths only. */
export type CopyWarning = { readonly text: string; readonly paths: readonly string[] };

/**
 * Whether `copy`, the paths of the copy warning that a client showed to the person, names each path of `warning`. The
 * add computes the warning again, thus a path that the shown warning did not name gets no consent.
 */
export function copyConsented(warning: CopyWarning, copy: readonly string[] | undefined): boolean {
    const shown = new Set(copy);
    return warning.paths.every((path) => shown.has(path));
}

/**
 * The copy warning of the paths of an add, or `null` when staging can link each of them: a warning when the sources
 * dir cannot link, when a path is on another device than the sources dir, or when a path is in `uncopied`, the items
 * whose last pass found files that it could not link. Call it after the source rules passed. It reads only the `stat`
 * of each path and opens no file of it.
 */
export async function copyWarningOf(
    paths: readonly string[],
    opts: CopyProbeOpts = DEFAULT_COPY_PROBE_OPTS,
    uncopied: ReadonlySet<string> = new Set(),
): Promise<CopyWarning | null> {
    if (paths.length === 0) return null;
    if (!(await opts.links())) {
        return {
            text: "The data folder of Inflexa cannot link files, thus staging copies each file of a source, and the copy uses disk space equal to the size of the source.",
            paths,
        };
    }
    const own = await opts.deviceOf(opts.sourcesDir);
    const devices = await Promise.all(paths.map((path) => opts.deviceOf(path)));
    const other = new Set(paths.filter((_, index) => own !== null && devices[index] !== null && devices[index] !== own));
    const known = paths.filter((path) => uncopied.has(path) && !other.has(path));
    const texts: string[] = [];
    if (other.size > 0) {
        texts.push(
            `${[...other].map(displayPath).join(", ")} ${other.size === 1 ? "is" : "are"} on another volume than the data folder of Inflexa, thus staging copies each file, and the copy uses disk space equal to the size of the source.`,
        );
    }
    if (known.length > 0) {
        texts.push(
            `Staging could not link some files of ${known.map(displayPath).join(", ")}, thus it copies them, and each copy uses disk space equal to the size of its file.`,
        );
    }
    return texts.length === 0 ? null : { text: texts.join(" "), paths: [...other, ...known] };
}
