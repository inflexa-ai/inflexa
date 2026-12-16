import type { ResultAsync } from "neverthrow";

import type { CloneProbeRequest, CloneProbeResult } from "../api/analyses.ts";
import type { PageQuery } from "../api/common.ts";
import type { ProjectView } from "../api/projects.ts";
import type { AttachSourcesResponse, DetachSourceResponse, SourceDetail, SourceList } from "../api/sources.ts";
import { DEFAULT_CLIENT_OPTS, request, type ClientError, type ClientOpts } from "./api.ts";

/** The path of the sources of one project, with its id escaped for the path. */
function sourcesPath(projectId: string): string {
    return `/api/v1/projects/${encodeURIComponent(projectId)}/sources`;
}

/** `GET /api/v1/projects/of-folder`: the project of the nearest folder at or above `path` that has a marker. 404 when there is none. */
export function fetchProjectOfFolder(path: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ProjectView, ClientError> {
    return request<ProjectView>("GET", `/api/v1/projects/of-folder?path=${encodeURIComponent(path)}`, {}, opts);
}

/** `GET {P}/sources`: one page of the sources of the project, the newest attach first. */
export function fetchSources(projectId: string, page: PageQuery, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SourceList, ClientError> {
    return request<SourceList>("GET", `${sourcesPath(projectId)}?page=${page.page}&perPage=${page.perPage}`, {}, opts);
}

/** `GET {P}/sources/:sourceId`: one source with the whole report of its last pass. */
export function fetchSource(projectId: string, sourceId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SourceDetail, ClientError> {
    return request<SourceDetail>("GET", `${sourcesPath(projectId)}/${encodeURIComponent(sourceId)}`, {}, opts);
}

/** `POST {P}/sources`: attach `paths`, each one absolute. 400 names a path that a source rule refuses, and 409 `too_many_sources` refuses past 64 sources. */
export function attachSources(projectId: string, paths: string[], opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<AttachSourcesResponse, ClientError> {
    return request<AttachSourcesResponse>("POST", sourcesPath(projectId), { body: { paths } }, opts);
}

/** `POST {P}/sources/:sourceId/refresh`: run a pass of the source, and give the source with the report of that pass. 503 before the runtime is ready. */
export function refreshSource(projectId: string, sourceId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<SourceDetail, ClientError> {
    return request<SourceDetail>("POST", `${sourcesPath(projectId)}/${encodeURIComponent(sourceId)}/refresh`, {}, opts);
}

/** `DELETE {P}/sources/:sourceId`: detach the source. 409 `busy` while an analysis of the project has work. */
export function detachSource(projectId: string, sourceId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DetachSourceResponse, ClientError> {
    return request<DetachSourceResponse>("DELETE", `${sourcesPath(projectId)}/${encodeURIComponent(sourceId)}`, {}, opts);
}

/** `POST {P}/sources/clone-probe`: will staging copy these paths, each one absolute, of the project? */
export function probeSources(projectId: string, paths: string[], opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CloneProbeResult, ClientError> {
    return request<CloneProbeResult>("POST", `${sourcesPath(projectId)}/clone-probe`, { body: { paths } }, opts);
}

/** `POST /api/v1/analyses/clone-probe`: will staging copy these sources of a new analysis in `folder`? */
export function probeNewAnalysisSources(body: CloneProbeRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CloneProbeResult, ClientError> {
    return request<CloneProbeResult>("POST", "/api/v1/analyses/clone-probe", { body }, opts);
}
