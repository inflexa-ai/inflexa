/**
 * The trees that one machine of a lease mounts: the own tree, each staged source of the view of its session, and each
 * listed other analysis. The module decides them at the creation of each machine, thus a source that the project
 * attaches during a step reaches the next machine.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { openBelow } from "../workspace/confined-open.js";
import { HARNESS_PRIVATE_DIR, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import { resolveProjectViewOf, type ProjectIndexRoot, type ProjectViewFailure, type ResolveProjectView } from "../workspace/project-view.js";
import { INDEX_ROOT_FILES_DIR, indexRootFilesRoot } from "../workspace/disk-roots.js";
import { MAX_MOUNTED_INDEX_ROOTS } from "./mount-plan.js";
import type { SandboxReadMounts } from "./types.js";

export type ReadMountsDeps = {
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly resolveProjectView: ResolveProjectView;
    readonly logger?: Logger;
};

/** The width of the queue of the checks of the index root directories. */
const INDEX_ROOT_CHECK_WIDTH = 16;

/** Whether the staged files of an index root are a directory below its root, by the confinement rule of the reads. */
async function isStaged(indexRoot: ProjectIndexRoot): Promise<boolean> {
    const opened = await openBelow(indexRoot.root.hostPath, INDEX_ROOT_FILES_DIR, "directory", () => Promise.resolve());
    return opened.isOk() && opened.value.kind === "ok";
}

/** The first {@link MAX_MOUNTED_INDEX_ROOTS} index roots whose directory exists, in the order of the view. */
async function stagedIndexRootsOf(indexRoots: readonly ProjectIndexRoot[]): Promise<SandboxReadMounts["indexRoots"]> {
    const staged: { indexRootId: string; hostPath: string }[] = [];
    for (let start = 0; start < indexRoots.length && staged.length < MAX_MOUNTED_INDEX_ROOTS; start += INDEX_ROOT_CHECK_WIDTH) {
        const batch = indexRoots.slice(start, start + INDEX_ROOT_CHECK_WIDTH);
        const found = await Promise.all(batch.map(isStaged));
        for (const [index, indexRoot] of batch.entries()) {
            if (found[index] === true) staged.push({ indexRootId: indexRoot.indexRootId, hostPath: indexRootFilesRoot(indexRoot) });
        }
    }
    return staged.slice(0, MAX_MOUNTED_INDEX_ROOTS);
}

/**
 * The mount of a listed sibling, or `undefined` when its tree is absent (Docker would make an absent bind source) or
 * when its `.sandbox` is a symlink, which a mount over it would follow inside the container. An absent `.sandbox` is
 * made here: a mount needs a directory to hide, and the sibling can start its first sandbox while this machine runs.
 */
async function siblingMountOf(deps: ReadMountsDeps, analysisId: string, logger: Logger): Promise<SandboxReadMounts["siblings"][number] | undefined> {
    const hostPath = await deps.resolveWorkspaceRoot(analysisId);
    const tree = await openBelow(hostPath, "", "directory", () => Promise.resolve());
    if (tree.isErr()) {
        logger.warn("a sibling is not mounted: its tree could not be read", { siblingId: analysisId, type: tree.error.type, op: tree.error.op });
        return undefined;
    }
    if (tree.value.kind !== "ok") return undefined;
    // A failure shows in the check below: another process made the directory first, or nothing is there to hide it.
    await mkdir(join(hostPath, HARNESS_PRIVATE_DIR)).catch(() => undefined);
    const privateDir = await openBelow(hostPath, HARNESS_PRIVATE_DIR, "directory", () => Promise.resolve());
    if (privateDir.isErr() || privateDir.value.kind !== "ok") {
        logger.warn("a sibling is not mounted: its .sandbox cannot be hidden", { siblingId: analysisId });
        return undefined;
    }
    return { analysisId, hostPath };
}

/** The read mounts of a machine whose own tree is at `ownRoot`, from the view of its session now. */
export function readMountsOf(deps: ReadMountsDeps, session: AgentSession, ownRoot: string): ResultAsync<SandboxReadMounts, ProjectViewFailure> {
    const logger = (deps.logger ?? createNoopLogger()).named("read-mounts");
    return resolveProjectViewOf(deps.resolveProjectView, session, undefined, logger).andThen((view) =>
        ResultAsync.fromPromise(
            (async (): Promise<SandboxReadMounts> => ({
                ownRoot,
                indexRoots: await stagedIndexRootsOf(view.project.indexRoots),
                siblings: (await Promise.all(view.siblings.map((sibling) => siblingMountOf(deps, sibling.analysisId, logger)))).filter(
                    (mount) => mount !== undefined,
                ),
            }))(),
            (cause): ProjectViewFailure => ({ kind: "port_failed", cause }),
        ),
    );
}
