import type { BigIntStats, Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import PQueue from "p-queue";
import { errnoCode } from "../../lib/fs.ts";
import { foldEntry } from "../../lib/source_entry.ts";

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
export const IGNORED_WALK_DIRS: ReadonlySet<string> = new Set([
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

/** Which directories a walk does not descend into. */
export type WalkFilter = {
    /** Directory names the walk does not descend into. */
    readonly ignoredDirs: ReadonlySet<string>;
};

/** The filter of each walk over a folder of the person: the noise folders stay out. */
export const STAGING_WALK_FILTER: WalkFilter = { ignoredDirs: IGNORED_WALK_DIRS };

/**
 * How many `readdir` and `stat` calls one walk keeps in flight. A tree on a hung mount holds this many threads of the
 * file pool of its process, for as long as the mount hangs. A detached server, and a foreground server outside
 * Windows, request a pool of at least 64 threads, thus the other file calls of the server keep their threads. A pool
 * size that the person sets, and a foreground server on Windows, keep their own pool.
 */
const METADATA_WIDTH = 16;

/** The files a walk found, and the entries it could not read. */
export type WalkResult = {
    /** Paths relative to the walked directory, in the depth-first `readdir` order. */
    readonly files: string[];
    /** Paths relative to the walked directory that the walk could not read. `""` is the walked directory itself. */
    readonly skipped: string[];
};

/** One entry that a walk found, in the depth-first `readdir` order. */
type WalkNode =
    | { readonly kind: "file"; readonly rel: string }
    | { readonly kind: "skipped"; readonly rel: string }
    | { readonly kind: "dir"; readonly identity: string; readonly rank: readonly number[]; readonly children: readonly WalkNode[] };

/**
 * The key of a folder in a walk. The `bigint` form keeps each bit of a 64-bit file id: an NTFS id exceeds 2^53, and a
 * Number of it can round onto the id of a different folder.
 */
export function folderIdentityOf(stats: Pick<BigIntStats, "dev" | "ino">): string {
    return `${stats.dev}:${stats.ino}`;
}

/** `-1`, `0`, or `1`: the order of two positions in a depth-first walk, each the `readdir` index at each level. */
function compareRank(a: readonly number[], b: readonly number[]): number {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const delta = (a[i] ?? 0) - (b[i] ?? 0);
        if (delta !== 0) return Math.sign(delta);
    }
    return Math.sign(a.length - b.length);
}

/**
 * Recursively enumerate all files under `dir`, returning paths relative to `dir`.
 * Directories are traversed, not yielded; the `filter` leaves out ignored directories.
 * An entry that `readdir` does not report as a regular file — a symlink, a
 * directory, or a kind the file system does not report (`DT_UNKNOWN` on some NFS and
 * FUSE mounts) — is resolved with `stat`: a file is yielded, a directory is traversed,
 * and a dangling link is skipped — an unreadable target is a property of the user's
 * tree, not a failure of the walk.
 *
 * A directory gives its files under one path only, for each `(dev, ino)`: the path that comes first in a depth-first
 * walk of the `readdir` order. Thus a symlink that points back up the tree ends the descent, and two aliases of one
 * directory give the same paths, and the same file ids, on each run, whatever order the reads complete in. An entry
 * that cannot be read (`EACCES`, `EIO`, and others) is skipped and named in `skipped`; a path that vanished during
 * the walk (`ENOENT`) is skipped silently.
 *
 * The reads run off the event loop, with at most {@link METADATA_WIDTH} in flight. The paths come back in
 * the order a depth-first walk of the `readdir` order gives, whatever order the reads complete in.
 */
export async function walkFiles(dir: string, filter: WalkFilter): Promise<WalkResult> {
    const queue = new PQueue({ concurrency: METADATA_WIDTH });
    // The position of the alias of each directory that comes first in the depth-first order, of the ones met so far.
    // An alias that comes later stops at once; an alias that comes earlier takes the directory over, and the tree of
    // the alias it replaced is dropped below. Thus the outcome does not depend on the order the reads complete in.
    const winners = new Map<string, readonly number[]>();
    function claim(identity: string, rank: readonly number[]): boolean {
        const current = winners.get(identity);
        if (current !== undefined && compareRank(current, rank) <= 0) return false;
        winners.set(identity, rank);
        return true;
    }
    function failed(rel: string, cause: unknown): Extract<WalkNode, { kind: "skipped" }>[] {
        return errnoCode(cause) === "ENOENT" ? [] : [{ kind: "skipped", rel }];
    }
    // The priority is the depth, so deeper work runs first and the walk drains one subtree before it
    // opens the next. The queue then holds about one listing for each level, as a recursive walk does,
    // and not the whole frontier of the tree.
    async function walk(path: string, rel: string, rank: readonly number[], self: BigIntStats): Promise<WalkNode> {
        const identity = folderIdentityOf(self);
        if (!claim(identity, rank)) return { kind: "dir", identity, rank, children: [] };
        const depth = rank.length;
        let entries: Dirent[];
        try {
            entries = await queue.add(() => readdir(path, { withFileTypes: true }), { priority: depth });
        } catch (cause) {
            return { kind: "dir", identity, rank, children: failed(rel, cause) };
        }
        const children = await Promise.all(
            entries.map(async (entry, index): Promise<WalkNode[]> => {
                const full = join(path, entry.name);
                const entryRel = join(rel, entry.name);
                if (entry.isFile()) return [{ kind: "file", rel: entryRel }];
                let target: BigIntStats;
                try {
                    target = await queue.add(() => stat(full, { bigint: true }), { priority: depth + 1 });
                } catch (cause) {
                    return failed(entryRel, cause);
                }
                if (target.isDirectory()) {
                    if (filter.ignoredDirs.has(entry.name)) return [];
                    return [await walk(full, entryRel, [...rank, index], target)];
                }
                return target.isFile() ? [{ kind: "file", rel: entryRel }] : [];
            }),
        );
        return { kind: "dir", identity, rank, children: children.flat() };
    }
    let root: BigIntStats;
    try {
        root = await stat(dir, { bigint: true });
    } catch (cause) {
        return { files: [], skipped: failed("", cause).map((node) => node.rel) };
    }
    const tree = await walk(dir, "", [], root);
    const files: string[] = [];
    const skipped: string[] = [];
    function collect(node: WalkNode): void {
        switch (node.kind) {
            case "file":
                files.push(node.rel);
                return;
            case "skipped":
                skipped.push(node.rel);
                return;
            case "dir": {
                const winner = winners.get(node.identity);
                if (winner === undefined || compareRank(winner, node.rank) !== 0) return;
                for (const child of node.children) collect(child);
                return;
            }
            default: {
                const _exhaustive: never = node;
                throw new Error(`unhandled walk node: ${JSON.stringify(_exhaustive)}`);
            }
        }
    }
    collect(tree);
    return { files, skipped };
}
