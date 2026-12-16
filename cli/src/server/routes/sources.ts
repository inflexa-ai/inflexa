import type { DbError as HarnessDbError } from "@inflexa-ai/harness/lib/db-result.js";
import { MAX_MOUNTED_SOURCES } from "@inflexa-ai/harness/sandbox/mount-plan.js";
import { readBoundedSourceProfiles, type BoundedSourceProfile } from "@inflexa-ai/harness/state/source-profiles.js";
import { Hono, type Context } from "hono";
import { err, ok, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { CloneProbeResult } from "../../api/analyses.ts";
import { describeBusyReason, type BusyReason } from "../../api/analyses.ts";
import {
    describeSourceRule,
    SIZE_ALERT_BYTES,
    UNREACHABLE_REASONS,
    type AttachSourcesResponse,
    type DetachSourceResponse,
    type PassReport,
    type SourceDetail,
    type SourceList,
    type SourceProfileView,
    type SourceStateView,
    type SourceView,
} from "../../api/sources.ts";
import { attachSources, detachSource, type TooManySources } from "../../db/primary_mutation.ts";
import {
    getProjectSource,
    getProjectWithCount,
    getSourceReport,
    listAnalysesByProject,
    listSourcesOfProject,
    listUsageTotalsByScope,
    type LlmUsageTotals,
    type SourcePageItem,
} from "../../db/primary_query.ts";
import { getLogger } from "../../lib/log.ts";
import { farmIdOf } from "../../modules/harness/runtime.ts";
import { lockProjects, SOURCE_CHANNEL } from "../../modules/project/project.ts";
import { copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts } from "../../modules/staging/clone.ts";
import type { PassProgress } from "../../modules/staging/pass.ts";
import { checkSourcePaths, readProtectedFolders, stringRuleOf, type ProtectedFolders } from "../../modules/staging/rules.ts";
import { isMember } from "../../lib/types.ts";
import { SOURCE_RULES, type SourceRule } from "../../types/source.ts";
import type { ServerBoot } from "../boot.ts";
import { workspaceBusyReasons } from "../busy_gate.ts";
import { DEFAULT_SANDBOX_GATE_OPTS, sandboxRefusal } from "../sandbox_gate.ts";
import { sourceWork, type SourceWork } from "../source_queue.ts";
import {
    absolutePath,
    apiError,
    internalError,
    listEnvelope,
    parsePage,
    readBody,
    requireRuntime,
    SOURCE_PATHS_BODY_MAX_BYTES,
    type PoolRuntime,
    type ServerEnv,
} from "../http.ts";

/** The counts of a report of a pass. The pass owns the names. */
const countsSchema = z.record(z.string(), z.number());

/**
 * The report of a pass, as the pass writes it. A count or a path of a reason that this build does not name, from
 * another build of the data root, stays. A report of another shape gives no report.
 */
const reportSchema = z.object({
    cause: z.enum(["attach", "refresh", "chat_open"]),
    endedAt: z.string(),
    unreachable: z.enum(UNREACHABLE_REASONS).nullable(),
    counts: z.object({ files: z.number(), staged: z.number(), unchanged: z.number(), removed: z.number(), kept: z.number() }).catchall(z.number()),
    paths: z.record(z.string(), z.array(z.string())),
}) satisfies z.ZodType<PassReport>;

/**
 * The most paths of one request. A project holds at most 64 sources, and the bound keeps the work of the rules of
 * one request small: each path costs a `realpath` and a `stat` of each folder above it.
 */
export const MAX_REQUEST_PATHS = 1000;

const pathsBody = z.object({ paths: z.array(absolutePath).min(1).max(MAX_REQUEST_PATHS) });

/** What the routes of the sources read beyond SQLite. Tests replace each one. */
export type SourceRouteOpts<R extends PoolRuntime> = {
    /** Why the work of these analyses holds the mounts of their project now. Empty when it does not. */
    readonly busyReasons: (analysisIds: readonly string[], runtime: R | null) => Promise<BusyReason[]>;
    readonly copyProbe: CopyProbeOpts;
    /** The queues of the sources: the passes, the cleanups, the progress of a pass, and the work that waits. */
    readonly work: Pick<SourceWork, "pass" | "remove" | "progress" | "pending">;
    /** The profiles of the sources in the ledger of the harness, in one read for a page. */
    readonly profiles: (runtime: R, sourceIds: readonly string[]) => ResultAsync<BoundedSourceProfile[], HarnessDbError>;
    /** Why the sandbox of the profile of a source cannot start now, or `null`. The gate of an act of a person. */
    readonly sandboxRefusal: (sourceId: string) => Promise<string | null>;
};

/** The production {@link SourceRouteOpts}. */
export const DEFAULT_SOURCE_ROUTE_OPTS: SourceRouteOpts<PoolRuntime> = {
    busyReasons: (analysisIds, runtime) => workspaceBusyReasons(analysisIds, runtime),
    copyProbe: DEFAULT_COPY_PROBE_OPTS,
    work: sourceWork,
    // No full result: the view gives the state of a profile, not its result.
    profiles: (runtime, sourceIds) => readBoundedSourceProfiles(runtime.pool, sourceIds, 0),
    sandboxRefusal: (sourceId) => sandboxRefusal(farmIdOf({ resourceType: "source", resourceId: sourceId }), DEFAULT_SANDBOX_GATE_OPTS),
};

/**
 * The routes under `/api/v1/projects/:projectId/sources` (project-sources, "The routes and the commands of the
 * sources"): the list, the view of one source, the attach, the refresh, the detach, and the clone probe. The attach
 * and the probe apply the source rules first. An attach and a refresh queue a pass of the source. The detach holds
 * the lock of the project and waits for no live work of it, because a sandbox of that work mounts the root of the
 * source, and it queues the cleanup of a source that no project holds after it.
 */
export function sourceRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: SourceRouteOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    routes.get("/", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const projectId = project.value;
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const listed = listSourcesOfProject(projectId, SOURCE_CHANNEL, { limit: page.perPage, offset: page.page * page.perPage });
        if (listed.isErr()) return internalError(c, listed.error, "list the sources");
        const views = await sourceViews(listed.value.items, boot.runtime(), opts);
        return c.json({ ...listEnvelope("sources", views, listed.value.total, page), mountLimit: MAX_MOUNTED_SOURCES } satisfies SourceList);
    });

    routes.post("/clone-probe", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const body = await readBody(c, pathsBody, { maxBytes: SOURCE_PATHS_BODY_MAX_BYTES });
        if (body.isErr()) return body.error;
        const checked = await checkSourcePaths(body.value.paths, null);
        if (checked.isErr()) return sourceRefused(c, checked.error.path, checked.error.rule);
        const copyWarning = await copyWarningOf(
            checked.value.map((source) => source.path),
            opts.copyProbe,
        );
        return c.json({ copyWarning } satisfies CloneProbeResult);
    });

    routes.post("/", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const projectId = project.value;
        const body = await readBody(c, pathsBody, { maxBytes: SOURCE_PATHS_BODY_MAX_BYTES });
        if (body.isErr()) return body.error;
        const checked = await checkSourcePaths(body.value.paths, null);
        if (checked.isErr()) return sourceRefused(c, checked.error.path, checked.error.rule);
        const attached = attachSources(projectId, checked.value);
        if (attached.isErr()) {
            const e = attached.error;
            // The links of a project row that is gone fail their foreign key, and the transaction writes no source.
            if (e.type === "constraint_violation" && e.constraint === "foreign_key") return apiError(c, "not_found", "Project not found.");
            return internalError(c, e, "attach the sources");
        }
        if (attached.value.type === "too_many_sources") return tooManySources(c, attached.value);
        const sources = attached.value.sources;
        // The pass waits in the queue of the source for the runtime, thus an attach before the boot stages later.
        for (const source of sources) void opts.work.pass(source.id, "attach");
        const copyWarning = await copyWarningOf(
            sources.map((source) => source.path),
            opts.copyProbe,
        );
        return c.json({ attached: sources, copyWarning: copyWarning ?? undefined } satisfies AttachSourcesResponse, 201);
    });

    routes.get("/:sourceId", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        return sourceDetail(c, project.value, c.req.param("sourceId"), boot.runtime(), opts);
    });

    // A refresh waits for its pass, and the pass needs the Postgres of the runtime. A pass that leaves the profile
    // pending asks the sandbox gate of a person: a refusal is the 409 with its line, and the trigger waits for the
    // sandbox in the queue of the source.
    routes.post("/:sourceId/refresh", requireRuntime(boot), async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const sourceId = c.req.param("sourceId");
        const held = getProjectSource(project.value, sourceId, SOURCE_CHANNEL);
        if (held.isErr()) return internalError(c, held.error, "read the source");
        if (held.value === null) return apiError(c, "not_found", "Source not found.");
        const passed = await opts.work.pass(sourceId, "refresh");
        if (passed.isErr()) return internalError(c, passed.error, "refresh the source");
        if (passed.value.kind === "passed" && passed.value.pending) {
            const refusal = await opts.sandboxRefusal(sourceId);
            if (refusal !== null) return apiError(c, "conflict", refusal);
        }
        return sourceDetail(c, project.value, sourceId, c.get("runtime"), opts);
    });

    routes.delete("/:sourceId", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const projectId = project.value;
        const sourceId = c.req.param("sourceId");
        const release = await lockProjects([projectId]);
        try {
            const members = listAnalysesByProject(projectId);
            if (members.isErr()) return internalError(c, members.error, "read the analyses of the project");
            const busy = await opts.busyReasons(
                members.value.map((member) => member.id),
                boot.runtime(),
            );
            const [firstBusy] = busy;
            if (firstBusy !== undefined) {
                return apiError(c, "busy", `Cannot detach a source while ${describeBusyReason(firstBusy)} in the project.`, { reasons: busy });
            }
            const detached = detachSource(projectId, sourceId);
            if (detached.isErr()) return internalError(c, detached.error, "detach the source");
            if (detached.value === null) return apiError(c, "not_found", "Source not found.");
            const deleted = detached.value.deletedSourceId;
            if (deleted !== null) void opts.work.remove(deleted);
            return c.json({ detached: true } satisfies DetachSourceResponse);
        } finally {
            release();
        }
    });

    return routes;
}

/** The id of the project of the route, which names it by id or by name, or the 404 of a project that is gone. */
function projectOfRoute(c: Context): Result<string, Response> {
    const found = getProjectWithCount(c.req.param("projectId") ?? "");
    if (found.isErr()) return err(internalError(c, found.error, "read the project"));
    return found.value === null ? err(apiError(c, "not_found", "Project not found.")) : ok(found.value.project.id);
}

/** The 400 of a path that a source rule refused. */
export function sourceRefused(c: Context, path: string, rule: SourceRule): Response {
    return apiError(c, "validation_error", `${path}: ${describeSourceRule(rule)}`, { path, rule });
}

/** The 409 of an attach that would pass the limit of sources of a project: the counts, and the folder in place of the files. */
export function tooManySources(c: Context, e: TooManySources): Response {
    return apiError(
        c,
        "too_many_sources",
        `A project can hold at most ${MAX_MOUNTED_SOURCES} sources, and this one would hold ${e.current + e.requested}. Name the folder that holds the files instead.`,
        { current: e.current, requested: e.requested },
    );
}

/** The view of one source of the project with the whole report of its last pass, or the 404 of a source that the project does not hold. */
async function sourceDetail<R extends PoolRuntime>(
    c: Context,
    projectId: string,
    sourceId: string,
    runtime: R | null,
    opts: SourceRouteOpts<R>,
): Promise<Response> {
    const found = getProjectSource(projectId, sourceId, SOURCE_CHANNEL);
    if (found.isErr()) return internalError(c, found.error, "read the source");
    if (found.value === null) return apiError(c, "not_found", "Source not found.");
    const report = getSourceReport(sourceId, SOURCE_CHANNEL);
    if (report.isErr()) return internalError(c, report.error, "read the report of the source");
    const [view] = await sourceViews([found.value], runtime, opts);
    // `sourceViews` gives one view for each item.
    if (view === undefined) return internalError(c, null, "read the source");
    const lastPass = report.value === null ? null : JSON.parseWith(report.value, reportSchema);
    return c.json({ ...view, lastPass } satisfies SourceDetail);
}

/**
 * The views of the items of a page, with one read of the protected folders, one read of the usage, and one read of
 * the profiles of the harness for the page. A failed read of the usage or of the profiles leaves that field absent: a
 * list that cannot show the cost or the profile is better than no list.
 */
async function sourceViews<R extends PoolRuntime>(items: readonly SourcePageItem[], runtime: R | null, opts: SourceRouteOpts<R>): Promise<SourceView[]> {
    const folders = await readProtectedFolders();
    const ids = items.map((item) => item.source.id);
    const usage = listUsageTotalsByScope("source", ids).unwrapOr(null);
    const profiles =
        runtime === null
            ? null
            : await opts.profiles(runtime, ids).match(
                  (rows) => new Map(rows.map((row) => [row.sourceId, row] as const)),
                  (e) => {
                      getLogger("server").warn({ err: e }, "the profiles of the sources were not read");
                      return null;
                  },
              );
    return items.map((item) => {
        const view = sourceView(item, folders, usage?.get(item.source.id), opts.work.progress(item.source.id), opts.work.pending(item.source.id));
        return profiles === null ? view : { ...view, profile: profileViewOf(profiles.get(item.source.id)) };
    });
}

/** The state of the profile of a source on the wire, or `null` when the harness holds no profile of it. */
function profileViewOf(row: BoundedSourceProfile | undefined): SourceProfileView | null {
    return row === undefined ? null : { status: row.status, error: row.error, completedAt: row.completedAt };
}

function sourceView(
    item: SourcePageItem,
    folders: Pick<ProtectedFolders, "homeRealPaths" | "cliRealPaths">,
    usage: LlmUsageTotals | undefined,
    progress: PassProgress | null,
    workPending: boolean,
): SourceView {
    const stagedBytes = item.state?.stagedBytes ?? 0;
    const lastPassCounts = item.lastPassCountsJson === null ? null : JSON.parseWith(item.lastPassCountsJson, countsSchema);
    return {
        id: item.source.id,
        path: item.source.path,
        isDir: item.source.isDir,
        attachedAt: new Date(item.attachedAt).toISOString(),
        state: stateOf(item, folders, progress, lastPassCounts?.files ?? null),
        stagedBytes,
        sizeAlert: stagedBytes > SIZE_ALERT_BYTES,
        lastPassCounts,
        usage,
        workPending,
    };
}

/**
 * The state of a source: `staging` while a pass runs or waits, with the file count of the last pass as its total,
 * else the rule that refused it at its last pass, the reason that its last pass did not reach it, or `ready`. A
 * source with no pass in the channel shows the rules that read no disk, else it waits for its first pass.
 */
function stateOf(
    item: SourcePageItem,
    folders: Pick<ProtectedFolders, "homeRealPaths" | "cliRealPaths">,
    progress: PassProgress | null,
    lastFiles: number | null,
): SourceStateView {
    if (progress !== null) return { kind: "staging", done: progress.done, total: progress.total ?? lastFiles };
    if (item.state !== null) {
        const stored = item.state.refusedRule;
        // A rule or a reason that this build does not name came from another build of the same data root.
        if (stored !== null) return { kind: "refused", rule: isMember(SOURCE_RULES, stored) ? stored : "unresolved" };
        const unreachable = item.lastPassUnreachable;
        if (unreachable !== null) return { kind: "unreachable", reason: isMember(UNREACHABLE_REASONS, unreachable) ? unreachable : "unreadable" };
        return { kind: "ready" };
    }
    const rule = stringRuleOf(item.source.path, folders);
    return rule === null ? { kind: "staging", done: 0, total: null } : { kind: "refused", rule };
}
