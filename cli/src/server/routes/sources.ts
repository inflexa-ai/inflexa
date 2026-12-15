import { Hono, type Context } from "hono";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { CloneProbeResult } from "../../api/analyses.ts";
import { describeBusyReason, type BusyReason } from "../../api/analyses.ts";
import {
    describeSourceRule,
    type AttachSourcesResponse,
    type DetachSourceResponse,
    type SourceDetail,
    type SourceList,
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
import { lockProjects, SOURCE_CHANNEL } from "../../modules/project/project.ts";
import { copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts } from "../../modules/staging/clone.ts";
import { checkSourcePaths, readProtectedFolders, stringRuleOf, type ProtectedFolders } from "../../modules/staging/rules.ts";
import { isMember } from "../../lib/types.ts";
import { SOURCE_RULES, type SourceRule } from "../../types/source.ts";
import type { ServerBoot } from "../boot.ts";
import { workspaceBusyReasons } from "../busy_gate.ts";
import {
    absolutePath,
    apiError,
    internalError,
    listEnvelope,
    parsePage,
    readBody,
    SOURCE_PATHS_BODY_MAX_BYTES,
    type PoolRuntime,
    type ServerEnv,
} from "../http.ts";

/** The count of sources that a sandbox mounts, the first in the order of the view. */
const MOUNT_LIMIT = 64;

/** The staged bytes past which a source view gives `sizeAlert`: 500 GB. */
const SIZE_ALERT_BYTES = 500 * 1000 ** 3;

/** The counts of a report of a pass. The pass owns the names. */
const countsSchema = z.record(z.string(), z.number());

/** The report of a pass: an object. The pass owns its keys. */
const reportSchema = z.looseObject({});

const pathsBody = z.object({ paths: z.array(absolutePath) });

/** What the routes of the sources read beyond SQLite. Tests replace each one. */
export type SourceRouteOpts<R extends PoolRuntime> = {
    /** Why the work of these analyses holds the mounts of their project now. Empty when it does not. */
    readonly busyReasons: (analysisIds: readonly string[], runtime: R | null) => Promise<BusyReason[]>;
    readonly copyProbe: CopyProbeOpts;
};

/** The production {@link SourceRouteOpts}. */
export const DEFAULT_SOURCE_ROUTE_OPTS: SourceRouteOpts<PoolRuntime> = {
    busyReasons: (analysisIds, runtime) => workspaceBusyReasons(analysisIds, runtime),
    copyProbe: DEFAULT_COPY_PROBE_OPTS,
};

/**
 * The routes under `/api/v1/projects/:projectId/sources` (project-sources, "The routes and the commands of the
 * sources"): the list, the view of one source, the attach, the detach, and the clone probe. The attach and the
 * probe apply the source rules first. The detach holds the lock of the project and waits for no live work of it,
 * because a sandbox of that work mounts the root of the source.
 */
// TODO(extend): `POST .../:sourceId/refresh` runs a pass, and comes with the pass of the sources (task 3.4).
export function sourceRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: SourceRouteOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    routes.get("/", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const projectId = project.value;
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const listed = listSourcesOfProject(projectId, SOURCE_CHANNEL, { limit: page.perPage, offset: page.page * page.perPage });
        if (listed.isErr()) return internalError(c, listed.error, "list the sources");
        const views = await sourceViews(listed.value.items);
        return c.json({ ...listEnvelope("sources", views, listed.value.total, page), mountLimit: MOUNT_LIMIT } satisfies SourceList);
    });

    routes.post("/clone-probe", async (c) => {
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
        const copyWarning = await copyWarningOf(
            sources.map((source) => source.path),
            opts.copyProbe,
        );
        return c.json({ attached: sources, copyWarning: copyWarning ?? undefined } satisfies AttachSourcesResponse, 201);
    });

    routes.get("/:sourceId", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const projectId = project.value;
        const sourceId = c.req.param("sourceId");
        const found = getProjectSource(projectId, sourceId, SOURCE_CHANNEL);
        if (found.isErr()) return internalError(c, found.error, "read the source");
        if (found.value === null) return apiError(c, "not_found", "Source not found.");
        const report = getSourceReport(sourceId, SOURCE_CHANNEL);
        if (report.isErr()) return internalError(c, report.error, "read the report of the source");
        const [view] = await sourceViews([found.value]);
        // `sourceViews` gives one view for each item.
        if (view === undefined) return internalError(c, null, "read the source");
        const lastPass = report.value === null ? null : JSON.parseWith(report.value, reportSchema);
        return c.json({ ...view, lastPass } satisfies SourceDetail);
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
            // TODO(extend): clean up the root, the records, the profile, and the farm of a deleted source in its queue,
            // when the pass of the sources lands (task 3.7). No pass stages a source yet, thus none exists.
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
        `A project can hold at most 64 sources, and this one would hold ${e.current + e.requested}. Name the folder that holds the files instead.`,
        { current: e.current, requested: e.requested },
    );
}

/** The views of the items of a page, with one read of the protected folders and one read of the usage for the page. */
async function sourceViews(items: readonly SourcePageItem[]): Promise<SourceView[]> {
    const folders = await readProtectedFolders();
    // A failed read of the usage leaves `usage` absent: a list that cannot show the cost is better than no list.
    const usage = listUsageTotalsByScope(
        "source",
        items.map((item) => item.source.id),
    ).unwrapOr(null);
    return items.map((item) => sourceView(item, folders, usage?.get(item.source.id)));
}

function sourceView(item: SourcePageItem, folders: Pick<ProtectedFolders, "realPaths">, usage: LlmUsageTotals | undefined): SourceView {
    const stagedBytes = item.state?.stagedBytes ?? 0;
    return {
        id: item.source.id,
        path: item.source.path,
        isDir: item.source.isDir,
        attachedAt: new Date(item.attachedAt).toISOString(),
        state: stateOf(item, folders),
        stagedBytes,
        sizeAlert: stagedBytes > SIZE_ALERT_BYTES,
        lastPassCounts: item.lastPassCountsJson === null ? null : JSON.parseWith(item.lastPassCountsJson, countsSchema),
        usage,
    };
}

/**
 * The state of a source: the rule that refused it at its last pass, else `ready` after a pass. A source with no pass
 * in the channel shows the rules that read no disk, else it waits for its first pass.
 */
function stateOf(item: SourcePageItem, folders: Pick<ProtectedFolders, "realPaths">): SourceStateView {
    if (item.state !== null) {
        const stored = item.state.refusedRule;
        if (stored === null) return { kind: "ready" };
        // A rule that this build does not name came from another build of the same data root. The source stays refused.
        return { kind: "refused", rule: isMember(SOURCE_RULES, stored) ? stored : "unresolved" };
    }
    const rule = stringRuleOf(item.source.path, folders);
    return rule === null ? { kind: "staging", done: 0, total: null } : { kind: "refused", rule };
}
