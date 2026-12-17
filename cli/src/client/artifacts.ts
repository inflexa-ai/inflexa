import type { ResultAsync } from "neverthrow";

import type { ArtifactEntry, ArtifactList, ArtifactSort, ResolveArtifactsRequest, ResolvedArtifacts } from "../api/artifacts.ts";
import { DEFAULT_CLIENT_OPTS, request, type ClientError, type ClientOpts } from "./api.ts";

/** Filters for `GET {A}/artifacts`. */
export type ArtifactListQuery = {
    page?: number;
    perPage?: number;
    role?: ArtifactEntry["role"];
    runId?: string;
    stepId?: string;
    q?: string;
    sort?: ArtifactSort;
};

/** `GET {A}/artifacts`: one page of the artifact ledger of the analysis. */
export function fetchArtifacts(
    analysisId: string,
    query: ArtifactListQuery = {},
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<ArtifactList, ClientError> {
    const params = new URLSearchParams();
    if (query.page !== undefined) params.set("page", String(query.page));
    if (query.perPage !== undefined) params.set("perPage", String(query.perPage));
    if (query.role !== undefined) params.set("role", query.role);
    if (query.runId !== undefined) params.set("runId", query.runId);
    if (query.stepId !== undefined) params.set("stepId", query.stepId);
    if (query.q !== undefined) params.set("q", query.q);
    if (query.sort !== undefined) params.set("sort", query.sort);
    const search = params.size === 0 ? "" : `?${params.toString()}`;
    return request<ArtifactList>("GET", `/api/v1/analyses/${encodeURIComponent(analysisId)}/artifacts${search}`, {}, opts);
}

/**
 * `POST {A}/artifacts/resolve`: the path on disk and the degraded mark of each entry of a card. With
 * `materialize`, the server writes each echart or svg file first, thus the client can open the path.
 */
export function resolveArtifacts(
    analysisId: string,
    body: ResolveArtifactsRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<ResolvedArtifacts, ClientError> {
    return request<ResolvedArtifacts>("POST", `/api/v1/analyses/${encodeURIComponent(analysisId)}/artifacts/resolve`, { body }, opts);
}
