import { lstat } from "node:fs/promises";
import { join } from "node:path";

import type { ResolveWorkspaceRoot } from "@inflexa-ai/harness";
import PQueue from "p-queue";

import { deleteLegacyInputMove } from "../../db/primary_mutation.ts";
import { getAnalysisPlace, listLegacyInputMoves, listLegacyInputMovesOfProject, type AnalysisPlace, type LegacyInputMove } from "../../db/primary_query.ts";
import { errnoCode, mkdirResultAsync, renameResultAsync } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { withinDeadline, type DeadlineResult } from "../../lib/timer.ts";
import { defaultOutputSubdir, workspaceRootForAnalysisId } from "../analysis/output.ts";
import { readMarker } from "../anchor/marker.ts";

// The legacy move (project-view, "The CLI realizes ResolveProjectView from SQLite"): the old `data/inputs` tree of an
// analysis kept dot entries, links, and hardlinks to live files, and a sibling mount of the workspace root would show
// it. Migration 14 marks each analysis, the view leaves out each marked sibling, and this move ends a mark: it moves
// the tree out of the workspace root, or finds none, and then deletes the mark. No route waits for it. The harness gets the
// root of an analysis only after its own tree moved, because an agent would read the files of the old links there.

/** What the move reads beyond SQLite and the disk. Tests replace it. */
export type LegacyMoveOpts = {
    /** How long one attempt holds a slot of the queue. A disk that does not answer keeps only its own attempt. */
    readonly deadlineMs: number;
};

/** The production {@link LegacyMoveOpts}. */
export const DEFAULT_LEGACY_MOVE_OPTS: LegacyMoveOpts = { deadlineMs: 5_000 };

/**
 * What one attempt did: the tree moved, the root had no tree, or the mark stays for a later attempt. `elsewhere`: no folder of
 * the analysis is at the path of SQLite, thus a file there can belong to something else.
 */
export type LegacyMoveOutcome = "moved" | "none" | "kept" | "elsewhere";

/** The marks of one page of the start sweep. */
const SWEEP_PAGE = 100;

// The sweeps and the opens of a chat run at most 4 attempts at one time.
const queue = new PQueue({ concurrency: 4 });

type Attempt = {
    /** Starts the attempt at its first call, and gives the same attempt at each later one. */
    readonly run: () => Promise<LegacyMoveOutcome>;
    /** The one place of the attempt in the queue. It ends at the deadline, also when the attempt still waits on its disk. */
    place?: Promise<unknown>;
    /** The one wait of the reads of the workspace root, thus a read after its deadline gets the refusal at once. */
    wait?: Promise<DeadlineResult<LegacyMoveOutcome>>;
};

const attempts = new Map<string, Attempt>();

/** The one attempt of an analysis, waiting or in flight, also past a deadline of a caller. */
function attemptOf(analysisId: string): Attempt {
    const known = attempts.get(analysisId);
    if (known !== undefined) return known;
    let started: Promise<LegacyMoveOutcome> | undefined;
    const attempt: Attempt = {
        run: () =>
            (started ??= moveOne(analysisId)
                .catch((cause: unknown): LegacyMoveOutcome => {
                    getLogger("server").warn({ err: cause, analysisId }, "the legacy move of an input tree failed");
                    return "kept";
                })
                .finally(() => attempts.delete(analysisId))),
    };
    attempts.set(analysisId, attempt);
    return attempt;
}

/**
 * Move the tree of each mark of `marks` in the queue of the process. It settles when each attempt settled or passed its
 * deadline. A mark whose attempt has a place in the queue gets no second one. A caller in a route does not wait for it.
 */
export async function moveLegacyInputs(marks: readonly LegacyInputMove[], opts: LegacyMoveOpts = DEFAULT_LEGACY_MOVE_OPTS): Promise<void> {
    await Promise.all(
        marks.map((mark) => {
            const attempt = attemptOf(mark.analysisId);
            return (attempt.place ??= queue.add(() => withinDeadline(attempt.run(), opts.deadlineMs, { unref: true })));
        }),
    );
}

/** The place of the analysis in SQLite now. It rejects on a failed read, as the port below. */
function currentPlace(analysisId: string): AnalysisPlace | null {
    return getAnalysisPlace(analysisId).match(
        (place) => place,
        (e) => {
            throw new Error(`the mark of the old input files of ${analysisId}: ${e.type}`);
        },
    );
}

function workspaceOf(place: LegacyInputMove): string {
    return join(place.anchorPath, defaultOutputSubdir(place.slug));
}

/**
 * End the legacy move of the own analysis. It rejects while the tree cannot move, also when no tree is there: a later move
 * would take a `data/inputs` folder that the agent makes in the meantime. Only a folder that the marker proved gets the advice
 * to delete.
 */
async function settleOwnMove(analysisId: string): Promise<void> {
    const attempt = attemptOf(analysisId);
    // Not in the queue: attempts for other analyses can wait there on a disk that does not answer.
    const ended = await (attempt.wait ??= withinDeadline(attempt.run(), DEFAULT_LEGACY_MOVE_OPTS.deadlineMs, { unref: true }));
    if (ended.kind === "timeout") {
        throw new Error(
            `The move of the input files of an earlier version of Inflexa waits for the folder ${folderNow(analysisId)}, which does not answer. Try again later.`,
        );
    }
    if (ended.value !== "kept") return;
    throw new Error(
        `The input files of an earlier version of Inflexa could not be moved out of the analysis. Move or delete the folder ${join(folderNow(analysisId), "data", "inputs")} if it is there, then try again.`,
    );
}

/** The workspace that SQLite names now, for a message. */
function folderNow(analysisId: string): string {
    const place = currentPlace(analysisId);
    return place === null ? "of the analysis" : workspaceOf(place);
}

/**
 * The workspace-root port of the harness (workspace-root-resolution spec): analysis id →
 * `<anchorPath>/.inflexa/analyses/<slug>`, derived from the database on each call, thus a workflow that DBOS
 * recovers in a new process, or after an anchor move, resolves the current location. Injective through
 * `UNIQUE (anchor_id, slug)`. It REJECTS on a failure: the port contract makes a failure cross a DBOS step boundary
 * as a rejection, because a resolved err would be cached as a step success. This is a sanctioned boundary throw,
 * the same bridge role as `unwrapOrThrow` of the harness.
 *
 * The legacy move of the analysis ends before the first read of its folder, thus a disk that does not answer costs one wait
 * for all reads. The first read can find a moved folder by its marker, and the second one then moves the tree there.
 */
export const resolveWorkspaceRootPort: ResolveWorkspaceRoot = async (analysisId) => {
    for (let read = 1; read <= 2; read++) {
        if (currentPlace(analysisId)?.isMarked === true) await settleOwnMove(analysisId);
        const root = await workspaceRootForAnalysisId(analysisId).match(
            (value) => value,
            (e) => {
                throw new Error(e.type === "workspace_unavailable" ? e.message : `workspace root for ${analysisId}: ${e.type}`);
            },
        );
        const place = currentPlace(analysisId);
        if (place !== null && !place.isMarked && workspaceOf(place) === root) return root;
    }
    throw new Error(`The folder of the analysis changed during the read of its workspace. It is now ${folderNow(analysisId)}. Try again.`);
};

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
async function moveOne(analysisId: string): Promise<LegacyMoveOutcome> {
    const mark = currentPlace(analysisId);
    if (mark === null) return "elsewhere";
    if (!mark.isMarked) return "none";
    const marker = await readMarker(mark.anchorPath).unwrapOr(null);
    if (marker?.anchorId !== mark.anchorId) return "elsewhere";
    const tree = join(workspaceOf(mark), "data", "inputs");
    const present = await presence(tree);
    if (present === null) return kept(mark, "could not read the old input tree");
    if (present) {
        const legacy = join(mark.anchorPath, ".inflexa", "legacy-inputs");
        const target = await freeName(legacy, mark.slug);
        if (target === null) return kept(mark, "could not read the legacy folder");
        const made = await mkdirResultAsync(legacy, "legacy move: make the folder");
        if (made.isErr()) return kept(mark, "could not make the legacy folder", made.error.cause);
        // A link here can lead into the workspace of an analysis, where its agent would read the tree again.
        if (!(await isFolder(legacy))) return kept(mark, "the legacy folder is a link");
        const moved = await renameResultAsync(tree, target, "legacy move: rename");
        if (moved.isErr()) return kept(mark, "could not move the old input tree", moved.error.cause);
    }
    return deleteLegacyInputMove(mark).match(
        (deleted) => {
            if (deleted === 0) return "elsewhere";
            return present ? "moved" : "none";
        },
        (e) => kept(mark, "could not delete a legacy mark", e),
    );
}

function kept(mark: LegacyInputMove, message: string, cause?: unknown): LegacyMoveOutcome {
    getLogger("server").warn({ err: cause, analysisId: mark.analysisId, anchorPath: mark.anchorPath }, message);
    return "kept";
}

/** Whether `path` itself is a folder, and not a link to one. */
function isFolder(path: string): Promise<boolean> {
    return lstat(path).then(
        (facts) => facts.isDirectory(),
        () => false,
    );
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
