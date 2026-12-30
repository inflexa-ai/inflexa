/** What is at the paths of a folder now. Two equal versions of one path show that nobody changed the file between the two looks. */

import { posix } from "node:path";

import { allWithConcurrency, within } from "../lib/async-utils.js";
import { diskVersionOf, openBelow } from "./confined-open.js";

/** `gone`: no file and no folder is at the path. */
export type FileLook = `file:${string}` | "folder" | "gone";

/** The looks by path. A path that gave no answer is absent: the disk was too slow, a link is on the way, the path has too many folders, or the list is too long. */
export type FileLooks = Readonly<Record<string, FileLook>>;

/** Look at each of these paths that is below the folder of the step. The paths are relative to the root of the analysis. */
export type LookAtFiles = (paths: readonly string[]) => Promise<FileLooks>;

const LOOK_WIDTH = 32;

/** Each folder on the way to a path is a look. A program in the sandbox can report a path of 64 KB, and one with 32,000 folders blocks the process for seconds. */
const DEPTH_LIMIT = 100;

/** The characters of all paths of one call. The looks go into the record of the call, and a program in the sandbox can report a list of 64 MiB, whose folders are 50 times as long. */
const SIZE_LIMIT = 16 * 1024 * 1024;

/** A command waits for its look. */
export const LOOK_LIMIT_MS = 10_000;

/**
 * `folder` is the folder of the step, relative to `root`. A network disk gives fresh attributes at an open, but its client keeps the
 * name of a moved folder for some time, unless somebody opens the folder that holds it. Thus each folder of a path opens before the
 * path, from `folder` down.
 */
export function createFileLooks({ root, folder, open = openBelow, limitMs = LOOK_LIMIT_MS }: LookOpts): LookAtFiles {
    const lookAt = async (path: string): Promise<FileLook | undefined> => {
        const opened = await open(root, path, "any", ({ handle }) => handle.stat({ bigint: true }));
        if (opened.isErr() || opened.value.kind === "out_of_scope") return undefined;
        if (opened.value.kind === "not_found") return "gone";
        return opened.value.value.isDirectory() ? "folder" : `file:${diskVersionOf(opened.value.value)}`;
    };
    return async (paths) => {
        const looks = new Map<string, FileLook>();
        const stop = new AbortController();
        const lookBelow = async (path: string): Promise<void> => {
            if (stop.signal.aborted) return;
            const parent = path === folder ? "folder" : looks.get(posix.dirname(path));
            // A look can reject, for example when a close fails on a network disk. The write or the command before it is done, thus its call must not fail.
            const look = parent === "folder" ? await lookAt(path).catch(() => undefined) : parent === undefined ? undefined : "gone";
            if (look !== undefined) looks.set(path, look);
        };
        const byDepth: string[][] = [];
        for (const path of withFolders(paths, folder)) (byDepth[path.split("/").length] ??= []).push(path);
        const work = async (): Promise<void> => {
            for (const level of Object.values(byDepth)) {
                await allWithConcurrency(
                    level.map((path) => () => lookBelow(path)),
                    LOOK_WIDTH,
                );
            }
        };
        await within(limitMs, work());
        stop.abort();
        // A copy: an open that answers after the limit still writes to the map.
        return Object.fromEntries(looks);
    };
}

type LookOpts = {
    readonly root: string;
    readonly folder: string;
    readonly open?: typeof openBelow;
    readonly limitMs?: number;
};

/**
 * The paths below `folder`, each one with the folders that lead to it. A path with more than {@link DEPTH_LIMIT} names below `folder` gets
 * no look, and neither does a path behind the {@link SIZE_LIMIT}.
 */
function withFolders(paths: readonly string[], folder: string): Set<string> {
    const all = new Set<string>();
    let size = 0;
    for (const path of paths) {
        if (size > SIZE_LIMIT) break;
        if (!path.startsWith(`${folder}/`) || path.slice(folder.length + 1).split("/").length > DEPTH_LIMIT) continue;
        for (let at = path; at !== folder && !all.has(at); at = posix.dirname(at)) {
            all.add(at);
            size += at.length;
        }
        all.add(folder);
    }
    return all;
}
