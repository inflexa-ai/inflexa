/**
 * The host directories of the roots, for a host that holds the files on a disk: the mounts of a sandbox, the scratch of
 * a profile, and the realization of `HostFiles` for a disk.
 */

import { posix } from "node:path";

import { okAsync, ResultAsync } from "neverthrow";

import { createNoopLogger } from "../lib/console-logger.js";
import type { FsError } from "../lib/fs-result.js";
import type { Logger } from "../lib/logger.js";
import { openBelow, type ConfinedOutcome, type OpenedBelow } from "./confined-open.js";
import { createDiskFiles } from "./disk-files.js";
import type { HostFiles, ReadRoot } from "./host-files.js";
import { isPrivate, type ResolveWorkspaceRoot } from "./paths.js";
import { resolveProjectViewOf, type ProjectIndexRoot, type ProjectView, type ResolveProjectView, type ViewSession } from "./project-view.js";
import { below, parseReadPath } from "./read-access.js";

/** What names the host directories of an embedder that holds each root on a disk. */
export type DiskRootsDeps = {
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly resolveProjectView: ResolveProjectView;
    readonly logger?: Logger;
};

/** The project files of each index root of a view are below this name in the root of the index root. */
export const INDEX_ROOT_FILES_DIR = "files";
/** The tree of the profile of an index root is below this name in the root of the index root. */
export const INDEX_ROOT_PROFILE_DIR = "profile";

function joinHost(root: string, relative: string): string {
    return relative === "" ? root : posix.join(root, relative);
}

/** The host directory of the staged files of an index root: the root of its reads and of its mount. */
export function indexRootFilesRoot(indexRoot: ProjectIndexRoot): string {
    return joinHost(indexRoot.root.hostPath, INDEX_ROOT_FILES_DIR);
}

/** The host root of the profile of an index root, from the project part of a view of its index root scope. */
function indexRootProfileRootOf(view: ProjectView, indexRootId: string): string | undefined {
    const indexRoot = view.project.indexRoots.find((entry) => entry.indexRootId === indexRootId);
    return indexRoot === undefined ? undefined : joinHost(indexRoot.root.hostPath, INDEX_ROOT_PROFILE_DIR);
}

/**
 * The host root of the own tree of a session: `resolveWorkspaceRoot` of the analysis, or the tree of the profile of the
 * index root of an index root scope, from the view. The harness never gives an index root id to `resolveWorkspaceRoot`.
 */
export async function resolveSessionRoot(deps: DiskRootsDeps, session: ViewSession): Promise<string> {
    if (session.scope.kind === "analysis") return deps.resolveWorkspaceRoot(session.scope.analysisId);
    const view = await resolveProjectViewOf(deps.resolveProjectView, session, undefined, deps.logger ?? createNoopLogger());
    if (view.isErr()) throw new Error(`the view of the index root ${session.scope.indexRootId} could not be resolved`, { cause: view.error });
    const root = indexRootProfileRootOf(view.value, session.scope.indexRootId);
    if (root === undefined) throw new Error(`the view of the index root scope does not hold the index root ${session.scope.indexRootId}`);
    return root;
}

/**
 * Open a file of another analysis by its canonical path `/{analysisId}/{path}`, under a view that the caller resolved
 * before, with no call of the port. The view must list the analysis: only the port tells that an unlisted id is an
 * analysis of the project. The path must be below its tree and outside its private directory. Only the attestation of
 * the reads of a step uses it: each such read passed the access of the step already, and the view of the start of the
 * step bounds the reads that it attests.
 */
export function openOtherAnalysisFile<T>(
    resolveWorkspaceRoot: ResolveWorkspaceRoot,
    view: ProjectView,
    path: string,
    use: (opened: OpenedBelow) => Promise<T>,
): ResultAsync<ConfinedOutcome<T>, FsError> {
    const parsed = parseReadPath(path);
    if (parsed.kind !== "tree") return okAsync({ kind: "out_of_scope" });
    const { id } = parsed;
    if (!view.siblings.some((sibling) => sibling.analysisId === id)) return okAsync({ kind: "out_of_scope" });
    const relative = below(parsed.rest);
    if (relative === undefined || relative === "" || isPrivate(relative)) return okAsync({ kind: "out_of_scope" });
    return ResultAsync.fromPromise(resolveWorkspaceRoot(parsed.id), (cause): FsError => ({
        type: "read_failed",
        op: "workspace.resolveWorkspaceRoot",
        path: parsed.id,
        cause,
    })).andThen((root) => openBelow(root, relative, "file", use));
}

/** The host directory of a root that `ReadAccess` decided for the session. It rejects when the root does not resolve. */
export async function hostDirectoryOf(deps: DiskRootsDeps, session: ViewSession, root: ReadRoot): Promise<string> {
    const viewOf = async (ask?: { readonly analysisIds: readonly string[] }): Promise<ProjectView> => {
        const view = await resolveProjectViewOf(deps.resolveProjectView, session, ask, deps.logger ?? createNoopLogger());
        if (view.isErr()) throw new Error("the view of the session could not be resolved", { cause: view.error });
        return view.value;
    };
    switch (root.kind) {
        case "own":
            return resolveSessionRoot(deps, session);
        case "sibling": {
            const { siblings } = await viewOf({ analysisIds: [root.analysisId] });
            if (!siblings.some(({ analysisId }) => analysisId === root.analysisId)) throw new Error(`the view does not hold the analysis ${root.analysisId}`);
            return deps.resolveWorkspaceRoot(root.analysisId);
        }
        case "index_root": {
            const { project } = await viewOf();
            const indexRoot = project.indexRoots.find((entry) => entry.indexRootId === root.indexRootId);
            if (indexRoot === undefined) throw new Error(`the view does not hold the index root ${root.indexRootId}`);
            return indexRootFilesRoot(indexRoot);
        }
        default: {
            const unhandled: never = root;
            throw new Error(`unhandled root: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** `HostFiles` of an embedder that holds each root on a disk. */
export function createWorkspaceDiskFiles(deps: DiskRootsDeps): HostFiles {
    return createDiskFiles({ logger: deps.logger, directoryOf: (session, root) => hostDirectoryOf(deps, session, root) });
}
