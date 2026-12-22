import { Hono } from "hono";
import { errAsync } from "neverthrow";
import { z } from "zod";

import { describeBusyReason, type BusyReason } from "../../api/analyses.ts";
import type {
    DeadAnchorView,
    NewIdentityResponse,
    PruneAnchorsResponse,
    RelocateAnchorResponse,
    RepairAnchorResponse,
    SkippedAnchorView,
} from "../../api/anchors.ts";
import { listAnalysesByProject, listProjectIdsUnderPrefix } from "../../db/primary_query.ts";
import { getLogger } from "../../lib/log.ts";
import {
    analysesOfAnchors,
    findDeadAnchors,
    reclaimDeadAnchors,
    relocateAnchor,
    relocateAnchorPrefix,
    ROOT_PREFIX_MESSAGE,
    repairAnchorAt,
    type PurgeAnalysisFn,
} from "../../modules/anchor/backstop.ts";
import { giveCopyNewIdentity } from "../../modules/anchor/anchor.ts";
import { analysisPurgeFor } from "../../modules/harness/purge.ts";
import type { HarnessRuntime } from "../../modules/harness/runtime.ts";
import type { ServerBoot } from "../boot.ts";
import { workspaceBusyReasons } from "../busy_gate.ts";
import { absolutePath, apiError, internalError, readBody, unavailableDetails, type ServerEnv } from "../http.ts";
import { lockProjects } from "../../modules/project/project.ts";

/**
 * What the anchor routes read beyond SQLite and the disk. Tests replace each one. `R` is the runtime handle: the
 * routes only give it to these two reads, thus a test gives a small handle for `R`.
 */
export type AnchorRouteOpts<R = HarnessRuntime> = {
    /** The busy gate of the workspace folder of one analysis. A prune keeps an anchor with a busy analysis. */
    readonly busyReasons: (analysisId: string, runtime: R | null) => Promise<BusyReason[]>;
    /** The purge of the Postgres footprint of an analysis, over the pool of the booted runtime. */
    readonly purgeFor: (runtime: R) => PurgeAnalysisFn;
};

/** The production {@link AnchorRouteOpts}. */
export const DEFAULT_ANCHOR_ROUTE_OPTS: AnchorRouteOpts = {
    busyReasons: (analysisId, runtime) => workspaceBusyReasons([analysisId], runtime),
    // Through the per-pool memo: the booted pool outlives each prune, and an adapter for each prune would
    // leave handlers on it that nothing takes back off (see `analysisPurgeFor`).
    purgeFor: (runtime) => (analysisId) => analysisPurgeFor(runtime.pool).purgeAnalysis(analysisId),
};

const repairBody = z.object({ path: absolutePath });

const newIdentityBody = z.object({ path: absolutePath });

const relocateBody = z.union([
    z.object({ fromPath: absolutePath, toPath: absolutePath, dryRun: z.boolean().optional() }),
    z.object({ from: absolutePath, to: absolutePath, dryRun: z.boolean().optional() }),
]);

const pruneBody = z.object({ dryRun: z.boolean().optional(), anchorIds: z.array(z.string()).optional(), cwd: absolutePath.optional() });

/**
 * The routes under `/api/v1/anchors` (draft 6.1): the manual backstop for a moved or a deleted folder. A
 * repair and a relocation touch SQLite and the disk only. A prune that must purge an analysis needs the
 * runtime, for the pool of the server.
 */
export function anchorRoutes<R>(boot: ServerBoot<R>, opts: AnchorRouteOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    routes.post("/repair", async (c) => {
        const body = await readBody(c, repairBody);
        if (body.isErr()) return body.error;
        return repairAnchorAt(body.value.path).match(
            (outcome) => c.json(outcome satisfies RepairAnchorResponse),
            (e) => {
                switch (e.type) {
                    case "no_marker":
                        return apiError(c, "not_found", `No marker at ${e.dir}. Nothing to repair.`);
                    case "no_anchor_row":
                        return apiError(c, "not_found", `Marker ${e.anchorId} has no anchor row; cannot repair.`);
                    case "marker_unreadable":
                        return apiError(c, "conflict", `Could not read the marker at ${e.dir} (corrupt?).`);
                    case "original_unverified":
                        return apiError(
                            c,
                            "conflict",
                            `${e.original} does not answer, thus ${e.dir} can be a copy or a move. Nothing was changed. Try again when ${e.original} answers.`,
                        );
                    case "folder_is_copy":
                        return apiError(
                            c,
                            "conflict",
                            `${e.dir} is a copy of ${e.original}, which still holds the same marker. A repair would take the identity of the original. Run \`inflexa\` in ${e.dir} to give the copy a new identity.`,
                        );
                    case "db_failed":
                        return internalError(c, e.cause, "repair the anchor");
                    default: {
                        const exhaustive: never = e;
                        throw new Error(`unhandled repair error: ${JSON.stringify(exhaustive)}`);
                    }
                }
            },
        );
    });

    routes.post("/new-identity", async (c) => {
        const body = await readBody(c, newIdentityBody);
        if (body.isErr()) return body.error;
        return giveCopyNewIdentity(body.value.path).match(
            (outcome) => c.json(outcome satisfies NewIdentityResponse),
            (e) => {
                switch (e.type) {
                    case "original_unverified":
                        return apiError(
                            c,
                            "conflict",
                            `${e.original} does not answer, thus ${e.dir} can be a copy or a move. Nothing was changed. Try again when ${e.original} answers.`,
                        );
                    case "not_a_copy":
                        return apiError(c, "conflict", `${e.dir} is not a copy of a tracked folder. Nothing was changed.`);
                    case "marker_unreadable":
                        return apiError(c, "conflict", `Could not read the marker at ${e.dir} (corrupt?).`);
                    case "marker_write_failed":
                        return apiError(c, "conflict", `Could not write a new marker at ${e.dir}. Nothing was changed in the database.`);
                    case "db_failed":
                        return internalError(c, e.cause, "record the new identity of the copy");
                    default: {
                        const exhaustive: never = e;
                        throw new Error(`unhandled new identity error: ${JSON.stringify(exhaustive)}`);
                    }
                }
            },
        );
    });

    routes.post("/relocate", async (c) => {
        const body = await readBody(c, relocateBody);
        if (body.isErr()) return body.error;
        const dryRun = body.value.dryRun ?? false;
        const fromPrefix = "fromPath" in body.value ? body.value.fromPath : body.value.from;

        let release: (() => void) | null = null;
        try {
            if (!dryRun) {
                // Lock every project with affected items or an affected download folder (re-locking if a concurrent change
                // introduces a new project) and refuse with 409 busy while any of them has live work, matching item removal.
                let locked: string[] = [];
                for (;;) {
                    const found = listProjectIdsUnderPrefix(fromPrefix);
                    if (found.isErr()) return internalError(c, found.error, "read the projects affected by relocate");
                    const next = found.value;
                    if (next.length === locked.length && next.every((id, i) => id === locked[i])) break;
                    release?.();
                    release = next.length > 0 ? await lockProjects(next) : null;
                    locked = next;
                }
                for (const projectId of locked) {
                    const members = listAnalysesByProject(projectId);
                    if (members.isErr()) return internalError(c, members.error, "read the analyses of the project");
                    for (const member of members.value) {
                        const busy = await opts.busyReasons(member.id, boot.runtime());
                        const [firstBusy] = busy;
                        if (firstBusy !== undefined) {
                            return apiError(c, "busy", `Cannot relocate while ${describeBusyReason(firstBusy)} in a project with affected items.`, {
                                reasons: busy,
                            });
                        }
                    }
                }
            }
            const relocated =
                "fromPath" in body.value
                    ? await relocateAnchor(body.value.fromPath, body.value.toPath, { dryRun })
                    : relocateAnchorPrefix(body.value.from, body.value.to, { dryRun });
            return relocated.match(
                (outcome) => c.json({ dryRun, ...outcome } satisfies RelocateAnchorResponse),
                (e) => {
                    switch (e.type) {
                        case "not_tracked":
                            return apiError(c, "not_found", `No anchor is tracked at ${e.path}.`);
                        case "root_prefix":
                            return apiError(c, "validation_error", ROOT_PREFIX_MESSAGE);
                        case "non_canonical_prefix":
                            return apiError(c, "validation_error", `relocate needs an absolute path with no trailing "/" and no "." or ".." part: ${e.prefix}`);
                        case "mixed_prefix_forms":
                            return apiError(c, "validation_error", "relocate needs two prefixes of one form: two POSIX paths, or two Windows paths.");
                        case "db_failed":
                            return internalError(c, e.cause, "relocate the anchors");
                        default: {
                            const exhaustive: never = e;
                            throw new Error(`unhandled relocate error: ${JSON.stringify(exhaustive)}`);
                        }
                    }
                },
            );
        } finally {
            release?.();
        }
    });

    routes.post("/prune", async (c) => {
        const body = await readBody(c, pruneBody);
        if (body.isErr()) return body.error;
        const found = await findDeadAnchors(body.value.cwd === undefined ? undefined : [body.value.cwd]);
        if (found.isErr()) return internalError(c, found.error, "find the dead anchors");
        const wanted = body.value.anchorIds === undefined ? null : new Set(body.value.anchorIds);
        const selected = found.value.filter((a) => wanted === null || wanted.has(a.id));
        const listed = analysesOfAnchors(selected);
        if (listed.isErr()) return internalError(c, listed.error, "list the analyses of the dead anchors");
        const analysesByAnchor = new Map(listed.value.map((l) => [l.anchorId, l.analysisIds]));
        const dead = selected.map((a): DeadAnchorView => ({ anchorId: a.id, path: a.cachedPath, analysisCount: analysesByAnchor.get(a.id)?.length ?? 0 }));
        if (body.value.dryRun) return c.json({ dryRun: true, dead, pruned: [], skipped: [], purged: 0 } satisfies PruneAnchorsResponse);

        // An anchor is deleted as a unit with its analyses, thus one busy analysis keeps the whole anchor.
        const runtime = boot.runtime();
        const skipped: SkippedAnchorView[] = [];
        for (const anchor of selected) {
            for (const analysisId of analysesByAnchor.get(anchor.id) ?? []) {
                const reasons = await opts.busyReasons(analysisId, runtime);
                if (reasons.length > 0) {
                    skipped.push({ anchorId: anchor.id, analysisId, reasons });
                    break;
                }
            }
        }
        const skippedIds = new Set(skipped.map((s) => s.anchorId));
        const prunable = selected.filter((a) => !skippedIds.has(a.id));
        const needsPurge = prunable.some((a) => (analysesByAnchor.get(a.id)?.length ?? 0) > 0);
        if (needsPurge && runtime === null) {
            return apiError(
                c,
                "unavailable",
                "The harness runtime is not ready, and these anchors hold analyses whose conversations and run history live in its database. Nothing was pruned.",
                unavailableDetails(boot.state()),
            );
        }

        // With no runtime, no anchor of `prunable` holds an analysis (the 503 above), thus no purge is called.
        const purge: PurgeAnalysisFn =
            runtime === null
                ? () => errAsync({ type: "connection_failed", op: "prune:no_runtime", cause: "the harness runtime is not ready" })
                : opts.purgeFor(runtime);
        return (await reclaimDeadAnchors(prunable, purge, (analysisId) => opts.busyReasons(analysisId, runtime))).match(
            ({ purged }) => c.json({ dryRun: false, dead, pruned: prunable.map((a) => a.id), skipped, purged } satisfies PruneAnchorsResponse),
            (e) => {
                switch (e.type) {
                    case "sqlite_failed":
                        return internalError(c, e.cause, "delete the rows of the dead anchors");
                    case "busy":
                        return apiError(
                            c,
                            "busy",
                            `Cannot prune while ${describeBusyReason(e.reasons[0])} in analysis ${e.analysisId} — nothing was pruned. Run \`inflexa prune\` again: it keeps the anchor of a busy analysis.`,
                            { analysisId: e.analysisId, reasons: e.reasons },
                        );
                    case "purge_failed":
                        getLogger("server").error({ err: e.cause, analysisId: e.analysisId }, "could not purge an analysis of a dead anchor");
                        return apiError(
                            c,
                            "internal_error",
                            `Could not reclaim the conversations and run history of analysis ${e.analysisId} — nothing was pruned, so nothing was lost. Run \`inflexa prune\` again once the cause is fixed.`,
                        );
                    default: {
                        const exhaustive: never = e;
                        throw new Error(`unhandled prune error: ${JSON.stringify(exhaustive)}`);
                    }
                }
            },
        );
    });

    return routes;
}
