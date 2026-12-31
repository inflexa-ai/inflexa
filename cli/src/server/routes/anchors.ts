import { readIndexRootProfiles } from "@inflexa-ai/harness/state/index-root-profiles.js";
import { Hono, type Context } from "hono";
import { errAsync, ok, okAsync, Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { describeBusyReason, type BusyReason } from "../../api/analyses.ts";
import {
    describeUnverifiedFolder,
    type DeadAnchorView,
    type FolderBusyReason,
    type NewIdentityResponse,
    type PruneAnchorsResponse,
    type PrunedHistoryView,
    type RelocateAnchorResponse,
    type RepairAnchorResponse,
    type SkippedAnchorView,
    type UnclearPlace,
} from "../../api/anchors.ts";
import type { DbError } from "../../db/errors.ts";
import { getProjectSource, getProjectWithCount, listAnalysesByProject, listAnchorHomes, listProjectIdsUnderPrefix } from "../../db/primary_query.ts";
import { lookAtPath, type PathLook } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { withinDeadline } from "../../lib/timer.ts";
import {
    findDeadAnchors,
    reclaimDeadAnchors,
    relocateAnchor,
    relocateAnchorPrefix,
    ROOT_PREFIX_MESSAGE,
    repairAnchorAt,
    stillDeadAnchors,
    type KeepHistoryFn,
    type PurgeAnalysisFn,
    type RelocateError,
    type RelocateOutcome,
    type RepairError,
} from "../../modules/anchor/backstop.ts";
import { giveCopyNewIdentity, MARKER_READ_LIMIT_MS } from "../../modules/anchor/anchor.ts";
import { analysisPurgeFor } from "../../modules/harness/purge.ts";
import type { HarnessRuntime } from "../../modules/harness/runtime.ts";
import type { ServerBoot } from "../boot.ts";
import { workspaceBusyReasons } from "../busy_gate.ts";
import { absolutePath, apiError, internalError, readBody, unavailableDetails, type ServerEnv } from "../http.ts";
import { planTextCleanup } from "../text_cleanup.ts";
import { lockProjects } from "../../modules/project/project.ts";
import { deletedAnalysesDir, keepHistory } from "../../modules/prov/bundle.ts";
import { eraseReason, provLog, type AnalysisEraser } from "../../modules/prov/log_store.ts";

/**
 * What the anchor routes read beyond SQLite and the disk. Tests replace each one. `R` is the runtime handle: the
 * routes only give it to the first two members, thus a test gives a small handle for `R`.
 */
export type AnchorRouteOpts<R = HarnessRuntime> = {
    /** The busy gate of the workspace folders of the analyses. A prune keeps an anchor with a busy analysis. */
    readonly busyReasons: (analysisIds: readonly string[], runtime: R | null) => Promise<BusyReason[]>;
    /** The projects of `projectIds` whose files are in a profile that runs, or `unreadable`. */
    readonly runningProfiles: (projectIds: readonly string[], runtime: R | null) => Promise<string[] | "unreadable">;
    /** The purge of the Postgres footprint of an analysis, over the pool of the booted runtime. */
    readonly purgeFor: (runtime: R) => PurgeAnalysisFn;
    readonly provLog: AnalysisEraser;
    /** Put the history of an analysis on the disk before a prune takes it. */
    readonly keepHistory: KeepHistoryFn;
    /** Plan the removal of the old text of the deleted analyses from the database files. */
    readonly planTextCleanup: (boot: ServerBoot<R>) => void;
    /** The locks that a prune holds. */
    readonly lockProjects: typeof lockProjects;
    /** The look of a prune at the recorded folder of an anchor, and of a repair and a relocate at the path that they leave. */
    readonly lookAt: (path: string) => Promise<PathLook>;
};

/** The production {@link AnchorRouteOpts}. */
export const DEFAULT_ANCHOR_ROUTE_OPTS: AnchorRouteOpts = {
    busyReasons: (analysisIds, runtime) => workspaceBusyReasons(analysisIds, runtime),
    runningProfiles: async (projectIds, runtime) => {
        if (runtime === null) return [];
        const sources = Result.combine(projectIds.map(getProjectSource));
        if (sources.isErr()) return "unreadable";
        const projectOf = new Map(sources.value.flatMap((stored) => (stored === null ? [] : [[stored.source.id, stored.source.projectId] as const])));
        if (projectOf.size === 0) return [];
        return readIndexRootProfiles(runtime.reads, [...projectOf.keys()]).match(
            (rows) => rows.flatMap((row) => (row.status === "running" ? (projectOf.get(row.indexRootId) ?? []) : [])),
            () => "unreadable" as const,
        );
    },
    // Through the per-pool memo: the booted pool outlives each prune, and an adapter for each prune would
    // leave handlers on it that nothing takes back off (see `analysisPurgeFor`).
    purgeFor: (runtime) => (analysisId) => analysisPurgeFor(runtime.pool).purgeAnalysis(analysisId),
    provLog,
    keepHistory: (analysis) => keepHistory(analysis, null),
    planTextCleanup,
    lockProjects,
    lookAt: (path) => lookAtPath(path),
};

const repairBody = z.object({ path: absolutePath });

const newIdentityBody = z.object({ path: absolutePath });

const relocateBody = z.union([
    z.object({ fromPath: absolutePath, toPath: absolutePath, dryRun: z.boolean().optional() }),
    z.object({ from: absolutePath, to: absolutePath, dryRun: z.boolean().optional() }),
]);

/** Where the histories are, for the message of a prune that stopped. One of them can be of an analysis whose delete failed. */
function placesOf(histories: readonly PrunedHistoryView[]): string {
    if (histories.length === 0) return "";
    const withGaps = histories.filter(({ hasGaps }) => hasGaps).map(({ analysisId }) => analysisId);
    const gaps = withGaps.length === 0 ? "" : ` The provenance of these analyses is possibly not complete: ${withGaps.join(", ")}.`;
    return ` The signed provenance that this prune wrote is in ${deletedAnalysesDir()}.${gaps}`;
}

const pruneBody = z.object({
    dryRun: z.boolean().optional(),
    anchorIds: z.array(z.string()).optional(),
    accepted: z
        .array(z.object({ anchorId: z.string(), warnings: z.array(z.object({ path: z.string(), reason: z.enum(["no_answer", "unreadable", "drive"]) })) }))
        .optional(),
    cwd: absolutePath.optional(),
});

/** What a change of a folder reaches. */
type Affected = {
    readonly projectIds: string[];
    /**
     * The path that the change leaves. When nothing is there, each folder below it is gone too. A profile waits with no end for
     * a model that does not answer, and a restart continues it. Thus it holds no change of a folder that is gone.
     */
    readonly leaves: string;
};

/**
 * The routes under `/api/v1/anchors` (draft 6.1): the manual backstop for a moved or a deleted folder. A
 * repair and a relocation touch SQLite and the disk only, and wait for no work: they refuse while it runs. A prune that must
 * purge an analysis needs the runtime, for the pool of the server.
 */
export function anchorRoutes<R>(boot: ServerBoot<R>, opts: AnchorRouteOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    /**
     * Run `act` under the locks of the projects that `affected` names, and only while no work of them runs. The harness keeps
     * the folder of a step and reads the root again after it, thus a change in between puts its results in one folder and
     * its later reads in the other. The locks stop a new run. A change during the wait for a lock can name another project,
     * thus the read runs again under the locks until its answer stays the same.
     */
    async function whileIdle<E>(
        c: Context,
        act: "relocate" | "repair",
        affected: () => ResultAsync<Affected, E>,
        apply: () => Promise<Response>,
        refused: (e: E) => Response,
    ): Promise<Response> {
        let release: (() => void) | null = null;
        try {
            let locked: string[] = [];
            let leaves: string;
            for (;;) {
                const found = await affected();
                if (found.isErr()) return refused(found.error);
                leaves = found.value.leaves;
                const next = [...new Set(found.value.projectIds)].sort();
                if (next.length === locked.length && next.every((id, i) => id === locked[i])) break;
                release?.();
                release = next.length > 0 ? await opts.lockProjects(next) : null;
                locked = next;
            }
            return (await busyRefusal(c, act, locked, leaves)) ?? (await apply());
        } finally {
            release?.();
        }
    }

    /** The 409 of the first work of the projects, or `null` when none runs. A sandbox of an analysis mounts its siblings, thus each analysis of a project counts. */
    async function busyRefusal(c: Context, act: "relocate" | "repair", projectIds: readonly string[], leaves: string): Promise<Response | null> {
        const members = Result.combine(projectIds.map(listAnalysesByProject)).map((lists) => lists.flat());
        if (members.isErr()) return internalError(c, members.error, "read the analyses of the project");
        const runtime = boot.runtime();
        const refuse = (work: string, remedy: string, reasons: FolderBusyReason[]): Response =>
            apiError(c, "busy", `Cannot ${act} the folder: ${work}. ${remedy}`, { reasons });
        const reasons = await opts.busyReasons(
            members.value.map((member) => member.id),
            runtime,
        );
        const [first] = reasons;
        if (first === "run_state_unreadable") return refuse(describeBusyReason(first), "Try again.", reasons);
        if (first !== undefined) {
            for (const member of members.value) {
                const own = await opts.busyReasons([member.id], runtime);
                const [work] = own;
                if (work === undefined || work === "run_state_unreadable") continue;
                return refuse(`${describeBusyReason(work)} in the analysis "${member.name}"`, "Wait until it ends, or stop it. Then try again.", own);
            }
            return refuse(describeBusyReason(first), "Try again.", reasons);
        }
        const profiles = await opts.runningProfiles(projectIds, runtime);
        if (profiles === "unreadable") return refuse(describeBusyReason("run_state_unreadable"), "Try again.", ["run_state_unreadable"]);
        const [profiled] = profiles;
        if (profiled === undefined) return null;
        const look = await withinDeadline(opts.lookAt(leaves), MARKER_READ_LIMIT_MS, { unref: true });
        if (look.kind === "settled" && look.value === "gone") return null;
        const name = getProjectWithCount(profiled).match(
            (found) => found?.project.name ?? profiled,
            () => profiled,
        );
        // No client can stop a profile, thus the remedy does not name a stop.
        return refuse(`a profile of the files of the project "${name}" runs`, "Wait until it ends. Then try again.", ["profile"]);
    }

    routes.post("/repair", async (c) => {
        const body = await readBody(c, repairBody);
        if (body.isErr()) return body.error;
        const { path } = body.value;
        const affected = (): ResultAsync<Affected, RepairError> =>
            repairAnchorAt(path, { dryRun: true }).andThen((outcome) =>
                (outcome.outcome === "unchanged" ? ok([]) : projectsOfAnchors([outcome.anchorId]))
                    .map((projectIds): Affected => ({ projectIds, leaves: outcome.before }))
                    .mapErr((cause): RepairError => ({ type: "db_failed", cause })),
            );
        return whileIdle(
            c,
            "repair",
            affected,
            () =>
                repairAnchorAt(path, { dryRun: false }).match(
                    (outcome) => c.json(outcome satisfies RepairAnchorResponse),
                    (e) => repairRefused(c, e),
                ),
            (e) => repairRefused(c, e),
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
                        return apiError(c, "conflict", `Nothing was changed. ${describeUnverifiedFolder(e)}`);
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

        const relocate = (dry: boolean): ResultAsync<RelocateOutcome, RelocateError> =>
            "fromPath" in body.value
                ? relocateAnchor(body.value.fromPath, body.value.toPath, { dryRun: dry })
                : relocateAnchorPrefix(body.value.from, body.value.to, { dryRun: dry }).asyncAndThen((outcome) => okAsync(outcome));
        const answer = (): Promise<Response> =>
            relocate(dryRun).match(
                (outcome) => c.json({ dryRun, ...outcome } satisfies RelocateAnchorResponse),
                (e) => relocateRefused(c, e),
            );
        if (dryRun) return answer();
        const affected = (): ResultAsync<Affected, RelocateError> =>
            relocate(true).andThen(({ relocated }) =>
                Result.combine([projectsOfAnchors(relocated.map((anchor) => anchor.anchorId)), listProjectIdsUnderPrefix(fromPrefix)])
                    .map((ids): Affected => ({ projectIds: ids.flat(), leaves: fromPrefix }))
                    .mapErr((cause): RelocateError => ({ type: "db_failed", cause })),
            );
        return whileIdle(c, "relocate", affected, answer, (e) => relocateRefused(c, e));
    });

    routes.post("/prune", async (c) => {
        const body = await readBody(c, pruneBody);
        if (body.isErr()) return body.error;
        const dryRun = body.value.dryRun ?? false;
        const wanted = body.value.anchorIds === undefined ? null : new Set(body.value.anchorIds);
        const warningKey = (anchorId: string, { path, reason }: UnclearPlace): string => JSON.stringify([anchorId, reason, path]);
        const accepted = new Set(body.value.accepted?.flatMap((a) => a.warnings.map((w) => warningKey(a.anchorId, w))));
        const roots = body.value.cwd === undefined ? undefined : [body.value.cwd];
        let release: (() => void) | null = null;
        try {
            const found = await findDeadAnchors(roots, (id) => wanted === null || wanted.has(id), opts.lookAt);
            if (found.isErr()) return internalError(c, found.error, "find the dead anchors");
            const { kept } = found.value;
            const warnings = new Map<string, readonly UnclearPlace[]>();
            for (const { anchor, warnings: places } of found.value.dead) {
                // A warning can be new since the list that the person saw, thus the prune takes only an accepted one.
                if (dryRun || places.every((place) => accepted.has(warningKey(anchor.id, place)))) warnings.set(anchor.id, places);
                else kept.push({ anchorId: anchor.id, path: anchor.cachedPath, places: [...places] });
            }
            const listed = listAnchorHomes([...warnings.keys()]);
            if (listed.isErr()) return internalError(c, listed.error, "list the analyses of the dead anchors");
            let selected = listed.value;
            if (!dryRun) {
                // The locks of the projects hold until the rows are gone, thus no write for an analysis lands after its purge. A
                // folder can come back, or an analysis can move, while the prune waits for a lock, thus the prune reads both
                // again under the locks. An anchor with an analysis that no lock covers stays for the next prune.
                const locked = new Set(selected.flatMap((a) => a.analyses.map((x) => x.projectId)));
                release = await opts.lockProjects([...locked]);
                const still = await stillDeadAnchors(selected, opts.lookAt);
                if (still.isErr()) return internalError(c, still.error, "look at the dead anchors again");
                kept.push(...still.value.kept);
                selected = still.value.dead.filter((a) => a.analyses.every((x) => locked.has(x.projectId)));
            }
            const dead = selected.map((a): DeadAnchorView => {
                const places = warnings.get(a.anchorId) ?? [];
                return { anchorId: a.anchorId, path: a.path, analysisCount: a.analyses.length, warnings: places.length > 0 ? [...places] : undefined };
            });
            const unclear = kept.length > 0 ? kept : undefined;
            if (dryRun) return c.json({ dryRun, dead, pruned: [], skipped: [], purged: 0, kept: unclear } satisfies PruneAnchorsResponse);

            // An anchor is deleted as a unit with its analyses, thus one busy analysis keeps the whole anchor.
            const runtime = boot.runtime();
            const skipped: SkippedAnchorView[] = [];
            for (const { anchorId, analyses } of selected) {
                for (const { id: analysisId } of analyses) {
                    const reasons = await opts.busyReasons([analysisId], runtime);
                    if (reasons.length > 0) {
                        skipped.push({ anchorId, analysisId, reasons });
                        break;
                    }
                }
            }
            const skippedIds = new Set(skipped.map((s) => s.anchorId));
            const prunable = selected.filter((a) => !skippedIds.has(a.anchorId));
            const needsPurge = prunable.some((a) => a.analyses.length > 0);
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
            const reclaimed = await reclaimDeadAnchors(
                prunable,
                purge,
                (analysisId) => opts.busyReasons([analysisId], runtime),
                opts.provLog,
                opts.keepHistory,
            );
            if (needsPurge) opts.planTextCleanup(boot);
            return reclaimed.match(
                ({ pruned, purged, histories }) =>
                    c.json({ dryRun: false, dead, pruned, skipped, purged, histories, kept: unclear } satisfies PruneAnchorsResponse),
                (e) => {
                    switch (e.type) {
                        case "sqlite_failed":
                            if (e.histories.length === 0) return internalError(c, e.cause, "delete the rows of the dead anchors");
                            getLogger("server").error({ err: e.cause.cause }, "a prune deleted the analyses and not their anchors");
                            return apiError(
                                c,
                                "internal_error",
                                `The analyses are deleted, but their anchors stay.${placesOf(e.histories)} Run \`inflexa prune\` again once the cause is fixed.`,
                            );
                        case "erase_refused":
                            return apiError(
                                c,
                                "conflict",
                                `Nothing was pruned, because the provenance log cannot erase the entries of analysis ${e.analysisId} now. ${eraseReason(e.cause)}`,
                            );
                        case "history_refused":
                            return apiError(
                                c,
                                "conflict",
                                `Nothing was pruned, because the provenance of analysis ${e.analysisId} could not be exported. ${e.reason} If you cannot repair the cause, delete this analysis with its files. Then run \`inflexa prune\` again.`,
                            );
                        case "delete_failed":
                            getLogger("server").error(
                                { reason: e.reason, analysisId: e.analysisId, deleted: e.deleted },
                                "a prune stopped at the delete of an analysis",
                            );
                            return apiError(
                                c,
                                "internal_error",
                                `The prune stopped at analysis ${e.analysisId}: ${e.reason} Deleted analyses: ${e.deleted}. Each anchor and each other analysis stays.${placesOf(e.histories)} Run \`inflexa prune\` again once the cause is fixed.`,
                            );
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
        } finally {
            release?.();
        }
    });

    return routes;
}

/** The projects of the analyses that live at the anchors. */
function projectsOfAnchors(anchorIds: readonly string[]): Result<string[], DbError> {
    return listAnchorHomes(anchorIds).map((homes) => homes.flatMap((home) => home.analyses.map((analysis) => analysis.projectId)));
}

/** The answer of a repair that could not run. */
function repairRefused(c: Context, e: RepairError): Response {
    switch (e.type) {
        case "no_marker":
            return apiError(c, "not_found", `No marker at ${e.dir}. Nothing to repair.`);
        case "no_anchor_row":
            return apiError(c, "not_found", `Marker ${e.anchorId} has no anchor row; cannot repair.`);
        case "marker_unreadable":
            return apiError(c, "conflict", `Could not read the marker at ${e.dir} (corrupt?).`);
        case "original_unverified":
            return apiError(c, "conflict", `Nothing was changed. ${describeUnverifiedFolder(e)}`);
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
}

/** The answer of a relocation that could not run. */
function relocateRefused(c: Context, e: RelocateError): Response {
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
}
