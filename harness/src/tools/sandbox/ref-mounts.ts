/**
 * The reference stores of one session, and the host read of one file in them.
 *
 * A sandbox mounts each store at `/mnt/refs/<mountName>`, and a store with the empty name at `/mnt/refs` itself. The
 * host reads the same bytes at the `hostPath` of the store. `list_available_refs` lists through this map, and the
 * script read tools read through it, thus each path that the listing gives opens in a read.
 */

import { constants as fsConstants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join as hostJoin } from "node:path";

import { err, ok, type Result } from "neverthrow";

import type { AgentSession } from "../../auth/types.js";
import type { EnvironmentStorePaths } from "../../config/environment-stores.js";
import { errnoOf } from "../../lib/fs-result.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { refMountContainerPath, REFS_CONTAINER_PATH } from "../../sandbox/mount-plan.js";

/** The directory of the records of a store: the download sources and the look cache. It is not reference data. */
export const STORE_METADATA_DIRECTORY = ".inflexa";

export type RefStoreDeps = Pick<EnvironmentStorePaths, "refStorePath" | "resolveRefStores">;

export type ActiveRefMount = {
    readonly mountName: string;
    readonly hostPath: string;
    readonly containerRoot: string;
};

/** The stores of one session. `writable` is `undefined` when no resolver is bound, thus no session store exists. */
export type ActiveRefMounts = {
    readonly mounts: readonly ActiveRefMount[];
    readonly writable: boolean | undefined;
};

/**
 * The stores that one session sees. A bound `resolveRefStores` gives the writable store and the read-only stores, and
 * the first store of a name wins. Otherwise one flat store at `/mnt/refs` reads from `refStorePath`, or from
 * `/mnt/refs` on the host.
 */
export async function activeRefMounts(deps: RefStoreDeps, session: AgentSession): Promise<ActiveRefMounts> {
    if (deps.resolveRefStores === undefined) {
        return {
            mounts: [{ mountName: "", hostPath: deps.refStorePath ?? REFS_CONTAINER_PATH, containerRoot: REFS_CONTAINER_PATH }],
            writable: undefined,
        };
    }
    const resolved = await deps.resolveRefStores(session);
    const seen = new Set<string>();
    const mounts: ActiveRefMount[] = [];
    for (const mount of [...(resolved.writable ? [resolved.writable] : []), ...resolved.readOnly]) {
        if (seen.has(mount.mountName)) continue;
        seen.add(mount.mountName);
        mounts.push({ mountName: mount.mountName, hostPath: mount.hostPath, containerRoot: refMountContainerPath(mount.mountName) });
    }
    return { mounts, writable: resolved.writable !== undefined };
}

/** Whether `path` names a place in the reference stores. */
export function isRefPath(path: string): boolean {
    return path.startsWith(`${REFS_CONTAINER_PATH}/`);
}

/** Whether any component of `relative` beneath `root` is a symlink — the no-follow gate. */
export async function crossesSymlink(root: string, relative: string): Promise<boolean> {
    let cursor = root;
    for (const segment of relative.split("/")) {
        cursor = hostJoin(cursor, segment);
        try {
            if ((await lstat(cursor)).isSymbolicLink()) return true;
        } catch {
            return false;
        }
    }
    return false;
}

/** The store and the store-relative path of a `/mnt/refs` path. A named store wins over the store at `/mnt/refs`. */
function locate(
    mounts: readonly ActiveRefMount[],
    segments: readonly string[],
): { readonly hostPath: string; readonly relative: readonly string[] } | undefined {
    const [first, ...rest] = segments;
    const named = mounts.find((mount) => mount.mountName !== "" && mount.mountName === first);
    if (named !== undefined) return { hostPath: named.hostPath, relative: rest };
    const flat = mounts.find((mount) => mount.mountName === "");
    return flat === undefined ? undefined : { hostPath: flat.hostPath, relative: segments };
}

const READ_NO_FOLLOW = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;

/** A read of a file of a reference store: no workspace root, thus no read target. */
export type RefFileResult =
    | { readonly kind: "ok"; readonly content: Buffer; readonly truncated: false }
    | { readonly kind: "truncated"; readonly content: Buffer; readonly totalSize: number }
    | { readonly kind: "not_found" }
    | { readonly kind: "out_of_scope" };

/**
 * Read one file of the reference stores by its `/mnt/refs` path, with at most `maxBytes` bytes. A path outside each
 * store, a path into store metadata, and a symlink on the path read as `out_of_scope`. A path that no store holds, and
 * a directory, read as `not_found`. An I/O failure is an error.
 */
export async function readRefFile(mounts: readonly ActiveRefMount[], path: string, maxBytes: number): Promise<Result<RefFileResult, string>> {
    if (!isRefPath(path) || path.includes("\0") || path.includes("\\")) return ok({ kind: "out_of_scope" });
    const segments = path.slice(REFS_CONTAINER_PATH.length + 1).split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return ok({ kind: "out_of_scope" });
    const located = locate(mounts, segments);
    if (located === undefined || located.relative.length === 0) return ok({ kind: "not_found" });
    if (located.relative[0] === STORE_METADATA_DIRECTORY) return ok({ kind: "out_of_scope" });
    const relative = located.relative.join("/");
    if (await crossesSymlink(located.hostPath, relative)) return ok({ kind: "out_of_scope" });
    let handle: FileHandle;
    try {
        handle = await open(hostJoin(located.hostPath, ...located.relative), READ_NO_FOLLOW);
    } catch (cause) {
        const code = errnoOf(cause);
        if (code === "ELOOP") return ok({ kind: "out_of_scope" });
        if (code === "ENOENT" || code === "ENOTDIR") return ok({ kind: "not_found" });
        return err(errorMessageOf(cause) ?? `${path} could not be opened`);
    }
    try {
        const stats = await handle.stat();
        if (!stats.isFile()) return ok({ kind: "not_found" });
        if (stats.size > maxBytes) {
            const content = Buffer.alloc(maxBytes);
            await handle.read(content, 0, maxBytes, 0);
            return ok({ kind: "truncated", content, totalSize: stats.size });
        }
        return ok({ kind: "ok", content: await handle.readFile(), truncated: false });
    } catch (cause) {
        return err(errorMessageOf(cause) ?? `${path} could not be read`);
    } finally {
        await handle.close();
    }
}
