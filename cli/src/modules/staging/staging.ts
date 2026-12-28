import type { BigIntStats } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../../lib/fs.ts";
import { foldEntry } from "../../lib/source_entry.ts";
import { localFileSystemOf } from "../../lib/win32_volume.ts";

/**
 * Directory names a walk of a folder of the person never descends into. The first group
 * mirrors the harness's sandbox-side `IGNORED_DIRS` (`sandbox/ignored-dirs.ts`)
 * so what a walk counts matches what the harness's own walks treat as
 * data. The second group is cli-specific: source control and the anchor-marker
 * dir show up whenever a user names a project root, and
 * are never analysis data. The third group holds the scratch trees of the workflow
 * engines (Nextflow `work`, `.nextflow`, `.snakemake`) and the macOS archive
 * droppings (`__MACOSX`): each can hold more files than the data beside it. Kept
 * as a cli-owned constant (not imported from the harness) because the lists answer
 * different questions — runtime tool noise vs. what counts as user data — and only
 * happen to overlap today.
 */
const IGNORED_WALK_DIRS: ReadonlySet<string> = new Set([
    ".ruff_cache",
    "__pycache__",
    ".cache",
    ".ipynb_checkpoints",
    "node_modules",
    ".Rproj.user",
    ".git",
    ".inflexa",
    "work",
    ".nextflow",
    ".snakemake",
    "__MACOSX",
]);

const IGNORED_WALK_DIRS_FOLDED: ReadonlySet<string> = new Set([...IGNORED_WALK_DIRS].map(foldEntry));

/** Whether a pass skips a folder of this name. NTFS ignores the case of a name, thus on win32 `Work` and `.GIT` match too. */
export function isIgnoredWalkDir(name: string, platform: NodeJS.Platform): boolean {
    return platform === "win32" ? IGNORED_WALK_DIRS_FOLDED.has(foldEntry(name)) : IGNORED_WALK_DIRS.has(name);
}

/**
 * How many `lstat` calls one walk keeps in flight. A tree on a hung mount holds this many threads of the file pool of its
 * process, for as long as the mount hangs. A detached server, and a foreground server outside Windows, request a pool of
 * at least 64 threads, thus the other file calls of the server keep their threads. A pool size that the person sets, and
 * a foreground server on Windows, keep their own pool.
 */
export const METADATA_WIDTH = 16;

/** The entries that one walk visits at most. The listing goes into the context of a model, which reads far fewer rows. */
export const MAX_WALK_ENTRIES = 10_000;

/** What a walk reads the disk with, and its limit. */
export type WalkOpts = {
    /** The `lstat` of an entry, with exact `bigint` file ids. */
    readonly lstat: (path: string) => Promise<BigIntStats>;
    /** The entries that the walk visits at most: each file, folder, link, and entry that it cannot read. */
    readonly maxEntries: number;
};

/** The disk of the process, and {@link MAX_WALK_ENTRIES}. */
export const DEFAULT_WALK_OPTS: WalkOpts = { lstat: (path) => lstat(path, { bigint: true }), maxEntries: MAX_WALK_ENTRIES };

/** A regular file that a walk found: its path relative to the walked directory, and its size from the `lstat` of the walk. */
export type WalkedFile = { readonly rel: string; readonly size: number };

/** The files a walk found, and the entries it could not read. */
export type WalkResult = {
    /** The files of each folder in `readdir` order, then the files of each of its subfolders, depth first. */
    readonly files: WalkedFile[];
    /** Paths relative to the walked directory that the walk could not read. `""` is the walked directory itself. */
    readonly skipped: string[];
    /** True when the walk reached {@link WalkOpts.maxEntries}: the tree can hold more than `files` and `skipped`. */
    readonly truncated: boolean;
};

/**
 * The key of a file or a folder by its identity. The `bigint` form keeps each bit of a 64-bit file id: an NTFS id
 * exceeds 2^53, and a Number of it can round onto the id of a different folder.
 */
export function fileIdentityOf(stats: Pick<BigIntStats, "dev" | "ino">): string {
    return `${stats.dev}:${stats.ino}`;
}

/** The id of a file that has no unique 64-bit id, as ReFS can give it. */
const NO_FILE_ID = 0xffff_ffff_ffff_ffffn;

/**
 * The file id and the serial number of the volume, on NTFS only. NTFS raises a sequence number in the id of each new file at
 * the same place, and the serial number stays with the volume. The ids of FAT, FAT32, and exFAT are not stable and not
 * unique (MS-FSCC, 2.1.9). No creation time: a file that takes a name that was free for less than 15 seconds also takes
 * over the creation time of the older file.
 */
function identityOnWindows(dev: bigint, ino: bigint, fileSystemOf: typeof localFileSystemOf): string | null {
    // A high sequence number sets the first bit, which a runtime can give as a sign.
    const id = BigInt.asUintN(64, ino);
    if (dev === 0n || id === 0n || id === NO_FILE_ID || fileSystemOf(dev) !== "NTFS") return null;
    return `${id.toString(36)}-${dev.toString(36)}`;
}

/**
 * The inode and the birth time of a file: they stay through a rename, an edit in place, a hard link, and a new connection
 * of its drive, and a copy gets others. Without the device, because an external drive gets a new one when it connects
 * again. `null` when the file system gives no birth time, or no lasting inode of its own: an empty file on exFAT and FAT32
 * has a negative one on macOS, which changes. Windows has a rule of its own: {@link identityOnWindows}.
 *
 * On Linux, a birth time that is equal to the change time is a doubt and gives `null`. When the system refuses `statx`, Bun
 * gives the change time as the birth time, and each edit and each rename moves it. A new file on a good system shows the
 * same until its first change, and the hard link of a pass is such a change.
 */
export function lastingIdentityOf(
    { dev, ino, birthtimeNs, ctimeNs }: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs" | "ctimeNs">,
    platform: NodeJS.Platform = process.platform,
    fileSystemOf: typeof localFileSystemOf = localFileSystemOf,
): string | null {
    if (platform === "win32") return identityOnWindows(dev, ino, fileSystemOf);
    // A runtime can give the 64 bits with or without a sign.
    const inode = BigInt.asIntN(64, ino);
    if (birthtimeNs <= 0n || inode <= 0n) return null;
    if (platform === "linux" && birthtimeNs === ctimeNs) return null;
    return `${inode.toString(36)}-${birthtimeNs.toString(36)}`;
}

/** What the `lstat` of one entry of a folder showed. */
type Entry =
    | { readonly kind: "file"; readonly rel: string; readonly size: number }
    | { readonly kind: "dir"; readonly name: string; readonly path: string; readonly rel: string; readonly facts: BigIntStats }
    | { readonly kind: "skipped"; readonly rel: string }
    | { readonly kind: "none" };

/**
 * Enumerate the regular files under `dir`, with paths relative to `dir` and the size of each. The walk stays inside
 * `dir`: `lstat` decides the kind of each entry, thus a symbolic link and a junction are left out and never followed,
 * and only a regular file is yielded. The noise folders of {@link isIgnoredWalkDir} are not entered. A folder that the
 * walk entered already, under a bind mount, is not entered again. An entry that cannot be read (`EACCES`, `EIO`, and
 * others) is named in `skipped`; a path that vanished during the walk (`ENOENT`) is skipped silently.
 *
 * The walk reads one folder at a time, depth first, and stops at `opts.maxEntries` entries. The names of a folder go
 * to at most {@link METADATA_WIDTH} `lstat` calls in flight, and the read of the next name waits for a free call, thus
 * no call waits in a queue. The names that `opendir` holds are the residual: Bun 1.4.2 reads a whole folder at its
 * first read.
 */
export async function walkFiles(dir: string, opts: WalkOpts = DEFAULT_WALK_OPTS): Promise<WalkResult> {
    const files: WalkedFile[] = [];
    const skipped: string[] = [];
    const entered = new Set<string>();
    let visited = 0;
    let truncated = false;
    function failed(rel: string, cause: unknown): Entry {
        return errnoCode(cause) === "ENOENT" ? { kind: "none" } : { kind: "skipped", rel };
    }
    function entryOf(path: string, rel: string, name: string, facts: BigIntStats): Entry {
        if (facts.isFile()) return { kind: "file", rel, size: Number(facts.size) };
        if (facts.isDirectory()) return { kind: "dir", name, path, rel, facts };
        return { kind: "none" };
    }
    async function walk(path: string, rel: string, self: BigIntStats): Promise<void> {
        if (visited >= opts.maxEntries) {
            truncated = true;
            return;
        }
        const identity = fileIdentityOf(self);
        if (entered.has(identity)) return;
        entered.add(identity);
        // One slot for each name, in `readdir` order, filled when its `lstat` ends.
        const entries: Entry[] = [];
        const inFlight = new Set<Promise<void>>();
        try {
            for await (const dirent of await opendir(path)) {
                if (visited >= opts.maxEntries) {
                    truncated = true;
                    break;
                }
                visited += 1;
                // A walk that reaches the limit cannot know whether the tree holds more.
                if (visited === opts.maxEntries) truncated = true;
                if (inFlight.size >= METADATA_WIDTH) await Promise.race(inFlight);
                const index = entries.push({ kind: "none" }) - 1;
                const full = join(path, dirent.name);
                const entryRel = join(rel, dirent.name);
                const call: Promise<void> = opts.lstat(full).then(
                    (facts) => {
                        entries[index] = entryOf(full, entryRel, dirent.name, facts);
                    },
                    (cause: unknown) => {
                        entries[index] = failed(entryRel, cause);
                    },
                );
                const tracked: Promise<void> = call.finally(() => inFlight.delete(tracked));
                inFlight.add(tracked);
            }
        } catch (cause) {
            const entry = failed(rel, cause);
            if (entry.kind === "skipped") skipped.push(entry.rel);
        }
        await Promise.all(inFlight);
        const subdirs: Extract<Entry, { kind: "dir" }>[] = [];
        for (const entry of entries) {
            switch (entry.kind) {
                case "file":
                    files.push({ rel: entry.rel, size: entry.size });
                    break;
                case "skipped":
                    skipped.push(entry.rel);
                    break;
                case "dir":
                    if (!isIgnoredWalkDir(entry.name, process.platform)) subdirs.push(entry);
                    break;
                case "none":
                    break;
                default: {
                    const _exhaustive: never = entry;
                    throw new Error(`unhandled walk entry: ${JSON.stringify(_exhaustive)}`);
                }
            }
        }
        for (const sub of subdirs) await walk(sub.path, sub.rel, sub.facts);
    }
    let root: BigIntStats;
    try {
        root = await opts.lstat(dir);
    } catch (cause) {
        const entry = failed("", cause);
        return { files, skipped: entry.kind === "skipped" ? [""] : [], truncated };
    }
    if (!root.isDirectory()) return { files, skipped: [""], truncated };
    await walk(dir, "", root);
    return { files, skipped, truncated };
}
