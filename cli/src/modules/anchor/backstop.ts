import { sep } from "node:path";
import { err, ok, Result, ResultAsync } from "neverthrow";
// The harness's Postgres error union, aliased so it never reads as the SQLite `DbError` this file also
// carries — the two are different stores with different recoveries, and a prune abort has to name which.
import type { AnalysisPurgeOutcome, DbError as PgError, ProvLogError } from "@inflexa-ai/harness";
import type { BusyReason } from "../../api/analyses.ts";
import type { KeptAnchorView, PrunedHistoryView, UnclearPlace } from "../../api/anchors.ts";
import type { Anchor } from "../../types/anchor.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { DbError } from "../../db/errors.ts";
import { countItemsUnder, getAnchor, listAnchorHomes, listAnchors, type AnchorHome } from "../../db/primary_query.ts";
import { deletePrunedAnchors, relocateAnchors, relocatePrefixRefusal, type RelocatePrefixRefusal } from "../../db/primary_mutation.ts";
import type { PathLook } from "../../lib/fs.ts";
import { present } from "../../lib/present.ts";
import { canonicalPathAsync } from "../../lib/paths.ts";
import { withinDeadline } from "../../lib/timer.ts";
import { discardHistory, type KeepHistoryError, type KeptHistory } from "../prov/bundle.ts";
import { eraseReason, isNewerThanExport, type AnalysisEraser } from "../prov/log_store.ts";
import { readMarker, type MarkerError } from "./marker.ts";
import { classifyMarkerSighting, forgetSearchMisses, pointAnchorAt, resolveAnchor } from "./anchor.ts";
import { missingDriveAt } from "./missing_drive.ts";

// The explicit move backstop. `resolveAnchor` already self-heals a moved folder
// automatically on the next lookup (cached-path → cwd/ancestor → bounded search); these
// operations are the manual fallback for what reconciliation cannot settle on its own — a
// folder moved while you were elsewhere, an ambiguous multi-match, or a path-only anchor
// whose marker never made the trip. They are addressed by filesystem path, never by an
// analysis: re-pointing a folder's identity is the anchor's job, and an anchor outlives
// any analysis that happens to be homed in it. The local server serves them
// (`/api/v1/anchors/*`), and the `repair`, `relocate`, and `prune` commands are its clients.

/** Why a repair could not run. */
export type RepairError =
    | { type: "marker_unreadable"; dir: string; cause: MarkerError }
    | { type: "no_marker"; dir: string }
    | { type: "no_anchor_row"; anchorId: string }
    | { type: "folder_is_copy"; dir: string; original: string }
    | { type: "original_unverified"; dir: string; original: string }
    | { type: "db_failed"; cause: DbError };

/** What a repair did: the anchor of the marker now points at `after`, which it maybe did before. */
export type RepairOutcome = { outcome: "repaired" | "unchanged"; anchorId: string; before: string; after: string };

/**
 * Sync the anchor whose marker sits at `path` back to that path. The marker travelled with the folder, so
 * its on-disk identity is the truth; the stored `cachedPath` is the stale hint this corrects.
 *
 * A folder whose anchor still has its marker at the cached path is a copy, not a move: a repair there would
 * give the identity of the original to the copy, and the original would then read as the copy. The repair
 * refuses it, and the caller offers the copy a new identity instead. With `dryRun`, it gives the outcome and writes nothing.
 */
export function repairAnchorAt(path: string, opts: { dryRun: boolean }): ResultAsync<RepairOutcome, RepairError> {
    return new ResultAsync(repairAnchor(path, opts));
}

async function repairAnchor(path: string, opts: { dryRun: boolean }): Promise<Result<RepairOutcome, RepairError>> {
    const dir = await canonicalPathAsync(path);
    const marker = await readMarker(dir);
    if (marker.isErr()) return err({ type: "marker_unreadable", dir, cause: marker.error });
    if (marker.value === null) return err({ type: "no_marker", dir });
    const anchorId = marker.value.anchorId;
    const sighting = await classifyMarkerSighting(dir, marker.value);
    if (sighting.isErr()) return err({ type: "db_failed", cause: sighting.error });
    switch (sighting.value.kind) {
        case "copy":
            return err({ type: "folder_is_copy", dir, original: sighting.value.original });
        case "unverified":
            return err({ type: "original_unverified", dir, original: sighting.value.original });
        case "ok":
            return getAnchor(anchorId)
                .mapErr((cause): RepairError => ({ type: "db_failed", cause }))
                .andThen((anchor): Result<RepairOutcome, RepairError> =>
                    anchor === null ? err({ type: "no_anchor_row", anchorId }) : ok({ outcome: "unchanged", anchorId, before: anchor.cachedPath, after: dir }),
                );
        case "move": {
            const before = sighting.value.from;
            const repaired = ok<RepairOutcome, RepairError>({ outcome: "repaired", anchorId, before, after: dir });
            if (opts.dryRun) return repaired;
            const pointed = pointAnchorAt(anchorId, before, dir);
            if (pointed.isErr()) return err({ type: "db_failed", cause: pointed.error });
            if (pointed.value?.cachedPath === dir) return repaired;
            return err({ type: "original_unverified", dir, original: pointed.value?.cachedPath ?? before });
        }
        default: {
            const exhaustive: never = sighting.value;
            throw new Error(`unhandled marker sighting: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** One anchor that a relocation points at a new path. */
export type Relocation = { anchorId: string; before: string; after: string };

/** What a relocation did, or would do with `dryRun`. */
export type RelocateOutcome = {
    relocated: Relocation[];
    /** The items at or under the old path that the relocation moved, or would move. An item that lands on the path of an item of its source merges into it. */
    items: number;
    /** One folder only: the anchor wrote a marker, but the target holds no marker of it. */
    markerMissing: boolean;
};

/** The refusal of a relocation that names the root folder (move-backstop). */
export const ROOT_PREFIX_MESSAGE = 'relocate cannot move "/" or move a folder to "/"; name the folder that moved';

/** Why a relocation could not run. A refusal of the prefixes comes before the dry run and before any write. */
export type RelocateError = { type: "not_tracked"; path: string } | RelocatePrefixRefusal | { type: "db_failed"; cause: DbError };

/**
 * Re-point the single anchor tracked at `fromPath` to `toPath`, and the path of each source at or under
 * `fromPath`. Unlike a repair, this forces the new path even when no marker followed the folder — the case a
 * repair cannot cover. `markerMissing` tells the caller to confirm first, so a mistyped path cannot silently
 * strand the identity.
 */
export function relocateAnchor(fromPath: string, toPath: string, opts: { dryRun: boolean }): ResultAsync<RelocateOutcome, RelocateError> {
    return new ResultAsync(relocate(fromPath, toPath, opts));
}

async function relocate(fromPath: string, toPath: string, opts: { dryRun: boolean }): Promise<Result<RelocateOutcome, RelocateError>> {
    const [from, to] = await Promise.all([canonicalPathAsync(fromPath), canonicalPathAsync(toPath)]);
    const refusal = relocatePrefixRefusal(from, to);
    if (refusal !== null) return err(refusal);
    const anchors = listAnchors();
    if (anchors.isErr()) return err({ type: "db_failed", cause: anchors.error });
    const anchor = anchors.value.find((a) => a.cachedPath === from);
    if (!anchor) return err({ type: "not_tracked", path: from });
    const targetMarker = await readMarker(to).unwrapOr(null);
    const relocated = [{ anchorId: anchor.id, before: from, after: to }];
    const markerMissing = anchor.markerWritten && targetMarker?.anchorId !== anchor.id;
    return applyRelocation(relocated, from, to, opts).map((items): RelocateOutcome => ({ relocated, items, markerMissing }));
}

/**
 * Rewrite the path prefix of each anchor under a moved tree, and of each source under it, also when no anchor is
 * under it: a passive heal can move the anchor first, and a source can have no anchor above it. Both prefixes are
 * absolute, and they match textually: a moved source no longer exists to canonicalize, and the stored paths are
 * already canonical.
 */
export function relocateAnchorPrefix(fromPrefix: string, toPrefix: string, opts: { dryRun: boolean }): Result<RelocateOutcome, RelocateError> {
    const refusal = relocatePrefixRefusal(fromPrefix, toPrefix);
    if (refusal !== null) return err(refusal);
    return listAnchors()
        .mapErr((cause): RelocateError => ({ type: "db_failed", cause }))
        .andThen((anchors) => {
            const affected = anchors.filter((a) => a.cachedPath === fromPrefix || a.cachedPath.startsWith(fromPrefix + sep));
            const relocated = affected.map((a): Relocation => ({
                anchorId: a.id,
                before: a.cachedPath,
                after: toPrefix + a.cachedPath.slice(fromPrefix.length),
            }));
            return applyRelocation(relocated, fromPrefix, toPrefix, opts).map((items): RelocateOutcome => ({ relocated, items, markerMissing: false }));
        });
}

/** The write of a relocation in one transaction, or with `dryRun` the count of the items that it would move. Gives the count of the items. */
function applyRelocation(relocated: readonly Relocation[], fromPrefix: string, toPrefix: string, opts: { dryRun: boolean }): Result<number, RelocateError> {
    if (opts.dryRun) return countItemsUnder(fromPrefix).mapErr((cause): RelocateError => ({ type: "db_failed", cause }));
    return relocateAnchors(
        relocated.map((r) => ({ id: r.anchorId, path: r.after })),
        fromPrefix,
        toPrefix,
    )
        .mapErr((cause): RelocateError => ({ type: "db_failed", cause }))
        .andThen((outcome): Result<number, RelocateError> => (outcome.type === "relocated" ? ok(outcome.items + outcome.merged.length) : err(outcome)));
}

/** How long the look at the folder of one dead anchor, or at all of them again, can take. */
const GONE_LIMIT_MS = 2_000;

/** An anchor whose folder is gone, and the places where the folder can still be. */
export type DeadAnchor = { readonly anchor: Anchor; readonly warnings: readonly UnclearPlace[] };

/** What a prune found: the dead anchors, and the anchors that stay because their recorded folder gave no clear answer. */
export type DeadAnchors = { readonly dead: DeadAnchor[]; readonly kept: KeptAnchorView[] };

/**
 * The anchors whose folders are gone: the anchor had an on-disk marker, the system says that nothing is at its recorded
 * folder, and the search finds the marker at no place. A place of the search with no clear answer is a warning of the
 * anchor, and the person decides. `searchRoots` are the folders that the search starts from, as in {@link resolveAnchor}.
 * `isWanted` selects the anchors that it looks at.
 */
export function findDeadAnchors(
    searchRoots: string[] | undefined,
    isWanted: (anchorId: string) => boolean,
    lookAt: (path: string) => Promise<PathLook>,
): ResultAsync<DeadAnchors, DbError> {
    return listAnchors().asyncAndThen((anchors) =>
        ResultAsync.fromSafePromise(
            (async () => {
                // One anchor at a time, as `recoverAnchors` does: each reconciliation can run its own bounded search.
                const found: DeadAnchors = { dead: [], kept: [] };
                for (const a of anchors) {
                    if (!a.markerWritten || !isWanted(a.id)) continue;
                    const look = await withinDeadline(lookAt(a.cachedPath), GONE_LIMIT_MS, { unref: true });
                    const unclear = unclearPlace(a.cachedPath, look.kind === "timeout" ? undefined : look.value);
                    if (unclear !== null) found.kept.push({ anchorId: a.id, path: a.cachedPath, places: [unclear] });
                    if (look.kind === "timeout" || look.value !== "gone") continue;
                    const notFound = await resolveAnchor(a.id, { searchRoots, fresh: true }).match(
                        (r) => r?.notFound,
                        () => undefined,
                    );
                    if (notFound === undefined) continue;
                    const missing = await missingDriveAt(a.cachedPath, lookAt);
                    const drive: UnclearPlace | null = missing?.reason === "empty_folder" ? { path: missing.path, reason: "drive" } : missing;
                    const { unclear: places } = notFound;
                    // The search can read the same folder, for example the one of another anchor.
                    const known = drive === null || places.some((p) => p.path === drive.path && p.reason === drive.reason);
                    found.dead.push({ anchor: a, warnings: known ? places : [drive, ...places] });
                }
                return found;
            })(),
        ),
    );
}

/** The unclear place of a look at `path`, or `null` for a clear answer. An `undefined` look did not answer in time. */
function unclearPlace(path: string, look: PathLook | undefined): UnclearPlace | null {
    if (look === undefined) return { path, reason: "no_answer" };
    return look === "unreadable" ? { path, reason: "unreadable" } : null;
}

/** How many folders {@link stillDeadAnchors} reads at one time. */
const STILL_DEAD_WIDTH = 8;

/** The anchors that are still dead under the locks, and the ones whose folder gives no clear answer now. */
export type StillDeadAnchors = { readonly dead: AnchorHome[]; readonly kept: KeptAnchorView[] };

/**
 * The anchors of `listed` that are still at their recorded folder, and whose folder is still gone, with their analyses of
 * now. This is the look of a caller that holds locks, thus it runs no search and it ends at the deadline. A folder that
 * does not answer by then can be a hung mount, thus its anchor is kept.
 */
export async function stillDeadAnchors(
    listed: readonly AnchorHome[],
    lookAt: (path: string) => Promise<PathLook>,
    limitMs = GONE_LIMIT_MS,
): Promise<Result<StillDeadAnchors, DbError>> {
    const paths = [...new Set(listed.map((a) => a.path))];
    const looks = new Map<string, PathLook>();
    const state = { next: 0, stopped: false };
    const worker = async (): Promise<void> => {
        for (let path = paths[state.next++]; path !== undefined && !state.stopped; path = paths[state.next++]) looks.set(path, await lookAt(path));
    };
    await withinDeadline(Promise.all(Array.from({ length: STILL_DEAD_WIDTH }, worker)), limitMs, { unref: true });
    state.stopped = true;
    // A look that settles after the deadline must not change the answer.
    const answers = new Map(looks);
    const pathById = new Map(listed.map((a) => [a.anchorId, a.path]));
    // The read comes after the looks, because a repair can give an anchor a new folder while they run.
    return listAnchorHomes([...pathById.keys()]).map((homes) => {
        const same = homes.filter((a) => a.path === pathById.get(a.anchorId));
        return {
            dead: same.filter((a) => answers.get(a.path) === "gone"),
            kept: same.flatMap(({ anchorId, path }): KeptAnchorView[] => {
                const place = unclearPlace(path, answers.get(path));
                return place === null ? [] : [{ anchorId, path, places: [place] }];
            }),
        };
    });
}

/**
 * Why a prune stopped. The prune is its own recovery: the folders are still gone, so a new run selects
 * the same anchors, and the purge is idempotent, so a second purge of an analysis costs nothing.
 *
 * `erase_refused` comes before each purge: the provenance log cannot erase the entries of the analysis now. So does
 * `history_refused`: the history of the analysis is not on the disk.
 * `purge_failed` and `busy` come before the SQLite stage, thus each anchor and analysis row is still present.
 * `busy` names an analysis that work entered after the check of the caller, and the next run keeps its anchor.
 * `delete_failed` can leave some of the analyses deleted, because each delete is a transaction of its own. `deleted` is their
 * count. Each anchor stays, and the next run purges and deletes the rest.
 * `sqlite_failed` after the deletes leaves each anchor with no analysis, and the next run deletes it.
 * `histories` names the history of each deleted analysis, because no later run names those analyses. It also names the one of a delete
 * that failed with no proof that its row stays.
 */
export type PruneError =
    | { type: "erase_refused"; analysisId: string; cause: ProvLogError }
    | { type: "history_refused"; analysisId: string; reason: string }
    | { type: "purge_failed"; analysisId: string; cause: PgError }
    | { type: "busy"; analysisId: string; reasons: [BusyReason, ...BusyReason[]] }
    | { type: "delete_failed"; analysisId: string; reason: string; deleted: number; histories: PrunedHistoryView[] }
    | { type: "sqlite_failed"; cause: DbError; histories: PrunedHistoryView[] };

/** What a completed prune did: the ids of the deleted anchors, and the count of the purged analyses. */
export type PruneReclaim = {
    readonly pruned: string[];
    readonly purged: number;
    readonly histories: PrunedHistoryView[];
};

/** Put the history of an analysis with no folder on the disk. `absent`: another process deleted the analysis. */
export type KeepHistoryFn = (analysis: Analysis) => ResultAsync<KeptHistory | "absent", KeepHistoryError>;

/** Reclaim the Postgres footprint of one analysis. The server passes the purge over its own pool. */
export type PurgeAnalysisFn = (analysisId: string) => ResultAsync<AnalysisPurgeOutcome, PgError>;

/**
 * Reclaim the dead anchors' Postgres footprints, then delete their SQLite rows.
 *
 * The purge runs for EVERY analysis before ANY SQLite delete, because those rows carry the only copy of
 * the analysis ids and the purge is addressed by id alone. Deleting them first would strand each of those
 * footprints beyond the reach of any retry — in bulk, and while reporting success, since nothing would be
 * left to name what was orphaned. Prune is the path most likely to meet many analyses at once, which is
 * exactly what makes the wrong order expensive here.
 *
 * An anchor that held no analyses has no Postgres footprint, thus `purge` is never called for it.
 *
 * `busyReasons` is the busy gate of one analysis, the check that the delete of an analysis runs directly
 * before its own steps. The caller checks each analysis first, and the check runs again directly before
 * each purge, because a turn, a run, or a profile can start on an analysis while the purges before it run.
 *
 * `provLog` deletes each analysis with its entries in the provenance log. It must take each erase before the first purge, and
 * `keepHistory` must put each history on the disk: a prune is no decision against the history. A prune that stops removes each
 * history that it wrote for an analysis that stays, thus a new try makes no second copy.
 *
 * `dead` names the analyses that the caller read under the locks of their projects, and only those go. The folder can
 * come back during the purges: a repair or a relocation then gives the anchor a new path, and a person can make a new
 * analysis in it. The purge of an anchor stops at a new path, and the anchor stays in both cases.
 */
export async function reclaimDeadAnchors(
    dead: readonly AnchorHome[],
    purge: PurgeAnalysisFn,
    busyReasons: (analysisId: string) => Promise<BusyReason[]>,
    provLog: AnalysisEraser,
    keepHistory: KeepHistoryFn,
): Promise<Result<PruneReclaim, PruneError>> {
    for (const { analyses } of dead) {
        for (const { id: analysisId } of analyses) {
            const erasable = await provLog.checkErase(analysisId);
            if (erasable.isErr()) return err({ type: "erase_refused", analysisId, cause: erasable.error });
        }
    }
    const kept = new Map<string, KeptHistory>();
    // An error of a delete is no proof that its row is there, thus the analysis can be one of these.
    const gone = new Set<string>();
    const historiesOf = (): PrunedHistoryView[] =>
        [...gone].flatMap((analysisId) => {
            const { path, outcome } = present(kept.get(analysisId), "the history of a deleted analysis");
            return path === undefined ? [] : [{ analysisId, path, hasGaps: outcome === "written_with_gaps" }];
        });
    const reclaim = async (): Promise<Result<PruneReclaim, PruneError>> => {
        for (const analysis of dead.flatMap(({ analyses }) => analyses)) {
            const history = await keepHistory(analysis);
            if (history.isErr()) return err({ type: "history_refused", analysisId: analysis.id, reason: history.error.reason });
            if (history.value !== "absent") kept.set(analysis.id, history.value);
        }
        const purgedIds: string[] = [];
        // Sequential, and it stops at the first failure: a purge that cannot complete means the rest of this
        // prune must not proceed, and naming the analysis it stopped on makes the abort actionable.
        for (const { anchorId, path, analyses } of dead) {
            for (const { id: analysisId } of analyses.filter(({ id }) => kept.has(id))) {
                const [firstReason, ...otherReasons] = await busyReasons(analysisId);
                const anchor = getAnchor(anchorId);
                if (anchor.isErr()) return err({ type: "sqlite_failed", cause: anchor.error, histories: [] });
                if (anchor.value?.cachedPath !== path) break;
                if (firstReason !== undefined) return err({ type: "busy", analysisId, reasons: [firstReason, ...otherReasons] });
                const purged = await purge(analysisId);
                if (purged.isErr()) return err({ type: "purge_failed", analysisId, cause: purged.error });
                purgedIds.push(analysisId);
            }
        }
        for (const [before, analysisId] of purgedIds.entries()) {
            const failed = (reason: string, deleted: number): Result<never, PruneError> =>
                err({ type: "delete_failed", analysisId, reason, deleted, histories: historiesOf() });
            const outcome = await provLog.deleteAnalysis(analysisId, present(kept.get(analysisId), "the history of a purged analysis"));
            if (outcome.isErr() && isNewerThanExport(outcome.error)) return failed(eraseReason(outcome.error), before);
            gone.add(analysisId);
            if (outcome.isErr()) return failed(eraseReason(outcome.error), before);
            // A disk that did not take this delete does not take the next one.
            if (outcome.value !== "deleted" && outcome.value !== "absent")
                return failed(`its delete is not on the disk, and a loss of power can bring it back, because ${outcome.value.unflushed}`, before + 1);
        }
        return deletePrunedAnchors(dead.map(({ anchorId, path }) => ({ id: anchorId, path })))
            .map((pruned) => {
                forgetSearchMisses(pruned);
                return { pruned, purged: purgedIds.length, histories: historiesOf() };
            })
            .mapErr((cause): PruneError => ({ type: "sqlite_failed", cause, histories: historiesOf() }));
    };
    const reclaimed = await reclaim();
    for (const [analysisId, history] of kept) if (!gone.has(analysisId)) await discardHistory(history);
    return reclaimed;
}
