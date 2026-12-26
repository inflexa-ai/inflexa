import { isAbsolute } from "node:path";

import { Hono } from "hono";
import { z } from "zod";

import type { CopyQuestion, DeleteProjectResponse, DownloadFolderView, ProjectSummary, ProjectView } from "../../api/projects.ts";
import { describeSourceRule } from "../../api/sources.ts";
import { createProject, deleteProject, setCopyAnswer } from "../../db/primary_mutation.ts";
import { getProjectDownloads, getProjectOfAnchor, getProjectSource, getProjectWithCount, listProjectPage } from "../../db/primary_query.ts";
import { findMarkerUpwards } from "../../modules/anchor/marker.ts";
import { str256 } from "../../lib/types.ts";
import { clearDeletedProjects } from "../../modules/project/deleted_projects.ts";
import { changeDownloadFolder, copyQuestionOf, downloadFolderOf } from "../../modules/project/folders.ts";
import { DEFAULT_COPY_PROBE_OPTS, type CopyProbeOpts } from "../../modules/staging/link.ts";
import type { Project } from "../../types/project.ts";
import { absolutePath, apiError, internalError, listEnvelope, parsePage, readBody, type PoolRuntime, type ServerEnv } from "../http.ts";
import type { ServerBoot } from "../boot.ts";
import { sourceWork, type SourceWork } from "../source_queue.ts";

/** The body of `POST /api/v1/projects`. The db stores the tags comma-joined, thus a tag with a comma is refused here. */
const createProjectBody = z.object({
    name: z.string(),
    description: z.string().optional(),
    tags: z.array(z.string().refine((tag) => !tag.includes(","), "A tag must not hold a comma.")).optional(),
});

const downloadFolderBody = z.object({ path: absolutePath });
const copyAnswerBody = z.object({ copy: z.boolean() });

/** What the routes of the projects read and start beyond SQLite. Tests replace it. */
export type ProjectRouteOpts = {
    /** The queues of the sources: the delete of a project queues the cleanup of each source that no project holds after it, and a yes to a copy queues a pass. */
    readonly work: Pick<SourceWork, "remove" | "pass">;
    readonly copyProbe: CopyProbeOpts;
    /** Remove what Postgres holds of the deleted projects, in the background. The ready edge of the runtime does it for a delete before it. */
    readonly clearDeleted: () => void;
};

/** The production {@link ProjectRouteOpts}. */
export function projectRouteOpts(boot: ServerBoot<PoolRuntime>): ProjectRouteOpts {
    return {
        work: sourceWork,
        copyProbe: DEFAULT_COPY_PROBE_OPTS,
        clearDeleted: () => {
            const runtime = boot.runtime();
            if (runtime !== null) void clearDeletedProjects(runtime.pool);
        },
    };
}

/** The routes under `/api/v1/projects` (draft 2.2). They need no runtime. */
export function projectRoutes(opts: ProjectRouteOpts): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();

    routes.get("/", (c) => {
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        return listProjectPage({ limit: page.perPage, offset: page.page * page.perPage }).match(
            ({ items, total }) =>
                c.json(
                    listEnvelope(
                        "projects",
                        items.map((item): ProjectSummary => ({ ...toProjectView(item.project), analysisCount: item.analysisCount })),
                        total,
                        page,
                    ),
                ),
            (e) => internalError(c, e, "list the projects"),
        );
    });

    // The project of the nearest folder at or above `path` that has a marker: the default project of a command of the
    // sources. A read: it records no sighting and heals nothing.
    routes.get("/of-folder", async (c) => {
        const path = c.req.query("path");
        if (path === undefined || !isAbsolute(path)) {
            return apiError(c, "validation_error", "`path` must be an absolute path.", { fieldErrors: { path: ["The path must be absolute."] } });
        }
        const found = await findMarkerUpwards(path);
        if (found.isErr()) return internalError(c, found.error, "read the marker of the folder");
        if (found.value === null) return apiError(c, "not_found", `No folder at or above ${path} holds an Inflexa analysis.`);
        const project = getProjectOfAnchor(found.value.marker.anchorId);
        if (project.isErr()) return internalError(c, project.error, "read the project of the folder");
        if (project.value === null) return apiError(c, "not_found", `The folder ${found.value.dir} has no project.`);
        return c.json(toProjectView(project.value) satisfies ProjectView);
    });

    routes.get("/:projectId", (c) =>
        getProjectWithCount(c.req.param("projectId")).match(
            (found) =>
                found === null
                    ? apiError(c, "not_found", "Project not found.")
                    : c.json({ ...toProjectView(found.project), analysisCount: found.analysisCount } satisfies ProjectSummary),
            (e) => internalError(c, e, "read the project"),
        ),
    );

    routes.get("/:projectId/download-folder", async (c) => {
        const settings = getProjectDownloads(c.req.param("projectId"));
        if (settings.isErr()) return internalError(c, settings.error, "read the download folder");
        if (settings.value === null) return apiError(c, "not_found", "Project not found.");
        return (await downloadFolderOf(settings.value, null)).match(
            ({ path, set }) => c.json({ path, set } satisfies DownloadFolderView),
            (e) => (e.type === "folder_unusable" ? apiError(c, "conflict", e.message) : internalError(c, e, "read the download folder")),
        );
    });

    routes.put("/:projectId/download-folder", async (c) => {
        const body = await readBody(c, downloadFolderBody);
        if (body.isErr()) return body.error;
        const given = body.value.path;
        return (await changeDownloadFolder(c.req.param("projectId"), given)).match(
            (changed) => {
                if (changed === null) return apiError(c, "not_found", "Project not found.");
                if (changed.addedTo !== null) void opts.work.pass(changed.addedTo, "add");
                return c.json({ path: changed.path, set: true } satisfies DownloadFolderView);
            },
            (e) => {
                if (e.type !== "refused") return internalError(c, e, "set the download folder");
                const reason = e.rule === "not_a_folder" ? "the path is a file, not a folder." : describeSourceRule(e.rule);
                return apiError(c, "validation_error", `${given}: ${reason}`, { path: given, rule: e.rule });
            },
        );
    });

    routes.get("/:projectId/copy-question", async (c) =>
        (await copyQuestionOf(c.req.param("projectId"), opts.copyProbe)).match(
            (copyWarning) => c.json({ copyWarning } satisfies CopyQuestion),
            (e) => internalError(c, e, "read the copy question"),
        ),
    );

    routes.put("/:projectId/copy-answer", async (c) => {
        const projectId = c.req.param("projectId");
        const body = await readBody(c, copyAnswerBody);
        if (body.isErr()) return body.error;
        const stored = setCopyAnswer(projectId, body.value.copy);
        if (stored.isErr()) return internalError(c, stored.error, "store the copy answer");
        if (stored.value === 0) return apiError(c, "not_found", "Project not found.");
        const source = getProjectSource(projectId);
        if (source.isErr()) return internalError(c, source.error, "read the source of the project");
        // The open of the chat asked the question, thus its pass continues here and the first profile needs no message.
        if (body.value.copy && source.value !== null) void opts.work.pass(source.value.source.id, "chat_open");
        return c.json({ copyWarning: null } satisfies CopyQuestion);
    });

    routes.post("/", async (c) => {
        const body = await readBody(c, createProjectBody);
        if (body.isErr()) return body.error;
        const name = str256(body.value.name);
        if (name.isErr()) {
            const reason = name.error === "empty" ? "must not be blank" : "must be at most 256 characters";
            return apiError(c, "validation_error", `Invalid project name: ${reason}.`, { fieldErrors: { name: [reason] } });
        }
        const tags = (body.value.tags ?? []).map((tag) => tag.trim()).filter(Boolean);
        return createProject({ name: name.value, description: body.value.description ?? null, tags }).match(
            (project) => c.json(toProjectView(project), 201),
            (e) =>
                e.type === "constraint_violation" && e.constraint === "unique"
                    ? apiError(c, "conflict", `A project named "${name.value}" already exists.`)
                    : internalError(c, e, "create a project"),
        );
    });

    // The foreign key of `analyses.project_id` refuses the delete of a project with an analysis, in the delete
    // statement itself. The count is read after the refusal, for the message only.
    routes.delete("/:projectId", (c) => {
        const projectId = c.req.param("projectId");
        const deleted = deleteProject(projectId);
        if (deleted.isOk()) {
            for (const sourceId of deleted.value.deletedSourceIds) void opts.work.remove(sourceId);
            if (deleted.value.deleted === 0) return apiError(c, "not_found", "Project not found.");
            opts.clearDeleted();
            return c.json({ deleted: true } satisfies DeleteProjectResponse);
        }
        if (deleted.error.type !== "project_not_empty") return internalError(c, deleted.error, "delete a project");
        const count = getProjectWithCount(projectId).match(
            (found) => found?.analysisCount ?? 0,
            () => 0,
        );
        return apiError(c, "conflict", `The project holds ${count === 1 ? "1 analysis" : `${count} analyses`}. Move or delete its analyses first.`, {
            analysisCount: count,
        });
    });

    return routes;
}

/** The wire form of a project row. */
export function toProjectView(project: Project): ProjectView {
    return {
        id: project.id,
        createdAt: new Date(project.createdAt).toISOString(),
        updatedAt: new Date(project.updatedAt).toISOString(),
        name: project.name,
        description: project.description,
        tags: project.tags,
        anchorId: project.anchorId,
    };
}
