/**
 * The trees that one machine of a lease mounts: the own tree, each staged source of the view of its session, and each
 * listed other analysis. The module decides them at the creation of each machine, thus a source that the project
 * attaches during a step reaches the next machine.
 */

import { ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { openBelow } from "../workspace/confined-open.js";
import { HARNESS_PRIVATE_DIR, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import { resolveProjectViewOf, type ProjectSource, type ProjectViewFailure, type ResolveProjectView } from "../workspace/project-view.js";
import { SOURCE_FILES_DIR, sourceFilesRoot } from "../workspace/read-access.js";
import { MAX_MOUNTED_SOURCES } from "./mount-plan.js";
import type { SandboxReadMounts } from "./types.js";

export type ReadMountsDeps = {
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    readonly resolveProjectView: ResolveProjectView;
    readonly logger?: Logger;
};

/** The width of the queue of the checks of the source directories. */
const SOURCE_CHECK_WIDTH = 16;

/** Whether the staged files of a source are a directory below its root, by the confinement rule of the reads. */
async function isStaged(source: ProjectSource): Promise<boolean> {
    const opened = await openBelow(source.root.hostPath, SOURCE_FILES_DIR, "directory", () => Promise.resolve());
    return opened.isOk() && opened.value.kind === "ok";
}

/** The first {@link MAX_MOUNTED_SOURCES} sources whose directory exists, in the order of the view. */
async function stagedSourcesOf(sources: readonly ProjectSource[]): Promise<SandboxReadMounts["sources"]> {
    const staged: { sourceId: string; hostPath: string }[] = [];
    for (let start = 0; start < sources.length && staged.length < MAX_MOUNTED_SOURCES; start += SOURCE_CHECK_WIDTH) {
        const batch = sources.slice(start, start + SOURCE_CHECK_WIDTH);
        const found = await Promise.all(batch.map(isStaged));
        for (const [index, source] of batch.entries()) {
            if (found[index] === true) staged.push({ sourceId: source.sourceId, hostPath: sourceFilesRoot(source) });
        }
    }
    return staged.slice(0, MAX_MOUNTED_SOURCES);
}

/**
 * The mount of a listed sibling, or `undefined` when its tree is absent (Docker would make an absent bind source) or
 * when its `.sandbox` is a symlink, which a mount over it would follow inside the container.
 */
async function siblingMountOf(deps: ReadMountsDeps, analysisId: string, logger: Logger): Promise<SandboxReadMounts["siblings"][number] | undefined> {
    const hostPath = await deps.resolveWorkspaceRoot(analysisId);
    const tree = await openBelow(hostPath, "", "directory", () => Promise.resolve());
    if (tree.isErr()) {
        logger.warn("a sibling is not mounted: its tree could not be read", { siblingId: analysisId, type: tree.error.type, op: tree.error.op });
        return undefined;
    }
    if (tree.value.kind !== "ok") return undefined;
    const privateDir = await openBelow(hostPath, HARNESS_PRIVATE_DIR, "directory", () => Promise.resolve());
    if (privateDir.isErr() || privateDir.value.kind === "out_of_scope") {
        logger.warn("a sibling is not mounted: its .sandbox cannot be hidden", { siblingId: analysisId });
        return undefined;
    }
    return { analysisId, hostPath, hasPrivateDir: privateDir.value.kind === "ok" };
}

/** The read mounts of a machine whose own tree is at `ownRoot`, from the view of its session now. */
export function readMountsOf(deps: ReadMountsDeps, session: AgentSession, ownRoot: string): ResultAsync<SandboxReadMounts, ProjectViewFailure> {
    const logger = (deps.logger ?? createNoopLogger()).named("read-mounts");
    return resolveProjectViewOf(deps.resolveProjectView, session, undefined, logger).andThen((view) =>
        ResultAsync.fromPromise(
            (async (): Promise<SandboxReadMounts> => ({
                ownRoot,
                sources: await stagedSourcesOf(view.project?.sources ?? []),
                siblings: (await Promise.all(view.siblings.map((sibling) => siblingMountOf(deps, sibling.analysisId, logger)))).filter(
                    (mount) => mount !== undefined,
                ),
            }))(),
            (cause): ProjectViewFailure => ({ kind: "port_failed", cause }),
        ),
    );
}
