import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { PassCause } from "../../../api/sources.ts";
import { addItems, insertAnchor } from "../../../db/primary_mutation.ts";
import { getAnalysis, getItemOverPath, getProjectDownloads } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { createAnalysis } from "../../../modules/analysis/analysis.ts";
import { holdProjectFolder } from "../../../modules/project/folders.ts";
import { freshDb, insertTestAnalysis, itemsOf } from "../../../test_support/db.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import type { ProjectId } from "../../../types/project.ts";
import { ok } from "neverthrow";

import { MAX_BODY_BYTES } from "../../http.ts";
import { projectRoutes } from "../projects.ts";
import { anyOf } from "../../../test_support/matchers.ts";

// The routes alone, with no app and no bearer check: `app.test.ts` covers those. A test that computes on a body
// parses the fields that it reads. A key beyond them stays on the parsed value. The queues of the sources are a
// list of the cleanups that a delete queued.
const removed: string[] = [];
/** How many times a delete asked for the removal of what Postgres holds of the deleted projects. */
let clears = 0;
/** The passes that a route queued. */
const passed: { sourceId: string; cause: PassCause }[] = [];
/** Whether the sources dir can link a file. */
let links = true;
const routes = projectRoutes({
    work: {
        remove: (sourceId) => {
            removed.push(sourceId);
            return Promise.resolve();
        },
        pass: (sourceId, cause) => {
            passed.push({ sourceId, cause });
            return Promise.resolve(ok({ kind: "gone" }));
        },
    },
    copyProbe: { sourcesDir: "/sources", links: () => Promise.resolve(links), deviceOf: () => Promise.resolve(1) },
    clearDeleted: () => {
        clears += 1;
    },
});

const projectBody = z.looseObject({ id: z.string(), name: z.string(), createdAt: z.string() });
const projectPageBody = z.looseObject({ projects: z.array(z.looseObject({ name: z.string(), analysisCount: z.number() })), hasMore: z.boolean() });

function post(body: unknown): Promise<Response> {
    return Promise.resolve(routes.request("/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

beforeEach(() => {
    freshDb();
    removed.length = 0;
    clears = 0;
    passed.length = 0;
    links = true;
});

describe("POST /api/v1/projects", () => {
    test("201 with the project; the name and each tag are trimmed, and a blank tag is dropped", async () => {
        const response = await post({ name: "  Acme ", description: "liver work", tags: [" rna ", "", "liver"] });
        expect(response.status).toBe(201);
        const project = projectBody.parse(await jsonBody(response));
        expect(project).toMatchObject({ name: "Acme", description: "liver work", tags: ["rna", "liver"] });
        expect(new Date(project.createdAt).toISOString()).toBe(project.createdAt);
    });

    test("409 `conflict` for a taken name", async () => {
        expect((await post({ name: "Acme" })).status).toBe(201);
        const response = await post({ name: "Acme" });
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "conflict", message: 'A project named "Acme" already exists.' });
    });

    test("400 `validation_error` for a blank name, a missing name, or a tag with a comma", async () => {
        const blank = await post({ name: "   " });
        expect(blank.status).toBe(400);
        expect(await blank.json()).toMatchObject({ error: "validation_error", message: "Invalid project name: must not be blank." });

        for (const body of [{}, { name: "x", tags: ["a,b"] }]) {
            const response = await post(body);
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ error: "validation_error", details: { fieldErrors: anyOf(Object) } });
        }
    });

    test("scenario: a body above the limit — 413 `body_too_large`, and no project exists", async () => {
        const name = "x".repeat(MAX_BODY_BYTES - '{"name":""}'.length + 1);

        const response = await post({ name });

        expect(response.status).toBe(413);
        expect((await errorBody(response)).error).toBe("body_too_large");
        expect(projectPageBody.parse(await jsonBody(routes.request("/"))).projects).toEqual([]);
    });

    test("400 `invalid_json` for a body that is not JSON", async () => {
        const response = await routes.request("/", { method: "POST", body: "{not json" });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_json" });
    });
});

describe("GET /api/v1/projects", () => {
    test("pages the projects newest first, each with its analysis count", async () => {
        const create = async (name: string): Promise<z.infer<typeof projectBody>> => projectBody.parse(await jsonBody(post({ name })));
        await create("first");
        await create("second");
        const third = await create("third");
        const now = Date.now();
        const anchorId = randomUUIDv7();
        insertAnchor({ id: anchorId, createdAt: now, updatedAt: now, cachedPath: "/tmp/a", markerWritten: false, lastSeen: now })._unsafeUnwrap();
        insertTestAnalysis({ id: randomUUIDv7(), createdAt: now, updatedAt: now, name: asStr256("a"), slug: "a", anchorId, projectId: third.id });

        const first = projectPageBody.parse(await jsonBody(routes.request("/?perPage=2")));
        expect(first.projects.map((p) => [p.name, p.analysisCount])).toEqual([
            ["third", 1],
            ["second", 0],
        ]);
        expect(first).toMatchObject({ total: 3, page: 0, perPage: 2, hasMore: true });

        const second = projectPageBody.parse(await jsonBody(routes.request("/?page=1&perPage=2")));
        expect(second.projects.map((p) => p.name)).toEqual(["first"]);
        expect(second.hasMore).toBe(false);
    });
});

describe("GET /api/v1/projects/:projectId", () => {
    test("gives the project with its analysis count", async () => {
        const project = projectBody.parse(await jsonBody(post({ name: "Liver", description: "rna" })));
        const now = Date.now();
        const anchorId = randomUUIDv7();
        insertAnchor({ id: anchorId, createdAt: now, updatedAt: now, cachedPath: "/tmp/a", markerWritten: false, lastSeen: now })._unsafeUnwrap();
        for (const slug of ["a", "b"]) {
            insertTestAnalysis({ id: randomUUIDv7(), createdAt: now, updatedAt: now, name: asStr256(slug), slug, anchorId, projectId: project.id });
        }

        const response = await routes.request(`/${project.id}`);

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ ...project, analysisCount: 2 });
    });

    test("gives the project by its name too, and 404 `not_found` for an unknown reference", async () => {
        const project = projectBody.parse(await jsonBody(post({ name: "trial-42" })));

        const byName = await routes.request(`/${project.name}`);
        expect(byName.status).toBe(200);
        expect(await jsonBody(byName)).toEqual({ ...project, analysisCount: 0 });

        const response = await routes.request("/nope");
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found", message: "Project not found." });
    });
});

describe("GET /api/v1/projects/of-folder", () => {
    let dir = "";
    beforeEach(() => {
        dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-pof-")));
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("gives the project of the nearest folder with a marker, also from a subfolder", async () => {
        const created = await awaitOk(createAnalysis({ cwd: dir, name: asStr256("qc") }));
        mkdirSync(join(dir, "raw", "lane1"), { recursive: true });

        for (const path of [dir, join(dir, "raw", "lane1")]) {
            const response = await routes.request(`/of-folder?path=${encodeURIComponent(path)}`);
            expect(response.status).toBe(200);
            expect(projectBody.parse(await jsonBody(response)).id).toBe(created.project.id);
        }
    });

    test("404 `not_found` for a folder with no marker at or above it", async () => {
        const response = await routes.request(`/of-folder?path=${encodeURIComponent(dir)}`);
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toMatchObject({ error: "not_found", message: `No folder at or above ${dir} holds an Inflexa analysis.` });
    });

    test("400 `validation_error` for a path that is not absolute, or no path", async () => {
        for (const query of ["?path=data", ""]) {
            const response = await routes.request(`/of-folder${query}`);
            expect(response.status).toBe(400);
            expect((await errorBody(response)).error).toBe("validation_error");
        }
    });
});

describe("the folders of a project", () => {
    let dir = "";
    let projectId: ProjectId;
    beforeEach(async () => {
        dir = join(realpathSync(mkdtempSync(join(tmpdir(), "inflexa-folder-"))), "trial");
        mkdirSync(dir);
        projectId = (await awaitOk(createAnalysis({ cwd: dir, name: asStr256("qc") }))).project.id;
    });
    afterEach(() => {
        rmSync(join(dir, ".."), { recursive: true, force: true });
    });

    const put = async (path: string, body: unknown): Promise<Response> =>
        routes.request(`/${path}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    test("scenario: The default folder — GET download-folder gives `downloads` in the project folder, and makes no folder", async () => {
        const response = await routes.request(`/${projectId}/download-folder`);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ path: join(dir, "downloads"), set: false });
        expect(existsSync(join(dir, "downloads"))).toBe(false);
    });

    test("PUT download-folder sets an existing folder, and GET gives it", async () => {
        const refs = join(dir, "..", "refs");
        mkdirSync(refs);

        const response = await put(`${projectId}/download-folder`, { path: refs });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ path: refs, set: true });
        expect(passed).toEqual([{ sourceId: getItemOverPath(projectId, refs)._unsafeUnwrap()?.sourceId ?? "", cause: "add" }]);
        expect(await (await routes.request(`/${projectId}/download-folder`)).json()).toEqual({ path: refs, set: true });
    });

    test("scenario: A folder that a rule refuses — 400 `validation_error`, and the setting does not change", async () => {
        for (const [path, rule] of [
            [homedir(), "root_or_home"],
            [join(dir, "absent"), "unresolved"],
        ] as const) {
            const response = await put(`${projectId}/download-folder`, { path });
            expect(response.status).toBe(400);
            expect(await errorBody(response)).toMatchObject({ error: "validation_error", details: { path, rule } });
        }
        expect(getProjectDownloads(projectId)._unsafeUnwrap()?.downloadDir).toBeNull();
    });

    test("409 `conflict` for a project with no folder, and 404 `not_found` for an unknown project", async () => {
        const bare = projectBody.parse(await jsonBody(post({ name: "bare" })));
        const conflict = await routes.request(`/${bare.id}/download-folder`);
        expect(conflict.status).toBe(409);
        expect((await errorBody(conflict)).message).toContain("inflexa project downloads set <folder>");

        expect((await routes.request("/nope/download-folder")).status).toBe(404);
        expect((await put("nope/download-folder", { path: dir })).status).toBe(404);
        expect((await put("nope/copy-answer", { copy: true })).status).toBe(404);
    });

    test("scenario: The question comes one time — a no stores the answer and queues no pass", async () => {
        const question = async (): Promise<unknown> => (await routes.request(`/${projectId}/copy-question`)).json();
        await awaitOk(holdProjectFolder(projectId));
        expect(await question()).toEqual({ copyWarning: null });
        links = false;
        expect(await question()).toEqual({ copyWarning: anyOf(String) });

        const response = await put(`${projectId}/copy-answer`, { copy: false });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ copyWarning: null });
        expect(await question()).toEqual({ copyWarning: null });
        expect(getItemOverPath(projectId, dir)._unsafeUnwrap()?.copyAllowed).toBe(false);
        expect(passed).toEqual([]);
    });

    test("scenario: A yes gives the consent to the project folder and queues the pass of the open", async () => {
        await awaitOk(holdProjectFolder(projectId));

        expect((await put(`${projectId}/copy-answer`, { copy: true })).status).toBe(200);

        const item = getItemOverPath(projectId, dir)._unsafeUnwrap();
        expect(item?.copyAllowed).toBe(true);
        expect(passed).toEqual([{ sourceId: item?.sourceId ?? "", cause: "chat_open" }]);
    });

    test("400 `validation_error` for an answer that is not a boolean", async () => {
        const response = await put(`${projectId}/copy-answer`, { copy: "yes" });
        expect(response.status).toBe(400);
        expect(getProjectDownloads(projectId)._unsafeUnwrap()?.copyAnswer).toBeNull();
    });
});

describe("DELETE /api/v1/projects/:projectId", () => {
    test("scenario: a project with two analyses gives 409 `conflict` with the count, and the project and its analyses stay", async () => {
        const project = projectBody.parse(await jsonBody(post({ name: "Liver" })));
        const now = Date.now();
        const anchorId = randomUUIDv7();
        insertAnchor({ id: anchorId, createdAt: now, updatedAt: now, cachedPath: "/tmp/a", markerWritten: false, lastSeen: now })._unsafeUnwrap();
        const analysisIds = ["a", "b"].map((slug) => {
            const id = randomUUIDv7();
            insertTestAnalysis({ id, createdAt: now, updatedAt: now, name: asStr256(slug), slug, anchorId, projectId: project.id });
            return id;
        });

        const response = await routes.request(`/${project.id}`, { method: "DELETE" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({
            error: "conflict",
            message: "The project holds 2 analyses. Move or delete its analyses first.",
            details: { analysisCount: 2 },
        });
        expect(projectBody.parse(await jsonBody(routes.request(`/${project.id}`))).id).toBe(project.id);
        expect(clears).toBe(0);
        expect(analysisIds.map((id) => getAnalysis(id)._unsafeUnwrap()?.projectId)).toEqual([project.id, project.id]);
    });

    test("scenario: The delete of an empty project deletes its source, whose cleanup is queued, a source of another project stays, and 404 after", async () => {
        const project = projectBody.parse(await jsonBody(post({ name: "Liver" })));
        const other = projectBody.parse(await jsonBody(post({ name: "Kidney" })));
        const shared = "/data/shared/ref";
        const own = addItems(
            project.id,
            [
                { id: randomUUIDv7(), path: "/data/liver/counts", isDir: true },
                { id: randomUUIDv7(), path: shared, isDir: true },
            ],
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();
        addItems(other.id, [{ id: randomUUIDv7(), path: shared, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();

        const deleted = await routes.request(`/${project.id}`, { method: "DELETE" });

        expect(deleted.status).toBe(200);
        expect(await deleted.json()).toEqual({ deleted: true });
        expect(removed).toEqual([own.sourceId ?? ""]);
        expect(clears).toBe(1);
        expect(itemsOf(other.id).map((item) => item.path)).toEqual([shared]);
        expect(itemsOf(project.id)).toEqual([]);
        expect((await routes.request(`/${project.id}`)).status).toBe(404);
        expect((await routes.request(`/${project.id}`, { method: "DELETE" })).status).toBe(404);
        expect(clears).toBe(1);
    });
});
