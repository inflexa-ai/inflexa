/**
 * Backend-agnostic mount model — the single source of truth for the
 * container-side paths, writable step subdirectories, and lib-store env
 * that both the Docker and K8s clients translate into their own mount
 * mechanism (`HostConfig.Binds` vs `volumes`/`volumeMounts`).
 *
 * The storage contract (CLAUDE.md "Storage Layout"): a flat read-only
 * mount of the analysis tree at `/{resourceId}`, a nested read-write
 * mount at `/{resourceId}/runs/{runId}/{stepId}` for the step's
 * artifacts, and the lib store read-only at `/mnt/libs`.
 *
 * A caller can declare its own `writableTail` in place of the step tail — a
 * workspace-relative path that becomes the one read-write mount, with no step
 * subdirectories under it. The session derivation declares one; the run path
 * declares none and keeps the step tail. Thus a sandbox writes into the step
 * directory or into the one declared tail, and nowhere else.
 *
 * The precedence is a refusal, not an order: `readOnly` and `writableTail` state
 * opposite things about the same mount, thus a coordinate set that carries both
 * throws here — the same as a crafted id. No caller can hold both and get a
 * silently chosen winner.
 *
 * Container paths are a function of `resourceId` alone — they never carry the
 * host location of the tree. Where that tree physically lives is the embedder's
 * (`resolveWorkspaceRoot`); the two are reconciled per backend: Docker binds the
 * resolved root directly, K8s addresses it as a `subPath` into the session PVC
 * (see {@link buildSessionSubPaths}).
 */

import { scopeResource, type SpawnSession } from "../auth/types.js";
import { assertSafeId, assertSafeTail, HARNESS_PRIVATE_DIR, isPrivate, STEP_WORK_DIR } from "../workspace/paths.js";
import type { SandboxReadMounts, SandboxReadVolume, SandboxSpec, ToolchainSource } from "./types.js";

/**
 * Container mountpoint of the package store. Exported because it is also the
 * default read root of the discovery tools: a host whose own process sees the
 * store the way the sandbox does configures nothing further.
 */
export const LIBS_CONTAINER_PATH = "/mnt/libs";
export const EXEC_RECORDS_CONTAINER_PATH = "/mnt/exec-records";

/** Container path of the per-analysis read-write cache, when a farm resolution carries a cache location. */
export const FARM_CACHE_CONTAINER_PATH = "/mnt/libs/cache";

/**
 * Container path of the mounted farm, keyed on the declared toolchain. With
 * `"image"` the farm mounts at `/mnt/libs/farm`. With `"store"` (or absent)
 * it stays `/mnt/libs/current`, because the baked resolvers of the old
 * images name that path.
 */
export function farmContainerPath(toolchainSource: ToolchainSource | undefined): string {
    return toolchainSource === "image" ? `${LIBS_CONTAINER_PATH}/farm` : `${LIBS_CONTAINER_PATH}/current`;
}

export type MountPlanCoords = {
    analysisId: string;
    runId: string;
    stepId: string;
    /**
     * Enforced read-only: emit no read-write step mount. The container sees only
     * the read-only analysis tree (plus container-local `/tmp`). Used by the
     * a generic read-only agent that must not mutate analysis files.
     */
    readOnly?: boolean;
    /**
     * The declared write tail: a workspace-relative path that takes the place of the
     * step tail as the one read-write mount, with no step subdirectories under it.
     * Each segment passes the safe-id discipline of the step builder. Absent keeps
     * the step tail, thus the run path is unchanged. A tail beside `readOnly` is a
     * contradiction, and the builders refuse it.
     */
    writableTail?: string;
    /** The workspace-relative directory of the exec records of the lease, mounted read-write in each machine of the lease. */
    recordTail: string;
};

export function mountCoordsOf(session: SpawnSession, spec: Pick<SandboxSpec, "readOnly" | "writableTail" | "recordTail">): MountPlanCoords {
    return {
        analysisId: scopeResource(session.scope).resourceId,
        runId: session.runFrame.runId,
        stepId: session.runFrame.stepId,
        readOnly: spec.readOnly,
        writableTail: spec.writableTail,
        recordTail: spec.recordTail,
    };
}

export type MountPlanStores = {
    /** Lib store is mounted at `/mnt/libs`, with the farm nested inside it, and its env is emitted. */
    libs: boolean;
    /**
     * The declared toolchain owner. Keys the farm container path and the
     * resolver env. Absent means `"store"`: the legacy environment,
     * byte-identical to the one before the field existed.
     */
    toolchainSource?: ToolchainSource;
    /** The farm resolution carries a cache location, mounted read-write at `/mnt/libs/cache`. */
    cache?: boolean;
};

export type MountPlan = {
    /** Flat read-only mount of the whole analysis tree. */
    readonlyTreePath: string;
    /**
     * Nested read-write mount, also the WorkingDir: the step's artifact directory,
     * or the declared write tail in its place. Undefined for a read-only sandbox —
     * no writable mount exists; the WorkingDir falls back to the read-only tree
     * root.
     */
    writableStepPath?: string;
    /** Container WorkingDir: the writable mount, or the RO tree root in
     *  read-only mode. */
    workingDir: string;
    /** Container path of the lib store, present only when `libs`. */
    libsPath?: string;
    /** Container path of the farm of the analysis, present only when `libs`. Keyed on the toolchain source. */
    farmPath?: string;
    /** Container path of the read-write cache, present only when `libs` and `cache`. */
    cachePath?: string;
    /** Container path of the exec records of the lease. */
    recordsPath: string;
    /** The workspace-relative source of the records mount. */
    recordTail: string;
    /** Each index root, read-only at `/project/{indexRootId}`, in the order of the view, at most {@link MAX_MOUNTED_INDEX_ROOTS}. */
    indexRootMounts: readonly { readonly indexRootId: string; readonly hostPath: string; readonly containerPath: string }[];
    /**
     * Each other analysis, read-only at `/{analysisId}`, with an empty read-only directory over its `.sandbox`, which
     * holds its exec records. A tree with no `.sandbox` has no `privatePath`: its read-only mount gives no mountpoint.
     */
    siblingMounts: readonly { readonly analysisId: string; readonly hostPath: string; readonly containerPath: string; readonly privatePath?: string }[];
    /** Each mount of the read volume of the host. */
    hostMounts: readonly { readonly containerPath: string; readonly subPath: string }[];
    /** Each folder of the own tree that mounts over the read volume, with its path relative to the root of the tree. */
    localFolderMounts: readonly { readonly containerPath: string; readonly tail: string }[];
    /** Env merged into the sandbox container: provenance + lib-store vars. */
    env: Record<string, string>;
};

/**
 * The top-level directories of the sandbox image (`images/sandbox-base/Dockerfile`): the root of its base image
 * rocker/r-ver (Ubuntu), `/rocker_scripts`, and `/workspace`. The list must follow the image. A sibling mounts at
 * `/{analysisId}`, thus a sibling with one of these ids, or with a hidden name such as `.dockerenv`, would cover an
 * entry of the image in the sandbox of each other analysis of the project. Such a sibling gets no mount, and the read
 * tools of the host still reach it.
 */
const IMAGE_ROOT_DIRS = [
    "bin",
    "boot",
    "dev",
    "etc",
    "home",
    "lib",
    "lib32",
    "lib64",
    "libx32",
    "media",
    "mnt",
    "opt",
    "proc",
    "root",
    "run",
    "sbin",
    "srv",
    "sys",
    "tmp",
    "usr",
    "var",
    "rocker_scripts",
    "workspace",
];

/** The index roots that one sandbox mounts at most. The project map states the count of the others. */
export const MAX_MOUNTED_INDEX_ROOTS = 64;
/** The container path of the project files: one directory for each index root of the view. */
export const PROJECT_CONTAINER_PATH = "/project";

/** K8s `subPath` strings into the session PVC. No leading or trailing slash. */
export type SessionSubPaths = {
    /** Read-only mount of the whole analysis tree. */
    readonly ro: string;
    /** Read-write mount of the step's artifact dir, or of the declared tail; absent when read-only. */
    readonly rw?: string;
    /** Read-write mount of the exec records of the lease. */
    readonly records: string;
};

/**
 * The work tail of a step beneath an analysis's workspace root, in both container and PVC-relative space: the one
 * directory that the agent of the step writes. The host writes the summary of the step beside it, in the step
 * directory. The harness owns this layout (workspace-layout spec).
 */
function stepTail(runId: string, stepId: string): string {
    // The single builder feeding both the container RW path (`buildMountPlan`)
    // and the K8s RW subPath (`buildSessionSubPaths`); validate here so a crafted
    // `stepId` cannot inject a `..`/`/` into either.
    assertSafeId(runId, "runId");
    assertSafeId(stepId, "stepId");
    return `runs/${runId}/${stepId}/${STEP_WORK_DIR}`;
}

/** The one writable mount of a sandbox: its workspace-relative tail, one directory that the host pre-makes. */
export type SandboxWriteTail = {
    /** The tail beneath the workspace root, in both container and PVC-relative space. */
    readonly tail: string;
};

/**
 * The write tail of a sandbox, or `undefined` when the sandbox holds no write mount.
 *
 * The one owner of the rule, read by the container path, the PVC subPath, and the
 * host-side preparation alike. Thus the directory the harness makes and the
 * directory the sandbox mounts are provably the same one.
 *
 * `readOnly` beside a declared tail states two opposite things about one mount, thus
 * it throws rather than picking a winner.
 */
export function sandboxWriteTail(coords: MountPlanCoords): SandboxWriteTail | undefined {
    // The two ids reach the sandbox name, the ownership labels, and the registry row on every path, not the
    // step tail alone. Thus they take their validation before any branch, and a crafted id is refused even
    // where no step directory is built.
    assertSafeId(coords.runId, "runId");
    assertSafeId(coords.stepId, "stepId");
    if (coords.writableTail === undefined) {
        return coords.readOnly ? undefined : { tail: stepTail(coords.runId, coords.stepId) };
    }
    if (coords.readOnly) {
        throw new Error(`sandbox mount: a read-only sandbox cannot declare a write tail (got ${coords.writableTail})`);
    }
    // The segments come back validated, thus the join below re-splits nothing.
    return { tail: assertSafeTail(coords.writableTail).join("/") };
}

/**
 * K8s `subPath`s for the session-PVC mounts.
 *
 * `workspaceSubPath` is the analysis's workspace root expressed relative to the PVC root —
 * i.e. `relative(pvcRoot, resolveWorkspaceRoot(analysisId))`. Deriving the subPaths from the
 * same resolver that `precreateStepTree` mkdirs under is what makes the directory the harness
 * creates and the directory the pod mounts provably the same one. Hardcoding `{analysisId}`
 * here instead would silently mount elsewhere for any embedder whose roots are not laid out
 * as `{pvcRoot}/{analysisId}` — a coupling nothing in the type system would catch.
 */
export function buildSessionSubPaths(coords: MountPlanCoords, workspaceSubPath: string): SessionSubPaths {
    if (workspaceSubPath.length === 0 || workspaceSubPath.startsWith("/") || workspaceSubPath.split("/").includes("..")) {
        throw new Error(
            `buildSessionSubPaths: workspaceSubPath must be a non-empty PVC-root-relative path without '..' (got ${JSON.stringify(workspaceSubPath)})`,
        );
    }
    const write = sandboxWriteTail(coords);
    return {
        ro: workspaceSubPath,
        rw: write === undefined ? undefined : `${workspaceSubPath}/${write.tail}`,
        records: `${workspaceSubPath}/${assertSafeTail(coords.recordTail, "recordTail").join("/")}`,
    };
}

/**
 * Lib-store package-discovery env, keyed on the declared toolchain.
 * PYTHONPATH is intentionally omitted — system Python resolves through a
 * `.pth` file in the lib store.
 *
 * With `"store"` (or absent) the env is byte-identical to the legacy one:
 * the conda `bin` under `/mnt/libs/current`, thus an old embedder keeps its
 * exact environment. With `"image"` the image owns the toolchain: `PATH`
 * holds `/opt/conda/bin` before the farm `python/bin` at the end, thus a
 * farm script never shadows an image tool. The cache env points into the
 * read-write cache mount only when it is present — the entrypoint fallback
 * covers the caches otherwise.
 */
function libStoreEnv(toolchainSource: ToolchainSource | undefined, cache: boolean): Record<string, string> {
    if (toolchainSource !== "image") {
        return {
            R_LIBS_SITE: "/mnt/libs/current/r/github:/mnt/libs/current/r/bioconductor:/mnt/libs/current/r/cran",
            NODE_PATH: "/mnt/libs/current/node/node_modules",
            PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/mnt/libs/current/conda/bin",
        };
    }
    const farm = farmContainerPath(toolchainSource);
    const env: Record<string, string> = {
        R_LIBS_SITE: `${farm}/r/github:${farm}/r/bioconductor:${farm}/r/cran`,
        NODE_PATH: "/opt/node/node_modules",
        PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/conda/bin:${farm}/python/bin`,
    };
    if (cache) {
        env.NUMBA_CACHE_DIR = `${FARM_CACHE_CONTAINER_PATH}/numba-cache`;
        env.MPLCONFIGDIR = `${FARM_CACHE_CONTAINER_PATH}/matplotlib_config`;
    }
    return env;
}

/**
 * The mounts of a read volume of the host, and of the local folders over it. A mount above the writable folder is the
 * normal case. Each refusal is a defect of the host, thus it throws, the same as for a crafted id.
 */
function readVolumeMountsOf(
    volume: SandboxReadVolume,
    treePath: string,
    writablePath: string | undefined,
): Pick<MountPlan, "hostMounts" | "localFolderMounts"> {
    const segmentsOf = (path: string, label: string): string[] => {
        const segments = assertSafeTail(path, label);
        if (segments.some(isPrivate)) throw new Error(`read volume: ${path} names the records of the harness`);
        return segments;
    };
    const hostMounts = volume.mounts.map(({ mountPath, subPath }) => {
        if (!mountPath.startsWith("/")) throw new Error(`read volume: the mount path ${mountPath} is not absolute`);
        const [top = "", ...rest] = segmentsOf(mountPath.slice(1), "mountPath");
        if (top.startsWith(".") || IMAGE_ROOT_DIRS.includes(top)) throw new Error(`read volume: ${mountPath} would cover an entry of the sandbox image`);
        return { containerPath: ["", top, ...rest].join("/"), subPath: segmentsOf(subPath, "subPath").join("/") };
    });
    const localFolderMounts = volume.localFolders.map((folder) => {
        const tail = segmentsOf(folder, "localFolder").join("/");
        return { containerPath: `${treePath}/${tail}`, tail };
    });
    const taken = new Set([treePath]);
    for (const { containerPath } of [...hostMounts, ...localFolderMounts]) {
        if (taken.has(containerPath)) throw new Error(`read volume: ${containerPath} has two mounts`);
        taken.add(containerPath);
        if (writablePath !== undefined && `${containerPath}/`.startsWith(`${writablePath}/`)) {
            throw new Error(`read volume: ${containerPath} would cover the writable folder of the sandbox`);
        }
    }
    const localPaths = new Set(localFolderMounts.map(({ containerPath }) => containerPath));
    for (const { containerPath } of hostMounts) {
        if (containerPath.split("/").some((_, index, segments) => localPaths.has(segments.slice(0, index + 1).join("/")))) {
            throw new Error(`read volume: ${containerPath} would cover a part of a local folder`);
        }
    }
    return { hostMounts, localFolderMounts };
}

export function buildMountPlan(coords: MountPlanCoords, stores: MountPlanStores, readMounts: Omit<SandboxReadMounts, "ownRoot">): MountPlan {
    const { analysisId } = coords;
    // `analysisId` becomes the RO mount point `/{analysisId}` even in read-only
    // mode (where `stepTail` — which validates runId/stepId — is not reached).
    assertSafeId(analysisId, "analysisId");
    const readonlyTreePath = `/${analysisId}`;
    const write = sandboxWriteTail(coords);
    const writableStepPath = write === undefined ? undefined : `${readonlyTreePath}/${write.tail}`;
    const cache = stores.libs && stores.cache === true;
    const recordTail = assertSafeTail(coords.recordTail, "recordTail").join("/");
    // An id is a mount point, thus each id runs the safe-id rule. A sibling never takes the own tree, the project root,
    // or a directory of the image, and an id mounts once.
    const indexRootIds = new Set<string>();
    const indexRootMounts = readMounts.indexRoots
        .filter((indexRoot) => {
            assertSafeId(indexRoot.indexRootId, "indexRootId");
            if (indexRootIds.has(indexRoot.indexRootId)) return false;
            indexRootIds.add(indexRoot.indexRootId);
            return true;
        })
        .slice(0, MAX_MOUNTED_INDEX_ROOTS)
        .map((indexRoot) => ({ ...indexRoot, containerPath: `${PROJECT_CONTAINER_PATH}/${indexRoot.indexRootId}` }));
    const siblingIds = new Set<string>([analysisId, PROJECT_CONTAINER_PATH.slice(1), ...IMAGE_ROOT_DIRS]);
    const siblingMounts = readMounts.siblings
        .filter((sibling) => {
            assertSafeId(sibling.analysisId, "siblingId");
            if (sibling.analysisId.startsWith(".") || siblingIds.has(sibling.analysisId)) return false;
            siblingIds.add(sibling.analysisId);
            return true;
        })
        .map((sibling) => ({
            analysisId: sibling.analysisId,
            hostPath: sibling.hostPath,
            containerPath: `/${sibling.analysisId}`,
            privatePath: sibling.hasPrivateDir ? `/${sibling.analysisId}/${HARNESS_PRIVATE_DIR}` : undefined,
        }));
    if (readMounts.volume !== undefined && readMounts.indexRoots.length + readMounts.siblings.length > 0) {
        throw new Error("read volume: the index roots and the siblings come from the volume, and the session volume gives none");
    }
    const { hostMounts, localFolderMounts } =
        readMounts.volume === undefined ? { hostMounts: [], localFolderMounts: [] } : readVolumeMountsOf(readMounts.volume, readonlyTreePath, writableStepPath);
    const watched = new Set([
        readonlyTreePath,
        ...[...indexRootMounts, ...siblingMounts, ...hostMounts].map(({ containerPath }) => containerPath.split("/", 2).join("/")),
    ]);
    const env: Record<string, string> = { PROVENANCE_WATCH_DIRS: [...watched].join(","), EXEC_RECORD_DIR: EXEC_RECORDS_CONTAINER_PATH };
    if (stores.libs) Object.assign(env, libStoreEnv(stores.toolchainSource, cache));

    return {
        readonlyTreePath,
        writableStepPath,
        workingDir: writableStepPath ?? readonlyTreePath,
        libsPath: stores.libs ? LIBS_CONTAINER_PATH : undefined,
        farmPath: stores.libs ? farmContainerPath(stores.toolchainSource) : undefined,
        cachePath: cache ? FARM_CACHE_CONTAINER_PATH : undefined,
        recordsPath: EXEC_RECORDS_CONTAINER_PATH,
        recordTail,
        indexRootMounts,
        siblingMounts,
        hostMounts,
        localFolderMounts,
        env,
    };
}
