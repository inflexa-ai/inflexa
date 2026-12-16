import { lstat } from "node:fs/promises";
import { join } from "node:path";

import PQueue from "p-queue";

import { deleteLegacyInputMove } from "../../db/primary_mutation.ts";
import { listLegacyInputMoves, listLegacyInputMovesOfProject, type LegacyInputMove } from "../../db/primary_query.ts";
import { errnoCode, mkdirResultAsync, renameResultAsync } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { withinDeadline } from "../../lib/timer.ts";
import { defaultOutputSubdir } from "../analysis/output.ts";
import { readMarker } from "../anchor/marker.ts";

// The legacy move (project-view, "The CLI realizes ResolveProjectView from SQLite"): the old `data/inputs` tree of an
// analysis kept dot entries, links, and hardlinks to live files, and a sibling mount of the workspace root would show
// it. Migration 14 marks each analysis, the view leaves out each marked sibling, and this move ends a mark: it moves
// the tree out of the workspace root, or finds none, and then deletes the mark. No route and no host read waits for it.

/** What the move reads beyond SQLite and the disk. Tests replace it. */
export type LegacyMoveOpts = {
    /** How long one attempt holds a slot of the queue. A disk that does not answer keeps only its own attempt. */
    readonly deadlineMs: number;
};

/** The production {@link LegacyMoveOpts}. */
export const DEFAULT_LEGACY_MOVE_OPTS: LegacyMoveOpts = { deadlineMs: 5_000 };

/** What one attempt did: the tree moved, the root had no tree, or the mark stays for a later attempt. */
export type LegacyMoveOutcome = "moved" | "none" | "kept";

/** The marks of one page of the start sweep. */
const SWEEP_PAGE = 100;

// At most 4 attempts at one time, and one attempt in flight for each analysis, also past its deadline.
const queue = new PQueue({ concurrency: 4 });
const inFlight = new Set<string>();

/**
 * Move the tree of each mark of `marks` with no attempt in flight, in the queue of the process. It settles when each
 * attempt of this call settled or passed its deadline. A caller in a route does not wait for it.
 */
export async function moveLegacyInputs(marks: readonly LegacyInputMove[], opts: LegacyMoveOpts = DEFAULT_LEGACY_MOVE_OPTS): Promise<void> {
    const started: Promise<void>[] = [];
    for (const mark of marks) {
        if (inFlight.has(mark.analysisId)) continue;
        inFlight.add(mark.analysisId);
        started.push(
            queue.add(async () => {
                const attempt = moveOne(mark)
                    .catch((cause: unknown): LegacyMoveOutcome => {
                        getLogger("server").warn({ err: cause, analysisId: mark.analysisId }, "the legacy move of an input tree failed");
                        return "kept";
                    })
                    .finally(() => inFlight.delete(mark.analysisId));
                await withinDeadline(attempt, opts.deadlineMs, { unref: true });
            }),
        );
    }
    await Promise.all(started);
}

/** The legacy move of each marked analysis of a project: the chat open of an analysis of the project runs it. */
export function moveLegacySiblings(projectId: string, opts: LegacyMoveOpts = DEFAULT_LEGACY_MOVE_OPTS): Promise<void> {
    return listLegacyInputMovesOfProject(projectId).match(
        (marks) => moveLegacyInputs(marks, opts),
        (e) => {
            getLogger("server").warn({ err: e, projectId }, "could not read the legacy marks of a project");
            return Promise.resolve();
        },
    );
}

/** The legacy move of each mark, one page at a time: the start of the server runs it in the background. */
export async function sweepLegacyInputs(opts: LegacyMoveOpts = DEFAULT_LEGACY_MOVE_OPTS): Promise<void> {
    for (let after = ""; ;) {
        const page = listLegacyInputMoves(after, SWEEP_PAGE);
        if (page.isErr()) {
            getLogger("server").warn({ err: page.error }, "could not read the legacy marks");
            return;
        }
        const last = page.value.at(-1);
        if (last === undefined) return;
        await moveLegacyInputs(page.value, opts);
        after = last.analysisId;
    }
}

/**
 * One attempt: the marker at the folder must name the anchor of the analysis, the identity rule of the sibling mount,
 * thus another folder at an old path never clears a mark. Then the tree moves to `.inflexa/legacy-inputs/<slug>`
 * (`<slug>-2` and on when that name exists) of the same folder, with one rename on one file system, and the mark goes.
 */
async function moveOne(mark: LegacyInputMove): Promise<LegacyMoveOutcome> {
    const marker = await readMarker(mark.anchorPath).unwrapOr(null);
    if (marker?.anchorId !== mark.anchorId) return "kept";
    const tree = join(mark.anchorPath, defaultOutputSubdir(mark.slug), "data", "inputs");
    const present = await presence(tree);
    if (present === null) return kept(mark, "could not read the old input tree");
    if (present) {
        const legacy = join(mark.anchorPath, ".inflexa", "legacy-inputs");
        const target = await freeName(legacy, mark.slug);
        if (target === null) return kept(mark, "could not read the legacy folder");
        const moved = await mkdirResultAsync(legacy, "legacy move: make the folder").andThen(() => renameResultAsync(tree, target, "legacy move: rename"));
        if (moved.isErr()) return kept(mark, "could not move the old input tree", moved.error.cause);
    }
    deleteLegacyInputMove(mark.analysisId).match(
        () => undefined,
        (e) => getLogger("server").warn({ err: e, analysisId: mark.analysisId }, "could not delete a legacy mark"),
    );
    return present ? "moved" : "none";
}

function kept(mark: LegacyInputMove, message: string, cause?: unknown): LegacyMoveOutcome {
    getLogger("server").warn({ err: cause, analysisId: mark.analysisId, anchorPath: mark.anchorPath }, message);
    return "kept";
}

/** `true` when `path` exists, `false` on `ENOENT`, and `null` when the `lstat` failed otherwise. */
function presence(path: string): Promise<boolean | null> {
    return lstat(path).then(
        () => true,
        (cause: unknown) => (errnoCode(cause) === "ENOENT" ? false : null),
    );
}

/** `<folder>/<slug>`, or `<folder>/<slug>-2`, `-3`, and on: the first name that does not exist, or `null` when a read failed. */
async function freeName(folder: string, slug: string): Promise<string | null> {
    for (let n = 1; ; n++) {
        const candidate = join(folder, n === 1 ? slug : `${slug}-${n}`);
        const taken = await presence(candidate);
        if (taken !== true) return taken === false ? candidate : null;
    }
}
