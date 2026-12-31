import { dirname, isAbsolute, join } from "node:path";

import {
    queryLatestRunsByAnalyses,
    type AnalysisPurgeOutcome,
    type DbError as PgError,
    type AnalysisProjectMove,
    type AnalysisProjectMoveRefusal,
    type LatestRunSummary,
} from "@inflexa-ai/harness";
import type { BuiltinProvFormat } from "@inflexa-ai/tsprov";
import { Hono, type Context } from "hono";
import { err, ok, Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import {
    describeBusyReason,
    type AnalysisDetail,
    type AnalysisLatestRun,
    type AnalysisSort,
    type AnalysisSummary,
    type AnalysisView,
    type BusyReason,
    type DeleteAnalysisResponse,
    type DeleteConflict,
    type DeleteExportOutcome,
    type CreateAnalysisResponse,
    type OutputDirView,
    type ResolvedContextView,
    type UpdateAnalysisResponse,
    type WorkspaceDisposalView,
} from "../../api/analyses.ts";
import { MAX_PER_PAGE } from "../../api/common.ts";
import type { DbError } from "../../db/errors.ts";
import { renameAnalysis, updateAnalysisProject } from "../../db/primary_mutation.ts";
import {
    findAnalysesByRefWithAnchor,
    findProjectByRef,
    getAnalysis,
    getAnchor,
    listAnalysesByProject,
    listAnalysisPage,
    getProjectSource,
    listUsageTotalsByScope,
} from "../../db/primary_query.ts";
import { releaseInstanceLock } from "../../lib/lock.ts";
import { getLogger } from "../../lib/log.ts";
import { mkdirResultAsync, pathsExistAsync, syncFolderResult } from "../../lib/fs.ts";
import { str256, type Str256 } from "../../lib/types.ts";
import { createAnalysis, DEFAULT_PROJECTS_DIR, type CreateAnalysisError } from "../../modules/analysis/analysis.ts";
import { describeContext, resolveContext, type ResolvedContext } from "../../modules/analysis/context.ts";
import { disposeWorkspace, locateOrEnsureOutputDir, resolveOutputDir, workspaceToRetire } from "../../modules/analysis/output.ts";
import { recoverAnchors, resolveAnchor } from "../../modules/anchor/anchor.ts";
import { analysisPurgeFor } from "../../modules/harness/purge.ts";
import type { HarnessRuntime } from "../../modules/harness/runtime.ts";
import { removeAnalysisFarm } from "../../modules/libs/composition.ts";
import { DEFAULT_JOIN_CHECK_OPTS, folderOnOtherFileSystem, lockProjectOfAnalysis, type JoinCheckOpts } from "../../modules/project/project.ts";
import { exportAnalysisProvenance } from "../../modules/prov/export.ts";
import { eraseReason, provLog, type AnalysisEraser } from "../../modules/prov/log_store.ts";
import { damagedKeyMessage, loadPublicKey } from "../../modules/prov/signing.ts";
import { flushProvenanceAsync, isProvenanceStored } from "../../modules/prov/prov.ts";
import { env } from "../../lib/env.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { ServerBoot } from "../boot.ts";
import { busyReasonsOf, workspaceBusyReasons, type BusyFacts } from "../busy_gate.ts";
import { countLiveDurableWorkByAnalysis, type LiveDurableWork } from "../durable_work.ts";
import { planTextCleanup, type TextCleanupBoot } from "../text_cleanup.ts";
import { hasRunningTurn } from "../turns.ts";
import {
    apiError,
    absolutePath,
    holdConnection,
    internalError,
    listEnvelope,
    parsePage,
    readBody,
    requireRuntime,
    SOURCE_PATHS_BODY_MAX_BYTES,
    type PoolRuntime,
    type ServerEnv,
} from "../http.ts";
import { present } from "../../lib/present.ts";
import { toProjectView } from "./projects.ts";
import { copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts } from "../../modules/staging/link.ts";
import { checkSourcePaths } from "../../modules/staging/rules.ts";
import { copyRefused, MAX_REQUEST_PATHS, probeResult, sourceRefused } from "./sources.ts";
import { sourceWork, type SourceWork } from "../source_queue.ts";

/** How many existence checks of the anchor folders of a page run at one time. */
const DISK_READ_WIDTH = 8;

/**
 * What the analysis routes do beyond SQLite and the disk: the busy gate and the steps of the delete. Tests replace each
 * one. `R` is the runtime handle: the routes only give it, or its pool, to these reads, thus a test gives a small handle.
 */
export type AnalysisRouteOpts<R extends PoolRuntime = HarnessRuntime> = {
    /** Why the work of these analyses holds their workspace folders now. Empty when it does not. */
    readonly busyReasons: (analysisIds: readonly string[], runtime: R | null) => Promise<BusyReason[]>;
    /** The reads of the check that a move keeps the analyses of a project on one file system. */
    readonly joinCheck: JoinCheckOpts;
    /** Move the files of the analysis in the records of the harness to its new project. */
    readonly moveAnalysis: (runtime: R, move: AnalysisProjectMove) => ResultAsync<boolean, AnalysisProjectMoveRefusal>;
    readonly workspaceToRetire: typeof workspaceToRetire;
    /** Drain the in-memory provenance appends into the stored chain. `false` when a record of the analysis still waits in memory. */
    readonly flushProvenance: (analysisId: string) => Promise<boolean>;
    /** Write the signed provenance document to `output`, whose folder must exist. `false` when it is not complete there. */
    readonly exportProvenance: (analysis: Analysis, format: BuiltinProvFormat, output: string) => Promise<boolean>;
    readonly disposeWorkspace: typeof disposeWorkspace;
    /** Reclaim the Postgres footprint of the analysis. */
    readonly purgeAnalysis: (pool: R["pool"], analysisId: string) => ResultAsync<AnalysisPurgeOutcome, PgError>;
    /** The provenance log: whether it takes the erase of the analysis now, and the delete of the SQLite row with its erase. Its child rows cascade. */
    readonly provLog: AnalysisEraser;
    /** Plan the removal of the old text of the deleted analyses from the database files. */
    readonly planTextCleanup: (boot: TextCleanupBoot) => void;
    /** Remove the package farm of the analysis. A failure is swallowed: the orphan-farm reaper of `store reclaim` takes a farm that this misses. */
    readonly removeFarm: (analysisId: string) => Promise<void>;
};

/** The production {@link AnalysisRouteOpts}. */
export const DEFAULT_ANALYSIS_ROUTE_OPTS: AnalysisRouteOpts = {
    busyReasons: (analysisIds, runtime) => workspaceBusyReasons(analysisIds, runtime),
    joinCheck: DEFAULT_JOIN_CHECK_OPTS,
    moveAnalysis: (runtime, move) => runtime.moveAnalysisToProject(move),
    workspaceToRetire,
    flushProvenance: (analysisId) =>
        ResultAsync.fromPromise(flushProvenanceAsync(), (cause) => cause).match(
            () => isProvenanceStored(analysisId),
            (cause) => {
                getLogger("server").error({ err: cause, analysisId }, "the flush of the provenance failed before a delete");
                return false;
            },
        ),
    exportProvenance: (analysis, format, output) =>
        exportAnalysisProvenance(analysis, format, output).match(
            () => true,
            (e) => {
                // The JSON of a log line holds an `Error` only as `err` itself, and a nested one is `{}` there.
                const failure = "error" in e ? e.error : e;
                const cause = "cause" in failure ? failure.cause : failure;
                getLogger("server").warn(
                    { err: cause, analysisId: analysis.id, type: failure.type },
                    "could not export the provenance of an analysis before its delete",
                );
                return false;
            },
        ),
    disposeWorkspace,
    // Through the per-pool memo: the booted pool outlives each delete, and an adapter for each delete would
    // leave handlers on it that nothing takes back off (see `analysisPurgeFor`).
    purgeAnalysis: (pool, analysisId) => analysisPurgeFor(pool).purgeAnalysis(analysisId),
    provLog,
    planTextCleanup,
    removeFarm: async (analysisId) => {
        (await removeAnalysisFarm({ storeRoot: env.packageStoreDir, analysisId })).match(
            () => undefined,
            (e) => getLogger("server").warn({ err: e, analysisId }, "could not remove the farm of a deleted analysis"),
        );
    },
};

/**
 * The reads of the collection routes beyond SQLite: the grouped Postgres reads of the list, the pending asks, the
 * existence checks of the folders, the turn registry of the busy rule, and the file-system check of a
 * creation. Tests replace each one. `R` is the runtime handle.
 */
export type AnalysisListOpts<R extends PoolRuntime = HarnessRuntime> = {
    /** The newest run of each analysis of the page. The error channel means the ledger is unreadable. */
    readonly latestRuns: (pool: R["reads"], analysisIds: string[]) => ResultAsync<LatestRunSummary[], unknown>;
    /** The live durable work of each analysis of the page. The error channel means the ledger is unreadable. */
    readonly liveWork: (pool: R["reads"], analysisIds: string[]) => ResultAsync<Map<string, LiveDurableWork>, unknown>;
    /** Each pending ask of the runtime. It rejects on a failure. */
    readonly pendingAsks: (runtime: R) => Promise<readonly { analysisId: string }[]>;
    /** Whether each path exists, in the order of `paths`, with at most `width` checks in flight. */
    readonly pathsExist: (paths: readonly string[], width: number) => Promise<boolean[]>;
    readonly hasRunningTurn: (analysisId: string) => boolean;
    /** The reads of the check that a creation keeps the analyses of a project on one file system. */
    readonly joinCheck: JoinCheckOpts;
    /** The reads of the copy warning of the sources of a creation. */
    readonly copyProbe: CopyProbeOpts;
    /** The folder where a creation makes the folder of a project that has none. */
    readonly projectsDir: string;
    /** The queues of the sources: a creation with sources queues the pass of each one. */
    readonly work: Pick<SourceWork, "pass">;
};

/** The production {@link AnalysisListOpts}. */
export const DEFAULT_ANALYSIS_LIST_OPTS: AnalysisListOpts = {
    latestRuns: queryLatestRunsByAnalyses,
    liveWork: countLiveDurableWorkByAnalysis,
    pendingAsks: (runtime) => runtime.askGateway.pending(),
    pathsExist: pathsExistAsync,
    hasRunningTurn,
    joinCheck: DEFAULT_JOIN_CHECK_OPTS,
    copyProbe: DEFAULT_COPY_PROBE_OPTS,
    projectsDir: DEFAULT_PROJECTS_DIR,
    work: sourceWork,
};

const sortQuery = z.enum(["activity", "created"] satisfies AnalysisSort[]);

const createBody = z.object({
    name: z.string().optional(),
    folder: absolutePath.optional(),
    project: z.string().optional(),
    sources: z.array(absolutePath).max(MAX_REQUEST_PATHS).optional(),
    copy: z.array(absolutePath).max(MAX_REQUEST_PATHS).optional(),
});

const resolveBody = z.object({
    cwd: absolutePath,
    ref: z.string().min(1).optional(),
    project: z.string().min(1).optional(),
    recover: z.boolean().optional(),
    touch: z.boolean().optional(),
});

const linkProbeBody = z.object({ folder: absolutePath, paths: z.array(absolutePath).min(1).max(MAX_REQUEST_PATHS) });

const patchBody = z.object({
    name: z.string().optional(),
    project: z.string().min(1).optional(),
});

const disposalQuery = z.enum(["keep", "delete"]);
const exportQuery = z.enum(["none", "prov-json", "prov-n"]);
const folderQuery = z.literal("lost").optional();

/**
 * The routes under `/api/v1/analyses` that name no analysis (draft 2.2): the resolve of a folder or a
 * reference, the list, and the create. They read and write SQLite and the disk only.
 *
 * Mount them BEFORE the analysis guard: the guard pattern `/api/v1/analyses/:analysisId/*` also matches
 * `/resolve`, and a handler that answers first ends the chain.
 */
export function analysisCollectionRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: AnalysisListOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    // The recovery of each anchor that a launch starts in the background, or `null` when none runs. One at a time:
    // a second launch during a recovery adds no second walk over the same anchors.
    let recovery: Promise<void> | null = null;

    routes.post("/resolve", async (c) => {
        const body = await readBody(c, resolveBody);
        if (body.isErr()) return body.error;
        const { cwd, ref, project, recover, touch } = body.value;
        const resolved = resolveContext(cwd, { analysis: ref, project }, { touch: touch ?? true }).andThen((ctx) =>
            ctx.kind === "analysis" && ref !== undefined
                ? // The same id-first, newest-first order as the resolve, thus row 0 is the resolved analysis.
                  findAnalysesByRefWithAnchor(ref).map((rows) => toContextView(ctx, rows[0]?.analysis.id === ref ? [] : rows.slice(1)))
                : ok<ResolvedContextView, DbError>(toContextView(ctx, [])),
        );
        const response = await resolved.match(
            (view) => c.json(view),
            (e) => internalError(c, e, "resolve the context"),
        );
        // Recovery only, never creation (no-litter): an anchor whose folder moved under `cwd` heals in place.
        // The resolve above already reconciles the anchor of the marker above `cwd`, which is the one that the
        // launch opens. The recovery of each other anchor can search each known folder and its parents, thus it
        // runs after the answer, and a folder on a hung share never holds the launch.
        if (recover && recovery === null) {
            recovery = recoverAnchors([cwd])
                .match(
                    ({ recovered, unresolved }) => {
                        if (recovered || unresolved) getLogger("anchor").info({ recovered, unresolved }, "recovered anchors after a launch");
                    },
                    (e) => getLogger("anchor").warn({ err: e }, "anchor recovery failed"),
                )
                .finally(() => {
                    recovery = null;
                });
        }
        return response;
    });

    routes.get("/", async (c) => {
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        // An empty value selects the default, the same as an empty `project`.
        const sortValue = c.req.query("sort");
        const sort = sortQuery.safeParse(sortValue === undefined || sortValue === "" ? "created" : sortValue);
        if (!sort.success) {
            return apiError(c, "validation_error", "`sort` must be `activity` or `created`.", { fieldErrors: { sort: ["must be activity or created"] } });
        }
        const projectRef = c.req.query("project");
        const project = projectRef === undefined || projectRef === "" ? ok(null) : findProjectByRef(projectRef);
        if (project.isErr()) return internalError(c, project.error, "resolve the project");
        if (projectRef && project.value === null) return apiError(c, "not_found", `No project found matching "${projectRef}".`);

        const listed = listAnalysisPage({ projectId: project.value?.id ?? null, sort: sort.data, limit: page.perPage, offset: page.page * page.perPage });
        if (listed.isErr()) return internalError(c, listed.error, "list the analyses");
        // One grouped ledger read for the page. A failed read leaves `usage` absent: a list that cannot show
        // figures is far better than no list.
        const ids = listed.value.items.map((item) => item.analysis.id);
        const usage = listUsageTotalsByScope("analysis", ids).unwrapOr(null);
        const summaries = await summarizePage(
            ids,
            boot.runtime(),
            opts,
            listed.value.items.map((item) => item.anchorPath),
        );
        const items = listed.value.items.map((item, index): AnalysisSummary => {
            const totals = usage?.get(item.analysis.id);
            return {
                ...toAnalysisView(item.analysis),
                anchorPath: item.anchorPath,
                usage: totals,
                lastActivityAt: new Date(item.lastActivityAt).toISOString(),
                // `summarizePage` gives one summary for each id, in the order of `ids`.
                ...present(summaries[index], "the summary of an analysis"),
            };
        });
        return c.json(listEnvelope("analyses", items, listed.value.total, page));
    });

    routes.post("/", async (c) => {
        const body = await readBody(c, createBody, { maxBytes: SOURCE_PATHS_BODY_MAX_BYTES });
        if (body.isErr()) return body.error;
        const name = body.value.name === undefined ? ok(undefined) : validName(c, body.value.name);
        if (name.isErr()) return name.error;

        let projectId: string | undefined;
        if (body.value.project !== undefined) {
            const project = findProjectByRef(body.value.project);
            if (project.isErr()) return internalError(c, project.error, "resolve the project");
            if (project.value === null) return apiError(c, "not_found", `No project found matching "${body.value.project}".`);
            projectId = project.value.id;
        }
        const created = await createAnalysis(
            { cwd: body.value.folder, name: name.value, sourcePaths: body.value.sources, projectId, copyPaths: body.value.copy },
            opts.joinCheck,
            opts.copyProbe,
            opts.projectsDir,
        );
        if (created.isErr()) return createRefusal(c, created.error, body.value.project);
        if (created.value.sourceId !== null && created.value.items.length > 0) void opts.work.pass(created.value.sourceId, "add");
        const copyWarning = created.value.copyWarning;
        return (await analysisDetail(created.value.analysis, null, DEFAULT_ANALYSIS_ROUTE_OPTS, { touch: false })).match(
            (detail) =>
                c.json(
                    {
                        ...detail,
                        projectCreated: created.value.projectCreated,
                        sourceId: created.value.sourceId,
                        items: created.value.items,
                        copyWarning: copyWarning ?? undefined,
                    } satisfies CreateAnalysisResponse,
                    201,
                ),
            (e) => internalError(c, e, "read the new analysis"),
        );
    });

    // Before a create with sources: will staging copy them? The source rules come first, and the probe reads only the
    // `stat` of each path.
    routes.post("/link-probe", async (c) => {
        const body = await readBody(c, linkProbeBody, { maxBytes: SOURCE_PATHS_BODY_MAX_BYTES });
        if (body.isErr()) return body.error;
        const checked = await checkSourcePaths(body.value.paths, null);
        if (checked.isErr()) return sourceRefused(c, checked.error.path, checked.error.rule);
        const copyWarning = await copyWarningOf(
            checked.value.map((source) => source.path),
            opts.copyProbe,
        );
        return c.json(probeResult(copyWarning));
    });

    return routes;
}

/** The fields of {@link AnalysisSummary} that come from the disk, the runtime, and the busy rule. */
type PageSummary = Pick<AnalysisSummary, "folderPresent" | "latestRun" | "pendingAsks" | "busy">;

/** One read of the runtime, as a value: the rows, or `null` for a read that failed. The failure goes to the log. */
function settled<T>(read: () => ResultAsync<T, unknown>, what: string): Promise<T | null> {
    return read().match(
        (value) => value,
        (cause) => {
            getLogger("server").warn({ err: cause }, `could not read ${what} for the list of analyses`);
            return null;
        },
    );
}

/**
 * The summary of each analysis of a page, in the order of `ids`. The runtime reads are one grouped statement
 * each, thus their count does not depend on the page size. Until the runtime is ready, the runtime fields are
 * `null` and the busy rule keeps the facts that the server knows without it. A read that fails leaves its field
 * `null` on each item, and the busy rule reads that state as unreadable, as the busy gate of `GET {A}` does.
 */
async function summarizePage<R extends PoolRuntime>(
    ids: string[],
    runtime: R | null,
    opts: AnalysisListOpts<R>,
    anchorPaths: readonly (string | null)[],
): Promise<PageSummary[]> {
    // The folders and the runtime reads start together.
    const folderRead = existenceOf(anchorPaths, opts);
    const reads =
        runtime === null
            ? null
            : await Promise.all([
                  settled(() => opts.latestRuns(runtime.reads, ids), "the newest runs"),
                  settled(() => opts.liveWork(runtime.reads, ids), "the live durable work"),
                  settled(() => ResultAsync.fromPromise(opts.pendingAsks(runtime), (cause) => cause), "the pending asks"),
              ]);
    const folderPresent = await folderRead;

    const [runs, live, asks] = reads ?? [null, null, null];
    const runOf = new Map(runs?.map((run) => [run.analysisId, run]));
    const asksOf = new Map<string, number>();
    for (const ask of asks ?? []) asksOf.set(ask.analysisId, (asksOf.get(ask.analysisId) ?? 0) + 1);

    return ids.map((id, index): PageSummary => {
        const run = runOf.get(id);
        const facts: BusyFacts = {
            turn: opts.hasRunningTurn(id) || (live?.get(id)?.turns ?? 0) > 0,
            liveRuns: runtime === null ? "unknown" : live === null ? "unreadable" : (live.get(id)?.runs ?? 0),
        };
        return {
            // `existenceOf` gives one boolean for each anchor path, in the order of `ids`.
            folderPresent: present(folderPresent[index], "the folder state of an analysis"),
            latestRun: run === undefined ? null : toLatestRun(run),
            pendingAsks: asks === null ? null : (asksOf.get(id) ?? 0),
            busy: busyReasonsOf(facts),
        };
    });
}

/** Whether the anchor folder of each analysis exists, with a bounded width. A `null` path reads as absent. */
async function existenceOf(anchorPaths: readonly (string | null)[], opts: Pick<AnalysisListOpts, "pathsExist">): Promise<boolean[]> {
    const paths = anchorPaths.filter((path) => path !== null);
    const exists = await opts.pathsExist(paths, DISK_READ_WIDTH);
    let next = 0;
    // `pathsExist` gives one boolean for each path that it got, in order, and `next` walks the non-null paths.
    return anchorPaths.map((path) => path !== null && present(exists[next++], "the existence of an anchor path"));
}

function toLatestRun(run: LatestRunSummary): AnalysisLatestRun {
    return {
        runId: run.runId,
        status: run.status,
        planTitle: run.planTitle,
        doneSteps: run.doneSteps,
        totalSteps: run.totalSteps,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
    };
}

/**
 * The routes under `/api/v1/analyses/:analysisId` (draft 2.2): one analysis, its workspace folder, and its
 * inputs. Mount them AFTER the analysis guard, which gives 404 for an unknown id and takes the instance lock.
 */
export function analysisRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: AnalysisRouteOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    // A GET is the open of the analysis, as the launch of a chat was: it records the sighting of the folder
    // and heals a moved one. The search for a moved folder starts in the folder of the client, the `cwd` query.
    // `touch=false` heals with no sighting: the poll of a chat reads the analysis at each tick, and a sighting
    // is a write of the anchor row.
    routes.get("/", async (c) => {
        const cwd = c.req.query("cwd");
        if (cwd !== undefined && !isAbsolute(cwd)) {
            return apiError(c, "validation_error", "`cwd` must be an absolute path.", { fieldErrors: { cwd: ["The path must be absolute."] } });
        }
        const touch = c.req.query("touch");
        if (touch !== undefined && touch !== "true" && touch !== "false") {
            return apiError(c, "validation_error", "`touch` must be `true` or `false`.", { fieldErrors: { touch: ["must be true or false"] } });
        }
        const analysis = loadAnalysis(c);
        if (analysis.isErr()) return analysis.error;
        return (
            await analysisDetail(analysis.value, boot.runtime(), opts, { touch: touch !== "false", searchRoots: cwd === undefined ? undefined : [cwd] })
        ).match(
            (detail) => c.json(detail),
            (e) => internalError(c, e, "read the analysis"),
        );
    });

    routes.patch("/", async (c) => {
        const body = await readBody(c, patchBody);
        if (body.isErr()) return body.error;
        const analysis = loadAnalysis(c);
        if (analysis.isErr()) return analysis.error;
        const a = analysis.value;

        // Each part is validated before the first write, thus a refused part changes nothing.
        let target: string | undefined;
        if (body.value.project !== undefined) {
            const project = findProjectByRef(body.value.project);
            if (project.isErr()) return internalError(c, project.error, "resolve the project");
            if (project.value === null) return apiError(c, "not_found", `No project found matching "${body.value.project}".`);
            target = project.value.id;
        }
        let name: Str256 | undefined;
        if (body.value.name !== undefined) {
            const valid = validName(c, body.value.name);
            if (valid.isErr()) return valid.error;
            name = valid.value;
        }

        if (target !== undefined) {
            const refused = await moveAnalysis(c, a, target, boot.runtime(), opts);
            if (refused !== null) return refused;
        }
        // A rename changes only the name: the slug keys the workspace folder, which stays where the creation put it.
        if (name !== undefined) {
            const renamed = renameAnalysis(a.id, name);
            if (renamed.isErr()) return internalError(c, renamed.error, "rename the analysis");
        }

        const after = getAnalysis(a.id);
        if (after.isErr()) return internalError(c, after.error, "read the analysis");
        if (after.value === null) return apiError(c, "not_found", "Analysis not found.");
        return (await analysisDetail(after.value, boot.runtime(), opts, { touch: false })).match(
            (detail) => c.json(detail satisfies UpdateAnalysisResponse),
            (e) => internalError(c, e, "read the analysis"),
        );
    });

    routes.delete("/", requireRuntime(boot), async (c) => {
        holdConnection(c);
        const disposalMode = disposalQuery.safeParse(c.req.query("workspace") ?? "keep");
        const exportFormat = exportQuery.safeParse(c.req.query("export") ?? "none");
        const folder = folderQuery.safeParse(c.req.query("folder"));
        if (!disposalMode.success || !exportFormat.success || !folder.success) {
            return apiError(c, "validation_error", "`workspace` is keep or delete, `export` is none, prov-json, or prov-n, and `folder` is lost or absent.");
        }
        const analysis = loadAnalysis(c);
        if (analysis.isErr()) return analysis.error;
        // The lock of the project holds for the whole delete: a sandbox of each analysis of the project can mount the
        // workspace folder that the delete retires, thus no work of the project starts until the folder is gone.
        const held = await lockProjectOfAnalysis(analysis.value.id);
        if (held.isErr()) return internalError(c, held.error, "lock the project of the analysis");
        if (held.value === null) return apiError(c, "not_found", "Analysis not found.");
        try {
            const members = listAnalysesByProject(held.value.projectId);
            if (members.isErr()) return internalError(c, members.error, "read the analyses of the project");
            const busy = await opts.busyReasons(
                members.value.map((member) => member.id),
                c.get("runtime"),
            );
            const [firstBusy] = busy;
            if (firstBusy !== undefined) {
                return apiError(c, "busy", `Cannot delete while ${describeBusyReason(firstBusy)} in the project of the analysis.`, { reasons: busy });
            }
            const asked = { mode: disposalMode.data, exportFormat: exportFormat.data, isFolderLost: folder.data === "lost" };
            const answer = await deleteLadder(c, analysis.value, asked, c.get("runtime"), opts);
            // For each answer, because a delete that failed after its commit left old text too.
            opts.planTextCleanup(boot);
            return answer;
        } finally {
            held.value.release();
        }
    });

    routes.post("/output-dir", async (c) => {
        const analysis = loadAnalysis(c);
        if (analysis.isErr()) return analysis.error;
        return await locateOrEnsureOutputDir(analysis.value).match(
            (path) => c.json({ path } satisfies OutputDirView),
            (e) => (e.type === "workspace_unavailable" ? apiError(c, "conflict", e.message) : internalError(c, e, "make the workspace folder")),
        );
    });

    return routes;
}

/** The wire form of an analysis row. */
function toAnalysisView(a: Analysis): AnalysisView {
    return {
        id: a.id,
        createdAt: new Date(a.createdAt).toISOString(),
        updatedAt: new Date(a.updatedAt).toISOString(),
        name: a.name,
        slug: a.slug,
        anchorId: a.anchorId,
        projectId: a.projectId,
    };
}

/** The wire form of a resolved context, with each candidate list capped at the newest {@link MAX_PER_PAGE}. */
function toContextView(ctx: ResolvedContext, others: { analysis: Analysis; anchorPath: string | null }[]): ResolvedContextView {
    const describe = describeContext(ctx);
    const views = (analyses: Analysis[]): AnalysisView[] => analyses.slice(0, MAX_PER_PAGE).map(toAnalysisView);
    switch (ctx.kind) {
        case "analysis":
            return {
                kind: "analysis",
                describe,
                analysis: toAnalysisView(ctx.analysis),
                anchorPath: ctx.anchorPath,
                others: others.slice(0, MAX_PER_PAGE).map((o) => ({ ...toAnalysisView(o.analysis), anchorPath: o.anchorPath })),
            };
        case "anchor":
            return { kind: "anchor", describe, anchorPath: ctx.anchorPath, analyses: views(ctx.analyses) };
        case "pick":
            return { kind: "pick", describe, analyses: views(ctx.analyses) };
        case "copy":
            return { kind: "copy", describe, cwd: ctx.cwd, dir: ctx.dir, original: ctx.original };
        case "unverified":
            return { kind: "unverified", describe, cwd: ctx.cwd, dir: ctx.dir, original: ctx.original };
        case "empty":
            return { kind: "empty", describe, cwd: ctx.cwd };
        default: {
            const exhaustive: never = ctx;
            throw new Error(`unhandled context kind: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The analysis of the path. The guard already gave 404 for an unknown id; a delete between the two gives 404 here. */
function loadAnalysis(c: Context): Result<Analysis, Response> {
    const found = getAnalysis(c.req.param("analysisId") ?? "");
    if (found.isErr()) return err(internalError(c, found.error, "read the analysis"));
    if (found.value === null) return err(apiError(c, "not_found", "Analysis not found."));
    return ok(found.value);
}

/** A name of 1 to 256 code points, trimmed, or the 400 `validation_error` response. */
function validName(c: Context, raw: string): Result<Str256, Response> {
    return str256(raw).mapErr((e) => {
        const reason = e === "empty" ? "must not be blank" : "must be at most 256 characters";
        return apiError(c, "validation_error", `Invalid analysis name: ${reason}.`, { fieldErrors: { name: [reason] } });
    });
}

/**
 * Move an analysis into the project `target` under the locks of its project and of `target`, or give the refusal:
 * 409 `busy` while the analysis has work, 409 `other_file_system` when `target` holds an analysis on another file
 * system, and 404 for an analysis or a project that a concurrent delete removed. `null` when the analysis is in
 * `target` after the call.
 */
async function moveAnalysis<R extends PoolRuntime>(
    c: Context,
    analysis: Analysis,
    target: string,
    runtime: R | null,
    opts: AnalysisRouteOpts<R>,
): Promise<Response | null> {
    const held = await lockProjectOfAnalysis(analysis.id, target);
    if (held.isErr()) return internalError(c, held.error, "lock the project of the analysis");
    if (held.value === null) return apiError(c, "not_found", "Analysis not found.");
    try {
        if (held.value.projectId !== target) {
            const busy = await opts.busyReasons([analysis.id], runtime);
            const [firstBusy] = busy;
            if (firstBusy !== undefined) return apiError(c, "busy", `Cannot move the analysis while ${describeBusyReason(firstBusy)}.`, { reasons: busy });
            const anchor = getAnchor(analysis.anchorId);
            if (anchor.isErr()) return internalError(c, anchor.error, "read the folder of the analysis");
            if (anchor.value !== null) {
                const other = await folderOnOtherFileSystem(target, anchor.value.cachedPath, opts.joinCheck);
                if (other.isErr()) return internalError(c, other.error, "read the folders of the project");
                if (other.value !== null) return otherFileSystem(c, other.value);
            }
            const updated = updateAnalysisProject(analysis.id, target);
            if (updated.isErr()) return internalError(c, updated.error, "set the project of the analysis");
            if (updated.value === null) return apiError(c, "not_found", "Project not found.");
            if (updated.value === 0) return apiError(c, "not_found", "Analysis not found.");
        } else if (runtime === null || (await opts.busyReasons([analysis.id], runtime)).length > 0) {
            // A move into its own project only moves the index again. The open of the work of a busy analysis moved
            // its index, and a move now can deadlock with the index writes of that work.
            return null;
        }
        // The locks still hold, thus no turn of the analysis opens on the index of the old project. A move into the
        // project that the analysis has already moves the index again, thus it repairs a move that failed. With no
        // runtime, or after a failed move, the harness moves the index at the next turn open or plan approval.
        if (runtime !== null) {
            const moved = await opts.moveAnalysis(runtime, { analysisId: analysis.id, projectId: target });
            if (moved.isErr())
                getLogger("server").warn(
                    { err: moved.error, analysisId: analysis.id },
                    "the files of a moved analysis keep their old project until its next turn",
                );
            else if (moved.value) getLogger("server").info({ analysisId: analysis.id, projectId: target }, "moved the files of an analysis to its project");
        }
        return null;
    } finally {
        held.value.release();
    }
}

function otherFileSystem(c: Context, folder: string): Response {
    return apiError(
        c,
        "other_file_system",
        `The project holds an analysis in ${folder}, which is on another file system. The analyses of a project must be on one file system. Name another project.`,
        { folder },
    );
}

/** The response of a creation that wrote no analysis. `projectRef` is the project that the request named. */
function createRefusal(c: Context, e: CreateAnalysisError, projectRef: string | undefined): Response {
    switch (e.type) {
        case "workspace_unavailable":
            return apiError(c, "validation_error", e.message, { fieldErrors: { folder: [e.message] } });
        case "source_refused":
            return sourceRefused(c, e.path, e.rule);
        case "project_gone":
            return apiError(c, "not_found", `No project found matching "${projectRef ?? ""}".`);
        case "project_has_folder":
            return apiError(c, "conflict", "The folder of the project changed during the creation. Create the analysis again.");
        case "other_file_system":
            return otherFileSystem(c, e.folder);
        case "copy_unconsented":
            return copyRefused(c, e.copyWarning);
        default:
            return internalError(c, e, "create an analysis");
    }
}

/**
 * One analysis with its scope. `touch` records a sighting of the anchor folder, as the open of an analysis
 * does. `searchRoots` are the folders where the search for a moved anchor folder starts.
 */
async function analysisDetail<R extends PoolRuntime>(
    analysis: Analysis,
    runtime: R | null,
    opts: AnalysisRouteOpts<R>,
    resolve: { touch: boolean; searchRoots?: string[] },
): Promise<Result<AnalysisDetail, DbError>> {
    const anchor = await resolveAnchor(analysis.anchorId, resolve);
    if (anchor.isErr()) return err(anchor.error);
    const project = findProjectByRef(analysis.projectId);
    if (project.isErr()) return err(project.error);
    // The foreign key of `analyses.project_id` refuses the delete of a project with an analysis, thus the row exists.
    const projectView = toProjectView(present(project.value, "the project of an analysis"));
    const source = getProjectSource(analysis.projectId);
    if (source.isErr()) return err(source.error);
    const outputDir = await resolveOutputDir(analysis).unwrapOr(null);
    const busy = await opts.busyReasons([analysis.id], runtime);
    const resolved = anchor.value;
    return ok({
        ...toAnalysisView(analysis),
        project: projectView,
        anchor:
            resolved === null
                ? null
                : { id: resolved.anchor.id, path: resolved.path, cachedPath: resolved.anchor.cachedPath, markerWritten: resolved.anchor.markerWritten },
        outputDir,
        itemCount: source.value?.itemCount ?? 0,
        busy,
    });
}

/** The export of an analysis whose folder is lost. A file name has a limit of 255 bytes, and a slug can be almost that long. */
function lostExportPath(a: Analysis): string {
    return join(env.dataDir, "deleted-analyses", `${a.slug.slice(0, 80)}-${a.id}.json`);
}

/** Write the entries of `dir`, and its own entry, to the disk. */
function isFolderSynced(dir: string, analysisId: string): boolean {
    return [dir, dirname(dir)].every((folder) =>
        syncFolderResult(folder, "sync the folder of an export").match(
            () => true,
            ({ cause }) => {
                getLogger("server").warn({ err: cause, folder, analysisId }, "the folder of an export did not sync");
                return false;
            },
        ),
    );
}

/**
 * Delete an analysis: export its provenance, retire its workspace folder, reclaim its Postgres footprint,
 * and only then delete the row. Each step sits where its failure leaves the delete RETRYABLE instead of
 * half-done, and the order is what makes that true:
 *
 * - The SQLite row dies LAST because it holds the only copy of the analysis id, and the purge needs that
 *   id. A row deleted first strands the whole Postgres footprint beyond the reach of any retry, while it
 *   reports success.
 * - The purge follows the disposal because the folder move is the step that realistically fails
 *   (permissions, an open handle), so a failure there touches no store at all. It runs for both modes:
 *   the mode governs the folder, while Postgres holds the same class of state the row does.
 * - The export precedes the disposal because it writes into the LIVE workspace folder. After a disposal
 *   that path is gone, and an export would make `analyses/<slug>/` again with a single file in it. For the
 *   same reason it runs only when the folder already exists: a delete must not make anything.
 * - The flush precedes the export because the serializer reads the stored chain, not the memory of the
 *   recorder, and a delete right after work in the analysis is when the tail is still unwritten.
 *
 * The row goes together with the entries of the analysis in the provenance log. A log that cannot take that erase refuses the
 * delete before any step runs, because the steps before the last one cannot go back.
 *
 * A folder that cannot be reached refuses the delete before any step runs. Only the answer of the disk that the folder is
 * not there, or the word of the person that it is lost (`isFolderLost`), lets the row go without a disposal. That word holds
 * for a folder that cannot be reached only: the person was told that its files stay, thus a folder that came back refuses. The
 * delete of a lost folder always writes a signed PROV-JSON export, to the data folder of the CLI.
 *
 * A damaged signing key refuses a delete that must export, before any step runs. The row holds the only copy
 * of the signed history, and no signed export can leave with that key: the person repairs the key, or
 * deletes the files too. The second way is only for an analysis with no entry in the provenance log. For the same reason, a
 * record that is only in memory, and each other failure of the export, refuse it.
 *
 * A delete with the files steps over a failed flush or export. A failed disposal or purge stops with the row intact, and the message says that nothing
 * was lost, because a new delete archives an already-moved folder as `absent` and the purge is idempotent.
 */
async function deleteLadder<R extends PoolRuntime>(
    c: Context,
    a: Analysis,
    { mode, exportFormat, isFolderLost }: { mode: "keep" | "delete"; exportFormat: "none" | "prov-json" | "prov-n"; isFolderLost: boolean },
    runtime: R,
    opts: AnalysisRouteOpts<R>,
): Promise<Response> {
    let exportOutcome: DeleteExportOutcome = "none";
    let exportPath: string | undefined;
    const unreachable = (message: string): Response => apiError(c, "conflict", message, { reason: "folder_unreachable" } satisfies DeleteConflict);
    const found = await opts.workspaceToRetire(a);
    if (found.isErr()) {
        const e = found.error;
        if (e.type !== "workspace_unavailable") return internalError(c, e, "look for the workspace folder");
        if (!isFolderLost) return unreachable(e.message);
    } else if (isFolderLost && found.value !== null) {
        return apiError(
            c,
            "conflict",
            "The folder of this analysis can be reached again. Nothing was deleted. Delete the analysis again to decide about its files.",
        );
    }
    const workspace = found.unwrapOr(null);
    const erasable = await opts.provLog.checkErase(a.id);
    if (erasable.isErr())
        return apiError(c, "conflict", `The analysis was NOT deleted, because the provenance log cannot erase its entries now. ${eraseReason(erasable.error)}`);
    // With `delete`, the person gave the history up with the files, thus a failed export does not stop the delete.
    const mustExport = mode === "keep";
    if (isFolderLost || (mustExport && exportFormat !== "none" && workspace !== null)) {
        const key = await loadPublicKey();
        if (mustExport && key.isErr()) {
            return apiError(
                c,
                "conflict",
                `The analysis was NOT deleted, because its provenance cannot be exported. ${damagedKeyMessage(key.error)} To delete the analysis anyway, delete its files too.`,
            );
        }
        const format = isFolderLost || exportFormat === "prov-json" ? "json" : "provn";
        const notExported = (): Response =>
            apiError(
                c,
                "conflict",
                `The analysis was NOT deleted, because its provenance could not be exported. The log of inflexa has the reason. ${format === "provn" ? "Try again with a PROV-JSON export, which holds each value." : "Try again."} To delete the analysis anyway, delete its files too.`,
            );
        const flushed = await opts.flushProvenance(a.id);
        if (mustExport && !flushed) return notExported();
        const output = workspace === null ? lostExportPath(a) : join(workspace.root, `provenance.${format}`);
        const folder = isFolderLost ? await mkdirResultAsync(dirname(output), "make the folder of the exports", 0o700) : ok(undefined);
        if (folder.isErr()) getLogger("server").warn({ err: folder.error.cause, analysisId: a.id }, "could not make the folder of the exports");
        // Only the data folder gets the full flush: it stops the event loop, and the folder of a person can be on a slow drive or on one that refuses it.
        const isExported = folder.isOk() && (await opts.exportProvenance(a, format, output)) && (!isFolderLost || isFolderSynced(dirname(output), a.id));
        if (mustExport && !isExported) return notExported();
        exportOutcome = !isExported ? "failed" : flushed ? "written" : "written_unflushed";
        if (isFolderLost && isExported) exportPath = output;
    }

    const disposed = isFolderLost
        ? ok<WorkspaceDisposalView, DbError>({ kind: "left" })
        : await opts.disposeWorkspace(a, workspace, mode === "keep" ? "archive" : "delete");
    if (disposed.isErr()) {
        const e = disposed.error;
        getLogger("server").error({ err: e, analysisId: a.id }, "could not retire the workspace folder");
        return apiError(c, "internal_error", `Could not retire the workspace folder (${e.type}) — the analysis was NOT deleted, so nothing was lost.`);
    }
    const fate = disposed.value;
    // A new try finds no folder at the live location, thus this delete is the last one that knows the archive path.
    const kept = fate.kind === "archived" ? ` Its files are already at ${fate.path}.` : "";
    const history = exportPath === undefined ? "" : ` Its provenance is at ${exportPath}.`;

    const purged = await opts.purgeAnalysis(runtime.pool, a.id);
    if (purged.isErr()) {
        getLogger("server").error({ err: purged.error, analysisId: a.id }, "could not purge the analysis");
        return apiError(
            c,
            "internal_error",
            `Could not reclaim this analysis's stored conversations and run history (${purged.error.type} at ${purged.error.op}) — the analysis was NOT deleted, so nothing was lost.${kept}${history} Try the delete again.`,
        );
    }

    const deleted = await opts.provLog.deleteAnalysis(a.id);
    if (deleted.isErr()) {
        const reason = eraseReason(deleted.error);
        getLogger("server").error({ err: deleted.error, reason, analysisId: a.id }, "could not delete the analysis row");
        return apiError(c, "internal_error", `Workspace and stored data were retired.${kept}${history} The last step of the delete failed: ${reason}`);
    }
    if (deleted.value === "absent") return apiError(c, "not_found", "Analysis not found.");

    // The farm dies with its analysis. The busy gate already showed that no live work holds it.
    void opts.removeFarm(a.id);
    // No later request can name the analysis, thus its lock goes now, not at exit.
    releaseInstanceLock(a.id);
    if (deleted.value !== "deleted") {
        const { unflushed } = deleted.value;
        getLogger("server").error({ reason: unflushed, analysisId: a.id }, "the delete of the analysis is not flushed to the disk");
        return apiError(c, "internal_error", `The analysis is deleted.${kept}${history} A loss of power can bring it back, because ${unflushed}`);
    }
    return c.json({ deleted: true, workspace: fate, export: exportOutcome, exportPath } satisfies DeleteAnalysisResponse);
}
