import { sep } from "node:path";
import { err, ok, Result, ResultAsync } from "neverthrow";
// The harness's Postgres error union, aliased so it never reads as the SQLite `DbError` this file also
// carries — the two are different stores with different recoveries, and a prune abort has to name which.
import type { AnalysisPurgeOutcome, DbError as PgError } from "@inflexa-ai/harness";
import type { BusyReason } from "../../api/analyses.ts";
import type { Anchor } from "../../types/anchor.ts";
import type { DbError } from "../../db/errors.ts";
import { countItemsUnder, getAnchor, listAnalysesByAnchor, listAnchors } from "../../db/primary_query.ts";
import {
    deleteAnalysesForAnchor,
    deleteAnchor,
    relocateAnchors,
    relocatePrefixRefusal,
    updateAnchorCachedPath,
    type RelocatePrefixRefusal,
} from "../../db/primary_mutation.ts";
import { pathExistsAsync } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { canonicalPathAsync } from "../../lib/paths.ts";
import { readMarker, type MarkerError } from "./marker.ts";
import { classifyMarkerSighting, forgetSearchMisses, resolveAnchor } from "./anchor.ts";
import { pruneChainHeadAnchors } from "../prov/head_anchor.ts";
import { evictAnalysisProvenanceState } from "../prov/prov.ts";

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
 * refuses it, and the caller offers the copy a new identity instead.
 */
export function repairAnchorAt(path: string): ResultAsync<RepairOutcome, RepairError> {
    return new ResultAsync(repairAnchor(path));
}

async function repairAnchor(path: string): Promise<Result<RepairOutcome, RepairError>> {
    const dir = await canonicalPathAsync(path);
    const marker = await readMarker(dir);
    if (marker.isErr()) return err({ type: "marker_unreadable", dir, cause: marker.error });
    if (marker.value === null) return err({ type: "no_marker", dir });
    const anchorId = marker.value.anchorId;
    const sighting = await classifyMarkerSighting(dir, marker.value);
    if (sighting.isErr()) return err({ type: "db_failed", cause: sighting.error });
    if (sighting.value.kind === "copy") return err({ type: "folder_is_copy", dir, original: sighting.value.original });
    if (sighting.value.kind === "unverified") return err({ type: "original_unverified", dir, original: sighting.value.original });

    return getAnchor(anchorId)
        .mapErr((cause): RepairError => ({ type: "db_failed", cause }))
        .andThen((anchor): Result<RepairOutcome, RepairError> => {
            if (anchor === null) return err({ type: "no_anchor_row", anchorId });
            const before = anchor.cachedPath;
            if (before === dir) return ok({ outcome: "unchanged", anchorId, before, after: dir });
            return updateAnchorCachedPath(anchorId, dir)
                .map((): RepairOutcome => ({ outcome: "repaired", anchorId, before, after: dir }))
                .mapErr((cause): RepairError => ({ type: "db_failed", cause }));
        });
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

/**
 * The anchors whose folders are confirmed gone. "Confirmed" means three things together: the anchor had
 * an on-disk marker, its cached folder no longer exists, and reconciliation cannot find it again. A
 * transient or relocatable miss is never selected. `searchRoots` are the folders that the reconciliation
 * searches first, as in {@link resolveAnchor}.
 */
export function findDeadAnchors(searchRoots?: string[]): ResultAsync<Anchor[], DbError> {
    return listAnchors().asyncAndThen((anchors) =>
        ResultAsync.fromSafePromise(
            (async () => {
                // One anchor at a time, as `recoverAnchors` does: each reconciliation can run its own bounded search.
                const dead: Anchor[] = [];
                for (const a of anchors) {
                    if (!a.markerWritten) continue;
                    if (await pathExistsAsync(a.cachedPath)) continue;
                    const refound = await resolveAnchor(a.id, { searchRoots }).match(
                        (r) => r?.path ?? null,
                        () => null,
                    );
                    if (refound === null) dead.push(a);
                }
                return dead;
            })(),
        ),
    );
}

/**
 * Why a prune stopped. The prune is its own recovery: the folders are still gone, so a new run selects
 * the same anchors, and the purge is idempotent, so a second purge of an analysis costs nothing.
 *
 * `purge_failed` and `busy` come before the SQLite stage, thus each anchor and analysis row is still present.
 * `busy` names an analysis that work entered after the check of the caller, and the next run keeps its anchor.
 * `sqlite_failed` carries no such guarantee once the deletes begin: they are combined over an
 * eagerly-built array, so each anchor's pair runs whether or not an earlier one failed, and some rows can
 * already be gone. That is not a state to repair — those analyses were purged before any row was touched,
 * so nothing is orphaned, and the next run finishes the deletes.
 */
export type PruneError =
    | { type: "purge_failed"; analysisId: string; cause: PgError }
    | { type: "busy"; analysisId: string; reasons: [BusyReason, ...BusyReason[]] }
    | { type: "sqlite_failed"; cause: DbError };

/** What a completed prune did in Postgres: the count of the purged analyses. */
export type PruneReclaim = {
    readonly purged: number;
};

/** Reclaim the Postgres footprint of one analysis. The server passes the purge over its own pool. */
export type PurgeAnalysisFn = (analysisId: string) => ResultAsync<AnalysisPurgeOutcome, PgError>;

/**
 * The ids of the analyses homed at each of `dead`. The caller reads them before the prune: the busy gate
 * keeps an anchor whose analysis has work, and a purge needs a booted runtime.
 */
export function analysesOfAnchors(dead: readonly Anchor[]): Result<{ anchorId: string; analysisIds: string[] }[], DbError> {
    return Result.combine(dead.map((a) => listAnalysesByAnchor(a.id).map((analyses) => ({ anchorId: a.id, analysisIds: analyses.map((x) => x.id) }))));
}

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
 */
export async function reclaimDeadAnchors(
    dead: readonly Anchor[],
    purge: PurgeAnalysisFn,
    busyReasons: (analysisId: string) => Promise<BusyReason[]>,
): Promise<Result<PruneReclaim, PruneError>> {
    const listed = analysesOfAnchors(dead);
    if (listed.isErr()) return err({ type: "sqlite_failed", cause: listed.error });
    const analysisIds = listed.value.flatMap((a) => a.analysisIds);

    // Sequential, and it stops at the first failure: a purge that cannot complete means the rest of this
    // prune must not proceed, and naming the analysis it stopped on makes the abort actionable.
    for (const analysisId of analysisIds) {
        const [firstReason, ...otherReasons] = await busyReasons(analysisId);
        if (firstReason !== undefined) return err({ type: "busy", analysisId, reasons: [firstReason, ...otherReasons] });
        const purged = await purge(analysisId);
        if (purged.isErr()) return err({ type: "purge_failed", analysisId, cause: purged.error });
    }

    // The analyses→anchors FK has no ON DELETE CASCADE, so each dead anchor's analyses go first (their
    // input refs cascade via the analysis FK) and the anchor itself after.
    const deleted = Result.combine(dead.map((a) => deleteAnalysesForAnchor(a.id).andThen(() => deleteAnchor(a.id))));
    if (deleted.isErr()) return err({ type: "sqlite_failed", cause: deleted.error });
    forgetSearchMisses(dead.map((a) => a.id));
    (await pruneChainHeadAnchors(analysisIds)).match(
        () => undefined,
        (e) => getLogger("anchor").warn({ err: e, analysisIds }, "could not prune provenance head anchors for reclaimed dead anchors"),
    );
    for (const analysisId of analysisIds) {
        evictAnalysisProvenanceState(analysisId);
    }
    return ok({ purged: analysisIds.length });
}
