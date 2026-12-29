import type { DbError as HarnessDbError } from "@inflexa-ai/harness/lib/db-result.js";
import { readBoundedIndexRootProfiles, type BoundedIndexRootProfile } from "@inflexa-ai/harness/state/index-root-profiles.js";
import { randomUUIDv7 } from "bun";
import { Hono, type Context } from "hono";
import { err, ok, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { LinkProbeResult } from "../../api/analyses.ts";
import { describeBusyReason, type BusyReason } from "../../api/analyses.ts";
import {
    describeSourceRule,
    SIZE_ALERT_BYTES,
    UNREACHABLE_REASONS,
    type AddItemsResponse,
    type ItemList,
    type ItemStateView,
    type ItemView,
    type PassReport,
    type RemoveItemResponse,
    type SourceDetail,
    type SourceList,
    type SourceProfileView,
    type SourceStateView,
    type SourceView,
} from "../../api/sources.ts";
import { addItems, removeItem } from "../../db/primary_mutation.ts";
import {
    getLiveItem,
    getProjectSource,
    getProjectWithCount,
    getSourceReport,
    listAnalysesByProject,
    listItems,
    listUncopiedItemPaths,
    listUsageTotalsByScope,
    type ItemPageItem,
    type LlmUsageTotals,
    type SourceDetail as StoredSource,
} from "../../db/primary_query.ts";
import type { DbError } from "../../db/errors.ts";
import { isMember } from "../../lib/types.ts";
import { getLogger } from "../../lib/log.ts";
import { farmIdOf } from "../../modules/harness/runtime.ts";
import { lockProjects, openViewRoot } from "../../modules/project/project.ts";
import { copyConsented, copyWarningOf, DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts, type CopyWarning } from "../../modules/staging/link.ts";
import { passCountsSchema, type PassProgress } from "../../modules/staging/pass.ts";
import { checkSourcePaths, readProtectedFolders, stringRuleOf, type ProtectedFolders } from "../../modules/staging/rules.ts";
import { SOURCE_KIND_NAMES, type ItemRef, type SourceRule } from "../../types/source.ts";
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

/**
 * The report of a pass, as the pass writes it. A count or a path of a reason that this build does not name, from
 * another build of the data root, stays. A report of another shape gives no report.
 */
const reportSchema = z.object({
    cause: z.enum(["add", "remove", "refresh", "chat_open"]),
    endedAt: z.string(),
    counts: z
        .object({
            files: z.number(),
            staged: z.number(),
            unchanged: z.number(),
            removed: z.number(),
            kept: z.number(),
            copied: z.number(),
            copiedBytes: z.number(),
        })
        .catchall(z.number()),
    paths: z.record(z.string(), z.array(z.string())),
}) satisfies z.ZodType<PassReport>;

/** The most paths of one request: each path costs a `realpath` and a `stat` of each folder above it. */
export const MAX_REQUEST_PATHS = 1000;

const pathsBody = z.object({ paths: z.array(absolutePath).min(1).max(MAX_REQUEST_PATHS) });

/** An add: the paths, and the consent of the person to a copy: the `copyPaths` of the copy warning that the client showed. */
const addBody = pathsBody.extend({ copy: z.array(absolutePath).max(MAX_REQUEST_PATHS).optional() });

/** What the routes of the sources read beyond SQLite. Tests replace each one. */
export type SourceRouteOpts<R extends PoolRuntime> = {
    /** Why the work of these analyses holds the mounts of their project now. Empty when it does not. */
    readonly busyReasons: (analysisIds: readonly string[], runtime: R | null) => Promise<BusyReason[]>;
    readonly copyProbe: CopyProbeOpts;
    /** The queues of the sources: the passes, the trash of an entry, the progress of a pass, and the work that waits. */
    readonly work: Pick<SourceWork, "pass" | "firstRead" | "trash" | "progress" | "pending">;
    /** The profiles of the sources in the ledger of the harness, in one read for a page. */
    readonly profiles: (runtime: R, sourceIds: readonly string[]) => ResultAsync<BoundedIndexRootProfile[], HarnessDbError>;
    /** Why the sandbox of the profile of a source cannot start now, or `null`. The gate of an act of a person. */
    readonly sandboxRefusal: (sourceId: string) => Promise<string | null>;
};

/** The production {@link SourceRouteOpts}. */
export const DEFAULT_SOURCE_ROUTE_OPTS: SourceRouteOpts<PoolRuntime> = {
    busyReasons: (analysisIds, runtime) => workspaceBusyReasons(analysisIds, runtime),
    copyProbe: DEFAULT_COPY_PROBE_OPTS,
    work: sourceWork,
    // No full result: the view gives the state of a profile, not its result.
    profiles: (runtime, sourceIds) => readBoundedIndexRootProfiles(runtime.reads, sourceIds, 0, sourceIds.map(openViewRoot)),
    sandboxRefusal: (sourceId) => sandboxRefusal(farmIdOf({ resourceType: "index_root", resourceId: sourceId }), DEFAULT_SANDBOX_GATE_OPTS),
};

/**
 * The routes under `/api/v1/projects/:projectId/sources` (project-sources, "The routes and the commands of the Local
 * files"): the list, the items, the add of items, the refresh, the remove of an item, and the
 * link probe. The add and the probe apply the source rules first. An add, a remove, and a refresh queue a pass of the
 * source. The remove holds the lock of the project and waits for no live work of it, because a sandbox of that work
 * mounts the root of the source.
 */
export function sourceRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: SourceRouteOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    routes.get("/", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const found = getProjectSource(project.value);
        if (found.isErr()) return internalError(c, found.error, "list the sources");
        const all = found.value === null ? [] : [found.value];
        const listed = all.slice(page.page * page.perPage, (page.page + 1) * page.perPage);
        // Only `fetch` of the signed-in page starts the first read. The agent lists the sources with the bearer token and
        // no approval, a text of the agent can name this URL as an image, a prefetch with `crossorigin` differs from `fetch`
        // only in its `Sec-Purpose`, and Hono serves a HEAD with this handler.
        const byFetch = c.req.header("Sec-Fetch-Dest") === "empty" && c.req.header("Sec-Fetch-Mode") === "cors" && c.req.header("Sec-Purpose") === undefined;
        if (c.get("credential") === "cookie" && byFetch && c.req.method === "GET") {
            for (const { source, countsJson } of listed) if (countsJson === null) opts.work.firstRead(source.id);
        }
        const views = await sourceViews(listed, boot.runtime(), opts);
        return c.json(listEnvelope("sources", views, all.length, page) satisfies SourceList);
    });

    routes.post("/link-probe", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const body = await readBody(c, pathsBody, { maxBytes: SOURCE_PATHS_BODY_MAX_BYTES });
        if (body.isErr()) return body.error;
        const checked = await checkSourcePaths(body.value.paths, null);
        if (checked.isErr()) return sourceRefused(c, checked.error.path, checked.error.rule);
        const copyWarning = await projectCopyWarning(project.value, checked.value, opts.copyProbe);
        if (copyWarning.isErr()) return internalError(c, copyWarning.error, "read the items of the source");
        return c.json(probeResult(copyWarning.value));
    });

    routes.post("/", async (c) => {
        const project = projectOfRoute(c);
        if (project.isErr()) return project.error;
        const body = await readBody(c, addBody, { maxBytes: SOURCE_PATHS_BODY_MAX_BYTES });
        if (body.isErr()) return body.error;
        const checked = await checkSourcePaths(body.value.paths, null);
        if (checked.isErr()) return sourceRefused(c, checked.error.path, checked.error.rule);
        const copyWarning = await projectCopyWarning(project.value, checked.value, opts.copyProbe);
        if (copyWarning.isErr()) return internalError(c, copyWarning.error, "read the items of the source");
        const warning = copyWarning.value;
        if (warning !== null && !copyConsented(warning, body.value.copy)) return copyRefused(c, warning);
        const added = addItems(project.value, checked.value, randomUUIDv7(), new Set(warning?.paths));
        if (added.isErr()) {
            const e = added.error;
            // The source of a project row that is gone fails its foreign key, and the transaction writes no item.
            if (e.type === "constraint_violation" && e.constraint === "foreign_key") return apiError(c, "not_found", "Project not found.");
            return internalError(c, e, "add the items");
        }
        const sourceId = added.value.sourceId;
        if (sourceId === null) return internalError(c, null, "add the items");
        // The pass waits in the queue of the source for the runtime, thus an add before the boot stages later.
        void opts.work.pass(sourceId, "add");
        return c.json({ sourceId, items: added.value.items, copyWarning: warning?.text } satisfies AddItemsResponse, 201);
    });

    routes.get("/:sourceId/items", async (c) => {
        const source = sourceOfRoute(c);
        if (source.isErr()) return source.error;
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const listed = listItems(source.value.source.projectId, { limit: page.perPage, offset: page.page * page.perPage });
        if (listed.isErr()) return internalError(c, listed.error, "list the items");
        const folders = await readProtectedFolders();
        const views = listed.value.items.map((row) => itemView(row, folders));
        return c.json(listEnvelope("items", views, listed.value.total, page) satisfies ItemList);
    });

    // A refresh waits for its pass, and the pass needs the Postgres of the runtime. A pass that leaves the profile
    // pending asks the sandbox gate of a person: a refusal is the 409 with its line, and the trigger waits for the
    // sandbox in the queue of the source.
    routes.post("/:sourceId/refresh", requireRuntime(boot), async (c) => {
        const source = sourceOfRoute(c);
        if (source.isErr()) return source.error;
        const sourceId = source.value.source.id;
        const passed = await opts.work.pass(sourceId, "refresh");
        if (passed.isErr()) return internalError(c, passed.error, "refresh the source");
        if (passed.value.kind === "passed" && passed.value.pending) {
            const refusal = await opts.sandboxRefusal(sourceId);
            if (refusal !== null) return apiError(c, "conflict", refusal);
        }
        const fresh = sourceOfRoute(c);
        if (fresh.isErr()) return fresh.error;
        return sourceDetail(c, fresh.value, c.get("runtime"), opts);
    });

    routes.delete("/:sourceId/items/:itemId", async (c) => {
        const source = sourceOfRoute(c);
        if (source.isErr()) return source.error;
        const { projectId, id: sourceId } = source.value.source;
        const item = getLiveItem(projectId, c.req.param("itemId"));
        if (item.isErr()) return internalError(c, item.error, "read the item");
        if (item.value?.standing === true) return apiError(c, "conflict", "The project folder stays in the Local files of its project. It cannot be removed.");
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
                return apiError(c, "busy", `Cannot remove an item while ${describeBusyReason(firstBusy)} in the project.`, { reasons: busy });
            }
            const removed = removeItem(projectId, c.req.param("itemId"), Date.now());
            if (removed.isErr()) return internalError(c, removed.error, "remove the item");
            if (removed.value === null || removed.value.sourceId !== sourceId) return apiError(c, "not_found", "Item not found.");
            // The tombstone is committed: the start of the server and the next pass move the entry when this rename fails.
            const trashed = await opts.work.trash(sourceId, removed.value.entry);
            void opts.work.pass(sourceId, "remove");
            if (!trashed) return internalError(c, null, "move the staged files of the item");
            return c.json({ removed: true } satisfies RemoveItemResponse);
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

/** The Local files source of the project of the route, or the 404 of a source that the project does not hold. */
function sourceOfRoute(c: Context): Result<StoredSource, Response> {
    return projectOfRoute(c).andThen((projectId) => {
        const found = getProjectSource(projectId);
        if (found.isErr()) return err(internalError(c, found.error, "read the source"));
        return found.value === null || found.value.source.id !== c.req.param("sourceId") ? err(apiError(c, "not_found", "Source not found.")) : ok(found.value);
    });
}

/** The 400 of a path that a source rule refused. */
export function sourceRefused(c: Context, path: string, rule: SourceRule): Response {
    return apiError(c, "validation_error", `${path}: ${describeSourceRule(rule)}`, { path, rule });
}

/** The answer of a link probe: the copy warning and the paths that it names, which a client sends as `copy` after "Continue". */
export function probeResult(warning: CopyWarning | null): LinkProbeResult {
    return { copyWarning: warning?.text ?? null, copyPaths: [...(warning?.paths ?? [])] };
}

/** The 409 of an add whose `copy` does not name each path of the copy warning: the client asks, and sends `copyPaths` after "Continue". */
export function copyRefused(c: Context, warning: CopyWarning): Response {
    return apiError(c, "conflict", warning.text, probeResult(warning));
}

/** The copy warning of the checked paths of an add to the project, with the items of the project whose last pass found uncopied files. */
async function projectCopyWarning(projectId: string, refs: readonly ItemRef[], probe: CopyProbeOpts): Promise<Result<CopyWarning | null, DbError>> {
    const paths = refs.map((ref) => ref.path);
    const uncopied = listUncopiedItemPaths(projectId, paths);
    if (uncopied.isErr()) return err(uncopied.error);
    return ok(await copyWarningOf(paths, probe, uncopied.value));
}

/** The view of the source with the whole report of its last pass. */
async function sourceDetail<R extends PoolRuntime>(c: Context, source: StoredSource, runtime: R, opts: SourceRouteOpts<R>): Promise<Response> {
    const report = getSourceReport(source.source.id);
    if (report.isErr()) return internalError(c, report.error, "read the report of the source");
    const [view] = await sourceViews([source], runtime, opts);
    // `sourceViews` gives one view for each source.
    if (view === undefined) return internalError(c, null, "read the source");
    const lastPass = report.value === null ? null : JSON.parseWith(report.value, reportSchema);
    return c.json({ ...view, lastPass } satisfies SourceDetail);
}

/**
 * The views of the sources, with one read of the usage and one read of the profiles of the harness. A failed read of
 * the usage or of the profiles leaves that field absent: a list that cannot show the cost or the profile is better
 * than no list.
 */
async function sourceViews<R extends PoolRuntime>(sources: readonly StoredSource[], runtime: R | null, opts: SourceRouteOpts<R>): Promise<SourceView[]> {
    const ids = sources.map((source) => source.source.id);
    const usage = listUsageTotalsByScope("source", ids).unwrapOr(null);
    const profiles =
        runtime === null || ids.length === 0
            ? null
            : await opts.profiles(runtime, ids).match(
                  (rows) => new Map(rows.map((row) => [row.indexRootId, row] as const)),
                  (e) => {
                      getLogger("server").warn({ err: e }, "the profiles of the sources were not read");
                      return null;
                  },
              );
    return sources.map((source) => {
        const view = sourceView(source, usage?.get(source.source.id), opts.work.progress(source.source.id), opts.work.pending(source.source.id));
        return profiles === null ? view : { ...view, profile: profileViewOf(profiles.get(source.source.id)) };
    });
}

/** The state of the profile of a source on the wire, or `null` when the harness holds no profile of it. */
function profileViewOf(row: BoundedIndexRootProfile | undefined): SourceProfileView | null {
    return row === undefined ? null : { status: row.status, error: row.error, completedAt: row.completedAt };
}

/**
 * The copy warning of a source from the counts of its last report. Uncopied files come first, because they ask the
 * person to act: a file that needs a copy stages only after an add again with the consent.
 */
function copyWarningOfCounts(copied: number, uncopied: number): string | null {
    if (uncopied > 0) {
        return `Staging did not copy ${uncopied} ${uncopied === 1 ? "file" : "files"} that it could not link, because no add permitted a copy. Add the item again to permit the copy.`;
    }
    if (copied > 0) {
        return `Staging copied ${copied} ${copied === 1 ? "file" : "files"} that it could not link, and each copy uses disk space equal to the size of its file.`;
    }
    return null;
}

function sourceView(source: StoredSource, usage: LlmUsageTotals | undefined, progress: PassProgress | null, workPending: boolean): SourceView {
    const stagedBytes = source.state?.stagedBytes ?? 0;
    const lastPassCounts = source.countsJson === null ? null : JSON.parseWith(source.countsJson, passCountsSchema);
    const copied = lastPassCounts?.copied ?? 0;
    const stagedFiles = (lastPassCounts?.staged ?? 0) + (lastPassCounts?.unchanged ?? 0) + (lastPassCounts?.kept ?? 0);
    const state: SourceStateView =
        progress !== null
            ? { kind: "staging", done: progress.done, total: progress.total ?? lastPassCounts?.files ?? null }
            : source.countsJson === null
              ? { kind: "staging", done: 0, total: null }
              : { kind: "ready" };
    return {
        id: source.source.id,
        kind: source.source.kind,
        name: SOURCE_KIND_NAMES[source.source.kind],
        state,
        itemCount: source.itemCount,
        stagedFiles,
        stagedBytes,
        sizeAlert: stagedBytes > SIZE_ALERT_BYTES,
        copyWarning: copyWarningOfCounts(copied, lastPassCounts?.uncopied ?? 0),
        lastPassCounts,
        usage,
        workPending,
    };
}

/**
 * The view of an item: the state of its last pass, or the rules that read no disk before its first pass. A rule or a
 * reason that this build does not name came from another build of the same data root.
 */
function itemView(row: ItemPageItem, folders: Pick<ProtectedFolders, "homeRealPaths" | "cliRealPaths">): ItemView {
    return {
        id: row.item.id,
        entry: row.item.entry,
        path: row.item.path,
        isDir: row.item.isDir,
        standing: row.item.standing,
        state: itemStateOf(row, folders),
    };
}

function itemStateOf(row: ItemPageItem, folders: Pick<ProtectedFolders, "homeRealPaths" | "cliRealPaths">): ItemStateView {
    const outcome = row.outcome;
    if (outcome === null) {
        const rule = stringRuleOf(row.item.path, folders);
        return rule === null ? { kind: "new" } : { kind: "refused", rule };
    }
    switch (outcome.state) {
        case "staged":
            return {
                kind: "ready",
                stagedFiles: outcome.stagedFiles,
                stagedBytes: outcome.stagedBytes,
                skippedFiles: outcome.skippedFiles,
                refusedFiles: outcome.refusedFiles,
                uncopiedFiles: outcome.uncopiedFiles,
            };
        case "refused":
            return { kind: "refused", rule: outcome.rule ?? "unresolved" };
        case "unreachable":
            return { kind: "unreachable", reason: outcome.reason !== null && isMember(UNREACHABLE_REASONS, outcome.reason) ? outcome.reason : "unreadable" };
        default: {
            const exhaustive: never = outcome.state;
            throw new Error(`unhandled item state: ${JSON.stringify(exhaustive)}`);
        }
    }
}
