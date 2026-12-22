import type { ListEnvelope } from "./common.ts";

/** A project on the wire. Timestamps are ISO 8601. */
export type ProjectView = {
    id: string;
    createdAt: string;
    updatedAt: string;
    /** Unique over all projects. */
    name: string;
    description: string | null;
    tags: string[];
    /** The id of the home folder of the project, or `null` for a project with no folder. */
    anchorId: string | null;
};

/** A project of the list, with the count of the analyses under it. */
export type ProjectSummary = ProjectView & {
    analysisCount: number;
};

/** The body of `POST /api/v1/projects`. The server trims the name and each tag, and drops a blank tag. A tag must not hold a comma. */
export type CreateProjectRequest = {
    name: string;
    description?: string;
    tags?: string[];
};

/** The body of `GET /api/v1/projects`: newest first. */
export type ProjectList = ListEnvelope<"projects", ProjectSummary>;

/**
 * The body of a `DELETE /api/v1/projects/:projectId` response. A project with analyses gives 409 `conflict` with
 * `details.analysisCount` instead.
 */
export type DeleteProjectResponse = {
    deleted: true;
};

/** The body of `GET` and `PUT /api/v1/projects/:projectId/download-folder`: where the downloads of the project go. */
export type DownloadFolderView = {
    path: string;
    /** True when a person set the folder. False for the default folder, which the first download makes. */
    set: boolean;
};

/** The body of `PUT /api/v1/projects/:projectId/download-folder`: the absolute path of an existing folder. */
export type SetDownloadFolderRequest = { path: string };

/** The body of `GET /api/v1/projects/:projectId/copy-question`: the copy warning that waits for an answer of a person, or `null`. */
export type CopyQuestion = { copyWarning: string | null };

/** The body of `PUT /api/v1/projects/:projectId/copy-answer`. A yes covers the project folder and the download folder. */
export type CopyAnswerRequest = { copy: boolean };
