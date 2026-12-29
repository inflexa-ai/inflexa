import { deleteFileRegion, listFileRegions, makeFileRegion, updateFileRegion } from "@inflexa-ai/harness";
import { MAX_FILE_REGIONS, NewFileRegionSchema, reloadMessageOf, UpdateFileRegionSchema, type FileRegion } from "@inflexa-ai/harness/contracts/file-regions.js";
import type { Connectable } from "@inflexa-ai/harness/lib/db-result.js";
import { isPrivate } from "@inflexa-ai/harness/workspace/paths.js";
import { Hono, type Context } from "hono";
import { err, ok, type Result } from "neverthrow";

import { API_ERROR_STATUS, type ApiError } from "../../api/common.ts";
import type { DbError } from "../../db/errors.ts";
import { findAnalysesByRef, listLiveItemPaths } from "../../db/primary_query.ts";
import { env } from "../../lib/env.ts";
import { canonicalPath, isRootPath, parentPathOf, pathSegments } from "../../lib/paths.ts";
import { isHiddenBelow } from "../../lib/source_entry.ts";
import { contains, locateWorkspaceReadRoot } from "../../modules/analysis/boundary.ts";
import { keyOfOpenFile, makeKeyOfOpenFile, stagedDirIn, type KeyPlace } from "../../modules/project/file_keys.ts";
import type { FileKeyOwner } from "../../types/file_key.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, internalError, readBody, requireRuntime, type PoolRuntime, type ServerEnv } from "../http.ts";
import { projectIdOf } from "./evidence_pins.ts";

/** The functions of the harness that the routes call. A test replaces each one. */
export type FileRegionRouteOpts = {
    readonly list: typeof listFileRegions;
    readonly make: typeof makeFileRegion;
    readonly update: typeof updateFileRegion;
    readonly remove: typeof deleteFileRegion;
    readonly sourcesDir: string;
};

/** The production {@link FileRegionRouteOpts}. */
export const DEFAULT_FILE_REGION_ROUTE_OPTS: FileRegionRouteOpts = {
    list: listFileRegions,
    make: makeFileRegion,
    update: updateFileRegion,
    remove: deleteFileRegion,
    sourcesDir: env.sourcesDir,
};

/** The body of `GET /api/v1/projects/:projectId/files/regions?path=`: the oldest first. */
export type FileRegionList = { regions: FileRegion[] };

/** The 409 body of a change over a region that somebody changed. */
export type StaleRegionError = ApiError & {
    error: "stale_revision";
    /** The region as it is now. */
    region: FileRegion;
};

/**
 * The routes under `/api/v1/projects/:projectId/files/regions`. The bodies are the ones of the harness, thus the managed
 * host gives the same. The list of a file that is gone is an answer and not an error.
 */
export function fileRegionRoutes<R extends PoolRuntime & { readonly pool: Connectable }>(
    boot: ServerBoot<R>,
    opts: FileRegionRouteOpts = DEFAULT_FILE_REGION_ROUTE_OPTS,
): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    routes.use("*", requireRuntime(boot));

    routes.get("/", async (c) => {
        const project = projectIdOf(c);
        if (project.isErr()) return project.error;
        const path = c.req.query("path");
        if (path === undefined || path === "") return apiError(c, "validation_error", "`path` must name a file.");
        const place = await placeOfPath(opts.sourcesDir, project.value, path);
        if (place.isErr()) return internalError(c, place.error, "find the owner of the file");
        if (place.value === null) return c.json<FileRegionList>({ regions: [] });
        const key = await keyOfOpenFile(place.value.owner, place.value, place.value.stagedDir);
        if (key.isErr()) return internalError(c, key.error, "read the key of the file");
        if (key.value === null) return c.json<FileRegionList>({ regions: [] });
        return (await opts.list(c.get("runtime").reads, { projectId: project.value, fileKey: key.value })).match(
            (regions) => c.json<FileRegionList>({ regions: regions.map(withNoPerson) }),
            (e) => internalError(c, e, "list the regions of the file"),
        );
    });

    routes.post("/", async (c) => {
        const project = projectIdOf(c);
        if (project.isErr()) return project.error;
        const body = await readBody(c, NewFileRegionSchema);
        if (body.isErr()) return body.error;
        const { path, ...region } = body.value;
        const place = await placeOfPath(opts.sourcesDir, project.value, path);
        if (place.isErr()) return internalError(c, place.error, "find the owner of the file");
        if (place.value === null) {
            return apiError(c, "conflict", "The file is not in the project. Add its folder to the project first.", { reason: "not_in_project" });
        }
        const key = await makeKeyOfOpenFile(place.value.owner, place.value, place.value.stagedDir);
        if (key.isErr()) return internalError(c, key.error, "make the key of the file");
        if (key.value === null) return apiError(c, "not_found", "The file is not on the disk.");
        const file = { projectId: project.value, fileKey: key.value };
        const made = await opts.make(c.get("runtime").pool, file, { author: null, byAgent: false, region });
        return made.match(
            (added) => c.json(withNoPerson(added), 201),
            (e) => {
                if (e.type === "region_limit_reached") {
                    return apiError(c, "conflict", `The file already has ${MAX_FILE_REGIONS} regions. Delete one first.`, { reason: e.type });
                }
                return e.type === "region_size_limit_reached" ? tooLarge(c, e.type) : internalError(c, e, "add the region");
            },
        );
    });

    routes.patch("/:regionId", async (c) => {
        const project = projectIdOf(c);
        if (project.isErr()) return project.error;
        const body = await readBody(c, UpdateFileRegionSchema, { messageOf: reloadMessageOf });
        if (body.isErr()) return body.error;
        const regionId = c.req.param("regionId");
        return (await opts.update(c.get("runtime").pool, { ...body.value, projectId: project.value, regionId })).match(
            (region) => (region === null ? apiError(c, "not_found", "Region not found.") : c.json(withNoPerson(region))),
            (e) => {
                if (e.type === "stale_revision") {
                    const stale: StaleRegionError = {
                        error: "stale_revision",
                        message: "Somebody changed this region. Load it again.",
                        region: withNoPerson(e.region),
                    };
                    return c.json(stale, API_ERROR_STATUS.stale_revision);
                }
                if (e.type === "region_kind_fixed") {
                    return apiError(c, "validation_error", "The kind of `place` cannot change.", { fieldErrors: { place: ["The kind cannot change."] } });
                }
                return e.type === "region_size_limit_reached" ? tooLarge(c, e.type) : internalError(c, e, "change the region");
            },
        );
    });

    routes.delete("/:regionId", async (c) => {
        const project = projectIdOf(c);
        if (project.isErr()) return project.error;
        return (await opts.remove(c.get("runtime").pool, { projectId: project.value, regionId: c.req.param("regionId") })).match(
            () => c.body(null, 204),
            (e) => internalError(c, e, "delete the region"),
        );
    });

    return routes;
}

function tooLarge(c: Context, reason: "region_size_limit_reached"): Response {
    return apiError(c, "conflict", "The regions of this file hold too many names and outlines together. Delete one first, or save a smaller one.", { reason });
}

/** The local app has one person, and no account to show. A region that an agent drew carries the local identity. */
function withNoPerson(region: FileRegion): FileRegion {
    return { ...region, author: null };
}

type OwnedPlace = KeyPlace & { readonly owner: FileKeyOwner; readonly stagedDir: string | null };

/**
 * Where the file at a path that a person sees is: the entry of a source of the project, or a file of the workspace of
 * one of its analyses. `null` for each other path.
 */
async function placeOfPath(sourcesDir: string, projectId: string, given: string): Promise<Result<OwnedPlace | null, DbError>> {
    const path = canonicalPath(given);
    if (path === null || isRootPath(path)) return ok(null);
    const segments = pathSegments(path);

    const above = [path];
    for (let folder = parentPathOf(path); !isRootPath(folder); folder = parentPathOf(folder)) above.push(folder);
    const items = listLiveItemPaths(projectId, above);
    if (items.isErr()) return err(items.error);
    for (const [depth, folder] of above.entries()) {
        const item = items.value.get(folder);
        if (item === undefined || (depth > 0 && !item.isDir)) continue;
        const below = segments.slice(segments.length - depth);
        // The source holds no hidden file, and the workspace of an analysis is a hidden folder in the folder of a person.
        if (depth > 0 && isHiddenBelow(below.join("/"), true)) break;
        return ok({
            owner: { kind: "index_root", id: item.sourceId },
            path: [item.entry, ...below].join("/"),
            alone: depth === 0,
            root: depth === 0 ? parentPathOf(folder) : folder,
            below: depth === 0 ? segments.slice(-1).join("/") : below.join("/"),
            stagedDir: stagedDirIn(sourcesDir, item.sourceId),
        });
    }

    const at = segments.findIndex((segment, i) => segment === ".inflexa" && segments[i + 1] === "analyses");
    const slug = at === -1 ? undefined : segments[at + 2];
    const below = segments.slice(at + 3).join("/");
    if (slug === undefined || below === "" || isPrivate(below)) return ok(null);
    const analyses = findAnalysesByRef(slug);
    if (analyses.isErr()) return err(analyses.error);
    for (const analysis of analyses.value) {
        if (analysis.slug !== slug || analysis.projectId !== projectId) continue;
        const root = await locateWorkspaceReadRoot(analysis.id);
        if (root.isErr()) return err(root.error);
        if (root.value !== null && (contains(root.value.text, path) || contains(root.value.canonical, path))) {
            return ok({ owner: { kind: "analysis", id: analysis.id }, path: below, root: root.value.text, below, alone: false, stagedDir: null });
        }
    }
    return ok(null);
}
