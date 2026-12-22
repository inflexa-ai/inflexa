import type { ResultAsync } from "neverthrow";

import type { PageQuery } from "../api/common.ts";
import type {
    CopyAnswerRequest,
    CopyQuestion,
    CreateProjectRequest,
    DeleteProjectResponse,
    DownloadFolderView,
    ProjectList,
    ProjectSummary,
    ProjectView,
    SetDownloadFolderRequest,
} from "../api/projects.ts";
import { DEFAULT_CLIENT_OPTS, request, type ClientError, type ClientOpts } from "./api.ts";

/** `GET /api/v1/projects`: one page of the projects, newest first, each with its analysis count. */
export function fetchProjects(page: PageQuery, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ProjectList, ClientError> {
    return request<ProjectList>("GET", `/api/v1/projects?page=${page.page}&perPage=${page.perPage}`, {}, opts);
}

/** `POST /api/v1/projects`: make a project. 409 `conflict` for a taken name, 400 `validation_error` for a blank or long name. */
export function createProject(body: CreateProjectRequest, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ProjectView, ClientError> {
    return request<ProjectView>("POST", "/api/v1/projects", { body }, opts);
}

/** `GET /api/v1/projects/:projectRef`: one project by id or by name, with its analysis count. 404 `not_found` when none matches. */
export function fetchProject(ref: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ProjectSummary, ClientError> {
    return request<ProjectSummary>("GET", `/api/v1/projects/${encodeURIComponent(ref)}`, {}, opts);
}

/** `DELETE /api/v1/projects/:projectId`: remove an empty project and detach its sources. 409 `conflict` while it holds an analysis, and 404 `not_found` for an unknown id. */
export function deleteProject(projectId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DeleteProjectResponse, ClientError> {
    return request<DeleteProjectResponse>("DELETE", `/api/v1/projects/${encodeURIComponent(projectId)}`, {}, opts);
}

/** `GET {P}/download-folder`: where the downloads of the project go. 409 `conflict` when the project has no folder that can hold them. */
export function fetchDownloadFolder(projectId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DownloadFolderView, ClientError> {
    return request<DownloadFolderView>("GET", `/api/v1/projects/${encodeURIComponent(projectId)}/download-folder`, {}, opts);
}

/** `PUT {P}/download-folder`: set the download folder to an existing folder. 400 `validation_error` for a path that a source rule refuses. */
export function setDownloadFolder(projectId: string, path: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DownloadFolderView, ClientError> {
    const body: SetDownloadFolderRequest = { path };
    return request<DownloadFolderView>("PUT", `/api/v1/projects/${encodeURIComponent(projectId)}/download-folder`, { body }, opts);
}

/** `GET {P}/copy-question`: the copy warning that waits for an answer of a person, or `null`. */
export function fetchCopyQuestion(projectId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CopyQuestion, ClientError> {
    return request<CopyQuestion>("GET", `/api/v1/projects/${encodeURIComponent(projectId)}/copy-question`, {}, opts);
}

/** `PUT {P}/copy-answer`: the one answer of a person about a copy of the files of the project. */
export function answerCopyQuestion(projectId: string, copy: boolean, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CopyQuestion, ClientError> {
    const body: CopyAnswerRequest = { copy };
    return request<CopyQuestion>("PUT", `/api/v1/projects/${encodeURIComponent(projectId)}/copy-answer`, { body }, opts);
}
