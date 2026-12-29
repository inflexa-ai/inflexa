import { dirname, join } from "node:path";
import { err, errAsync, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import type { Analysis } from "../../types/analysis.ts";
import type { DbError } from "../../db/errors.ts";
import { getAnalysis } from "../../db/primary_query.ts";
import { isDirWritable, lookAtPath, mkdirResultAsync, pathExistsAsync, renameResultAsync, rmResultAsync, type FsError, type PathLook } from "../../lib/fs.ts";
import { withinDeadline } from "../../lib/timer.ts";
import { MARKER_READ_LIMIT_MS, resolveAnchor } from "../anchor/anchor.ts";
import { missingDriveAt } from "../anchor/missing_drive.ts";
import { readMarkerStrict } from "../anchor/marker.ts";

/**
 * Why an analysis's workspace cannot be used. `workspace_unavailable` is the
 * actionable, user-facing case (unresolvable anchor / non-writable folder) —
 * deliberately NOT a `DbError`: it is a property of the user's filesystem, not
 * a storage failure, and there is no fallback location to hide it behind. The
 * `message` names the folder and the remedy so every surface can print it as-is.
 */
export type WorkspaceError = DbError | { type: "workspace_unavailable"; message: string; cause?: unknown };

/**
 * An analysis's workspace sub-path under its anchor: `.inflexa/analyses/<slug>`. The single
 * source of this layout — shared by {@link resolveOutputDir} and provenance source-analysis
 * detection (which matches a stored input ref against it without resolving the anchor).
 */
export function defaultOutputSubdir(slug: string): string {
    return join(".inflexa", "analyses", slug);
}

/**
 * Where a deleted analysis's workspace is retired to: `.inflexa/analyses_archived/<slug>`.
 * A sibling of the live tree, not a child of it, so a freed slug can never resolve onto the
 * previous occupant's artifacts — and so `inflexa open` on a recreated analysis reveals an
 * empty folder rather than a stranger's runs.
 */
export function archivedOutputSubdir(slug: string): string {
    return join(".inflexa", "analyses_archived", slug);
}

/**
 * Resolve an analysis's workspace root — the ONE place everything the analysis
 * touches lives: staged inputs (`data/`), run artifacts (`runs/`), reports,
 * previews, and provenance exports (see the path-resolution and write-boundary
 * specs). Exactly one rule: `join(anchorPath, ".inflexa", "analyses", slug)`,
 * derived live on every call — never persisted, so it follows anchor moves.
 * An unresolvable or non-writable anchor is an actionable error; there is no
 * fallback and no override. Does not create the directory.
 */
/**
 * Locate an analysis's home anchor folder, or the shared actionable "cannot be
 * located" error. Split out so the write path ({@link resolveOutputDir}) and the
 * read-only reveal path ({@link locateExistingOutputDir}) report the same message
 * for a lost folder and differ only on the writability requirement.
 */
function locateAnchorPath(analysis: Analysis): ResultAsync<string, WorkspaceError> {
    // `touch: false` — resolving a workspace root is not a folder sighting. This runs on the
    // harness's per-read path, where a heartbeat write would be both meaningless and hot.
    return resolveAnchor(analysis.anchorId, { touch: false }).andThen((resolved) => {
        const path = resolved?.path ?? null;
        if (path === null && resolved?.unreachable) {
            return errAsync<string, WorkspaceError>({
                type: "workspace_unavailable",
                message:
                    `analysis "${analysis.slug}": its home folder ${resolved.anchor.cachedPath} cannot be reached now. ` +
                    `Connect its drive, or make the folder and its .inflexa/id marker readable, then try again.`,
            });
        }
        if (path === null) {
            return errAsync<string, WorkspaceError>({
                type: "workspace_unavailable",
                message:
                    `analysis "${analysis.slug}": its home folder cannot be located (the folder was deleted, its drive is not connected, or its .inflexa/id marker is gone). ` +
                    `Restore the folder or create the analysis again in a reachable location.`,
            });
        }
        return okAsync<string, WorkspaceError>(path);
    });
}

/**
 * The folder an analysis lives in — its anchor — from a bare id, or `null` when it cannot be located.
 *
 * `null` covers every reason the folder is not reachable: the analysis row is gone, its anchor row is
 * gone, or the marker's directory was deleted. All of them are routine desync between the database and
 * the user's filesystem rather than faults (see the no-hard-fail rule), and the sole caller — choosing
 * a working directory for a spawned child — has a sound fallback in every case, so a storage error
 * collapses into the same `null` instead of failing a command that would otherwise have run.
 */
export function anchorPathForAnalysisId(analysisId: string): Promise<string | null> {
    return getAnalysis(analysisId)
        .asyncAndThen((analysis) => {
            if (analysis === null) return okAsync<string | null, DbError>(null);
            // `touch: false` — picking a working directory is not a folder sighting.
            return resolveAnchor(analysis.anchorId, { touch: false }).map((resolved) => resolved?.path ?? null);
        })
        .match(
            (path) => path,
            () => null,
        );
}

export function resolveOutputDir(analysis: Analysis): ResultAsync<string, WorkspaceError> {
    return locateAnchorPath(analysis).andThen((path) => new ResultAsync(writableOutputDir(analysis, path)));
}

async function writableOutputDir(analysis: Analysis, path: string): Promise<Result<string, WorkspaceError>> {
    if (!(await isDirWritable(path))) {
        return err({
            type: "workspace_unavailable",
            message:
                `analysis "${analysis.slug}": its folder ${path} is not writable, so the workspace at ` +
                `${join(path, defaultOutputSubdir(analysis.slug))} cannot be written. ` +
                `Make the folder writable, or create the analysis in a writable folder (inputs can be referenced from anywhere).`,
        });
    }
    return ok(join(path, defaultOutputSubdir(analysis.slug)));
}

/**
 * Locate an analysis's workspace root for a READ-ONLY reveal (`inflexa open`),
 * returning the directory only when it already exists on disk. Unlike
 * {@link resolveOutputDir} this does NOT require the home folder to be writable:
 * a tree that was already materialized stays revealable even if its folder later
 * went read-only (a mounted volume, a `chmod`). `ok(null)` means the folder is
 * reachable but nothing was ever written there — the caller decides whether to
 * create it. `workspace_unavailable` is reserved for a folder that cannot be found.
 */
export function locateExistingOutputDir(analysis: Analysis): ResultAsync<string | null, WorkspaceError> {
    return locateOutputDir(analysis).map(async (dir) => ((await pathExistsAsync(dir)) ? dir : null));
}

/**
 * The output folder for an open: an existing folder as it is, else the folder made. An existing folder is given
 * even when its home folder went read-only, because results that the person already has must stay reachable.
 * Only an absent folder is made, which needs a writable home folder.
 */
export function locateOrEnsureOutputDir(analysis: Analysis): ResultAsync<string, WorkspaceError> {
    return locateExistingOutputDir(analysis).andThen((existing) => (existing !== null ? okAsync(existing) : ensureOutputDir(analysis)));
}

/**
 * The workspace root of an analysis for a READ, whether or not the tree exists yet. Unlike {@link resolveOutputDir}
 * it does not require a writable home folder, thus a tree whose folder went read-only stays readable.
 */
function locateOutputDir(analysis: Analysis): ResultAsync<string, WorkspaceError> {
    return locateAnchorPath(analysis).map((path) => join(path, defaultOutputSubdir(analysis.slug)));
}

/**
 * {@link locateOutputDir} from a bare analysis id. It writes nothing, because a read of a file
 * must not require a write permission. A deleted row is a `workspace_unavailable`, as in {@link workspaceRootForAnalysisId}.
 */
export function readableWorkspaceRootForAnalysisId(analysisId: string): ResultAsync<string, WorkspaceError> {
    return getAnalysis(analysisId).asyncAndThen((analysis) => {
        if (analysis === null) {
            return errAsync<string, WorkspaceError>({ type: "workspace_unavailable", message: `analysis ${analysisId} no longer exists` });
        }
        return locateOutputDir(analysis);
    });
}

/**
 * The `data/` root of an analysis's workspace — the `targetDir` contract of
 * `stageInputs`, which writes `inputs/local/{key}` beneath it. Passing anything
 * deeper (e.g. an `…/inputs` path) doubles the segment.
 */
export function workspaceDataDir(analysis: Analysis): ResultAsync<string, WorkspaceError> {
    return resolveOutputDir(analysis).map((root) => join(root, "data"));
}

/**
 * {@link resolveOutputDir} from a bare analysis id — the lookup the harness's
 * `resolveWorkspaceRoot` realization and the TUI's card resolver need,
 * where only the id is in hand. A deleted row is a `workspace_unavailable`
 * (the workspace cannot exist for an analysis that doesn't), not a `DbError`.
 *
 * It keeps no root between two calls: a remembered root would open the earlier folder after the folder of the
 * analysis changed.
 */
export function workspaceRootForAnalysisId(analysisId: string): ResultAsync<string, WorkspaceError> {
    return getAnalysis(analysisId).asyncAndThen((analysis) => {
        if (analysis === null) {
            return errAsync<string, WorkspaceError>({ type: "workspace_unavailable", message: `analysis ${analysisId} no longer exists` });
        }
        return resolveOutputDir(analysis);
    });
}

/** The workspace folder `root` of an analysis on disk, in its home folder `home`. */
export type WorkspaceFolder = { readonly home: string; readonly root: string };

/** How long the search for the folder of a delete can take. The delete holds the lock of its project, thus a disk that hangs must end it. */
const RETIRE_SEARCH_LIMIT_MS = 10_000;

/**
 * The workspace folder that a delete of the analysis retires, with its home folder. `null` only when the disk says that it
 * is not there. A folder that gives no answer or an error, and a folder on a drive that is not connected, is an err: the
 * delete ends with the row, which holds the only copy of the signed history, and it must not end so while the folder can
 * still be there.
 */
export function workspaceToRetire(analysis: Analysis): ResultAsync<WorkspaceFolder | null, WorkspaceError> {
    const search = async (): Promise<Result<WorkspaceFolder | null, WorkspaceError>> => {
        const answer = await withinDeadline(findWorkspaceToRetire(analysis), RETIRE_SEARCH_LIMIT_MS, { unref: true });
        return answer.kind === "timeout" ? unreachableForDelete() : answer.value;
    };
    return new ResultAsync(search());
}

function unreachableForDelete(): Result<never, WorkspaceError> {
    return err({ type: "workspace_unavailable", message: "The folder of this analysis cannot be reached now. Connect the drive, then delete it again." });
}

async function findWorkspaceToRetire(analysis: Analysis): Promise<Result<WorkspaceFolder | null, WorkspaceError>> {
    const lookAt = async (path: string): Promise<PathLook> => {
        const look = await withinDeadline(lookAtPath(path), MARKER_READ_LIMIT_MS, { unref: true });
        return look.kind === "timeout" ? "unreadable" : look.value;
    };

    const search = await resolveAnchor(analysis.anchorId, { touch: false });
    if (search.isErr()) return err(search.error);
    const resolved = search.value;
    if (resolved === null) return ok(null);
    if (resolved.unreachable) return unreachableForDelete();

    const home = resolved.path ?? resolved.anchor.cachedPath;
    const root = join(home, defaultOutputSubdir(analysis.slug));
    const look = await lookAt(root);
    if (look === "unreadable") return unreachableForDelete();
    if (look === "gone") {
        const drive = await missingDriveAt(root, lookAt);
        // The drive can connect during the walk, and then the walk ends at a folder that is there.
        if ((await lookAt(root)) !== "gone") return unreachableForDelete();
        // An empty folder above does not refuse: a person who deletes their only project leaves one.
        return drive === null || drive.reason === "empty_folder" ? ok(null) : unreachableForDelete();
    }
    if (resolved.path !== null) return ok({ home, root });
    // The workspace is at the recorded folder, and the resolve found no marker of the analysis there. With the marker of another
    // anchor, the workspace belongs to another analysis.
    const marker = await readMarkerStrict(home);
    if (marker.isErr()) return unreachableForDelete();
    if (marker.value === null) {
        return err({
            type: "workspace_unavailable",
            message: `The folder ${home} has no .inflexa/id marker now. Restore the marker, then delete the analysis again.`,
        });
    }
    return ok(marker.value.anchorId === analysis.anchorId ? { home, root } : null);
}

/** What happened to an analysis's on-disk workspace when the analysis was deleted. */
export type WorkspaceDisposal =
    | { kind: "archived"; path: string }
    | { kind: "deleted"; path: string }
    /** There was no tree to dispose of — never created, already removed, or the disk says that its folder is gone. */
    | { kind: "absent" };

/** First unused `.inflexa/analyses_archived/<slug>` name, so archiving the same slug twice never clobbers. */
async function freeArchivePath(anchorPath: string, slug: string): Promise<string> {
    const base = join(anchorPath, archivedOutputSubdir(slug));
    if (!(await pathExistsAsync(base))) return base;
    for (let i = 2; ; i++) {
        const candidate = `${base}-${i}`;
        if (!(await pathExistsAsync(candidate))) return candidate;
    }
}

/**
 * Retire a deleted analysis's workspace tree.
 *
 * Deleting the row alone is not enough: the slug keys the directory, and `uniqueSlugForAnchor`
 * hands a freed slug straight to the next analysis of the same name — which would then resolve
 * onto its predecessor's `runs/`, `previews/`, and provenance exports. The tree must leave
 * `analyses/` either way; `archive` keeps the bytes (the default — a run's artifacts are the
 * user's, not ours to destroy), `delete` does not.
 *
 * `found` is the answer of {@link workspaceToRetire}, which the caller read before its export. The disposal looks for no folder
 * itself: a drive that connects or goes away in between would give it another answer than the export had. A `found` folder
 * that went away fails the disposal.
 */
export function disposeWorkspace(
    analysis: Analysis,
    found: WorkspaceFolder | null,
    mode: "archive" | "delete",
    removeTree: (path: string) => ResultAsync<void, FsError> = (path) => rmResultAsync(path, "disposeWorkspace:delete"),
): ResultAsync<WorkspaceDisposal, DbError> {
    if (found === null) return okAsync({ kind: "absent" });
    const { home, root } = found;
    const failed = (e: FsError): DbError => ({ type: "mutation_failed", op: "disposeWorkspace", cause: e.cause });

    if (mode === "delete")
        return removeTree(root)
            .map((): WorkspaceDisposal => ({ kind: "deleted", path: root }))
            .mapErr(failed);

    return ResultAsync.fromSafePromise(freeArchivePath(home, analysis.slug)).andThen((dest) =>
        mkdirResultAsync(dirname(dest), "disposeWorkspace:mkdir")
            .andThen(() => renameResultAsync(root, dest, "disposeWorkspace:archive"))
            .map((): WorkspaceDisposal => ({ kind: "archived", path: dest }))
            .mapErr(failed),
    );
}

/**
 * `resolveOutputDir` + `mkdir -p` (idempotent). The workspace root is the only writable target
 * (the write boundary); nothing here touches source data. Resolution errors propagate unchanged.
 */
export function ensureOutputDir(analysis: Analysis): ResultAsync<string, WorkspaceError> {
    return resolveOutputDir(analysis).andThen((dir) =>
        mkdirResultAsync(dir, "ensureOutputDir")
            .map(() => dir)
            .mapErr((e): WorkspaceError => ({ type: "mutation_failed", op: "ensureOutputDir", cause: e.cause })),
    );
}
