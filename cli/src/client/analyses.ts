import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import type {
    AnalysisDetail,
    AnalysisList,
    AnalysisView,
    CreateAnalysisRequest,
    CreateAnalysisResponse,
    DeleteAnalysisResponse,
    DeleteConflict,
    DeleteExportFormat,
    OutputDirView,
    ResolveAnalysisRequest,
    ResolvedContextView,
    UpdateAnalysisRequest,
    UpdateAnalysisResponse,
    WorkspaceDisposalMode,
} from "../api/analyses.ts";
import type { PageQuery } from "../api/common.ts";
import { asStr256 } from "../lib/types.ts";
import type { Analysis } from "../types/analysis.ts";
import { DEFAULT_CLIENT_OPTS, request, type ClientError, type ClientOpts } from "./api.ts";

/**
 * The domain form of an analysis of the wire, which the TUI scope holds. The timestamps go back to epoch
 * milliseconds.
 */
export function toAnalysis(view: AnalysisView): Analysis {
    return {
        id: view.id,
        createdAt: Date.parse(view.createdAt),
        updatedAt: Date.parse(view.updatedAt),
        // The server validated the name through `str256` before it stored it.
        name: asStr256(view.name),
        slug: view.slug,
        anchorId: view.anchorId,
        projectId: view.projectId,
    };
}

/**
 * The working folder of a chat on an analysis: the live anchor folder, else its last known path, else the
 * folder of this process when the anchor row is gone.
 */
export function workingDirOf(detail: AnalysisDetail): string {
    return detail.anchor?.path ?? detail.anchor?.cachedPath ?? process.cwd();
}

/** The path of one analysis, with its id escaped for the path. */
function analysisPath(analysisId: string): string {
    return `/api/v1/analyses/${encodeURIComponent(analysisId)}`;
}

/** `POST /api/v1/analyses/resolve`: what a folder or a reference resolves to. */
export function resolveAnalysisContext(body: ResolveAnalysisRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ResolvedContextView, ClientError> {
    return request<ResolvedContextView>("POST", "/api/v1/analyses/resolve", { body }, opts);
}

/** `GET /api/v1/analyses`: one page of the analyses, newest first. `project` narrows to one project, by id or by name. */
export function fetchAnalyses(page: PageQuery & { project?: string }, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<AnalysisList, ClientError> {
    const project = page.project === undefined ? "" : `&project=${encodeURIComponent(page.project)}`;
    return request<AnalysisList>("GET", `/api/v1/analyses?page=${page.page}&perPage=${page.perPage}${project}`, {}, opts);
}

/** `POST /api/v1/analyses`: make an analysis anchored at `folder`. */
export function createAnalysis(body: CreateAnalysisRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CreateAnalysisResponse, ClientError> {
    return request<CreateAnalysisResponse>("POST", "/api/v1/analyses", { body }, opts);
}

/**
 * `GET {A}`: one analysis with its scope. The first request for an analysis takes its instance lock (409
 * `locked`). `cwd` is the absolute folder of this client: the search for a moved anchor folder starts there.
 * `touch: false` records no sighting of the anchor folder, for a read that is not an open, for example a poll.
 */
export function fetchAnalysis(
    analysisId: string,
    query: { cwd: string; touch?: boolean },
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AnalysisDetail, ClientError> {
    const touch = query.touch === false ? "&touch=false" : "";
    return request<AnalysisDetail>("GET", `${analysisPath(analysisId)}?cwd=${encodeURIComponent(query.cwd)}${touch}`, {}, opts);
}

/** `PATCH {A}`: rename the analysis, or move it into another project. A move gives 409 `busy` while the analysis has work. */
export function updateAnalysis(
    analysisId: string,
    body: UpdateAnalysisRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<UpdateAnalysisResponse, ClientError> {
    return request<UpdateAnalysisResponse>("PATCH", analysisPath(analysisId), { body }, opts);
}

const folderUnreachable = z.object({ reason: z.literal("folder_unreachable" satisfies DeleteConflict["reason"]) });

/** Whether a delete was refused because the folder of the analysis cannot be reached. The person can say that the folder is lost. */
export function isFolderUnreachable(e: ClientError): boolean {
    return e.type === "http" && folderUnreachable.safeParse(e.body.details).success;
}

/** `DELETE {A}`: the ordered delete of the analysis. 409 `busy` while work holds the folder, and 409 `conflict` for a folder that cannot be reached, for kept files whose export failed, or for a provenance log that takes no erase. */
export function deleteAnalysis(
    analysisId: string,
    query: { workspace: WorkspaceDisposalMode; export: DeleteExportFormat; folder?: "lost" },
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<DeleteAnalysisResponse, ClientError> {
    return request<DeleteAnalysisResponse>(
        "DELETE",
        `${analysisPath(analysisId)}?workspace=${query.workspace}&export=${query.export}${query.folder === undefined ? "" : `&folder=${query.folder}`}`,
        {},
        opts,
    );
}

/** `POST {A}/output-dir`: make sure that the workspace folder exists, and give its path. The client opens it. */
export function createOutputDir(analysisId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<OutputDirView, ClientError> {
    return request<OutputDirView>("POST", `${analysisPath(analysisId)}/output-dir`, {}, opts);
}
