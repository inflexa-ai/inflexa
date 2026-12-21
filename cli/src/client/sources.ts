import type { ResultAsync } from "neverthrow";

import type { LinkProbeRequest, LinkProbeResult } from "../api/analyses.ts";
import type { PageQuery } from "../api/common.ts";
import type { ProjectView } from "../api/projects.ts";
import type { AddItemsResponse, ItemList, RemoveItemResponse, SourceDetail, SourceList } from "../api/sources.ts";
import { DEFAULT_CLIENT_OPTS, request, type ClientError, type ClientOpts } from "./api.ts";

/** The path of the sources of one project, with its id escaped for the path. */
function sourcesPath(projectId: string): string {
    return `/api/v1/projects/${encodeURIComponent(projectId)}/sources`;
}

/** `GET /api/v1/projects/of-folder`: the project of the nearest folder at or above `path` that has a marker. 404 when there is none. */
export function fetchProjectOfFolder(path: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ProjectView, ClientError> {
    return request<ProjectView>("GET", `/api/v1/projects/of-folder?path=${encodeURIComponent(path)}`, {}, opts);
}

/** `GET {P}/sources`: the sources of the project: its Local files source, once an add made it. */
export function fetchSources(projectId: string, page: PageQuery, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SourceList, ClientError> {
    return request<SourceList>("GET", `${sourcesPath(projectId)}?page=${page.page}&perPage=${page.perPage}`, {}, opts);
}

/** `GET {P}/sources/:sourceId`: one source with the whole report of its last pass. */
export function fetchSource(projectId: string, sourceId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SourceDetail, ClientError> {
    return request<SourceDetail>("GET", `${sourcesPath(projectId)}/${encodeURIComponent(sourceId)}`, {}, opts);
}

/** `GET {P}/sources/:sourceId/items`: one page of the items of the source, in the order of their entries. */
export function fetchItems(projectId: string, sourceId: string, page: PageQuery, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ItemList, ClientError> {
    return request<ItemList>("GET", `${sourcesPath(projectId)}/${encodeURIComponent(sourceId)}/items?page=${page.page}&perPage=${page.perPage}`, {}, opts);
}

/**
 * `POST {P}/sources`: add `paths`, each one absolute, to the Local files of the project. 400 names a path that a source
 * rule refuses. `copy` is the consent of the person to a copy: the `copyPaths` of the link probe, sent only after the
 * person saw its copy warning. A warning with a path that `copy` does not name is 409 `conflict`.
 */
export function addItems(
    projectId: string,
    paths: string[],
    copy: string[],
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AddItemsResponse, ClientError> {
    return request<AddItemsResponse>("POST", sourcesPath(projectId), { body: { paths, copy } }, opts);
}

/** `POST {P}/sources/:sourceId/refresh`: run a pass of the source, and give the source with the report of that pass. 503 before the runtime is ready. */
export function refreshSource(projectId: string, sourceId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SourceDetail, ClientError> {
    return request<SourceDetail>("POST", `${sourcesPath(projectId)}/${encodeURIComponent(sourceId)}/refresh`, {}, opts);
}

/** `DELETE {P}/sources/:sourceId/items/:itemId`: remove the item. 409 `busy` while an analysis of the project has work. */
export function removeItem(
    projectId: string,
    sourceId: string,
    itemId: string,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<RemoveItemResponse, ClientError> {
    return request<RemoveItemResponse>("DELETE", `${sourcesPath(projectId)}/${encodeURIComponent(sourceId)}/items/${encodeURIComponent(itemId)}`, {}, opts);
}

/** `POST {P}/sources/link-probe`: will staging copy these paths, each one absolute, of the project? */
export function probeSources(projectId: string, paths: string[], opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<LinkProbeResult, ClientError> {
    return request<LinkProbeResult>("POST", `${sourcesPath(projectId)}/link-probe`, { body: { paths } }, opts);
}

/** `POST /api/v1/analyses/link-probe`: will staging copy these items of a new analysis in `folder`? */
export function probeNewAnalysisSources(body: LinkProbeRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<LinkProbeResult, ClientError> {
    return request<LinkProbeResult>("POST", "/api/v1/analyses/link-probe", { body }, opts);
}
