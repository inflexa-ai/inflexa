import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join, parse } from "node:path";
import { Hono } from "hono";
import { ok, okAsync } from "neverthrow";
import { z } from "zod";

import { createProject } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb, itemsOf } from "../../../test_support/db.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import type { ServerBoot } from "../../boot.ts";
import type { PoolRuntime, ServerEnv } from "../../http.ts";
import { sourceRoutes, type SourceRouteOpts } from "../sources.ts";

// The add route of the Local files on native Windows (project-sources, "The Local files work on native Windows"). The
// source rules read the real disk; the queue of the sources runs no pass, and the copy probe and the gates are idle.

/** No pass, no busy work, and a sources dir that links. */
const IDLE: SourceRouteOpts<PoolRuntime> = {
    busyReasons: () => Promise.resolve([]),
    copyProbe: { sourcesDir: "C:\\sources", links: () => Promise.resolve(true), deviceOf: () => Promise.resolve(1) },
    work: {
        firstRead: () => undefined,
        pass: () => Promise.resolve(ok({ kind: "gone" })),
        trash: () => Promise.resolve(true),
        progress: () => null,
        pending: () => false,
    },
    profiles: () => okAsync([]),
    sandboxRefusal: () => Promise.resolve(null),
};

/** A server with no runtime: the add route needs none, because the pass waits in its queue. */
const NO_RUNTIME: ServerBoot<PoolRuntime> = {
    state: () => ({
        version: "0.0.0-test",
        apiVersion: 1,
        startedAt: "2026-12-21T00:00:00.000Z",
        phase: "starting",
        boot: { attemptStartedAt: "2026-12-21T00:00:00.000Z", step: null, done: [] },
    }),
    runtime: () => null,
    start: () => Promise.resolve(),
};

const addedBody = z.looseObject({ items: z.array(z.object({ id: z.string(), path: z.string() })) });

function add(projectId: string, paths: string[]): Promise<Response> {
    const app = new Hono<ServerEnv<PoolRuntime>>();
    app.route("/api/v1/projects/:projectId/sources", sourceRoutes(NO_RUNTIME, IDLE));
    return Promise.resolve(
        app.request(`/api/v1/projects/${projectId}/sources`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paths }),
        }),
    );
}

describe.skipIf(process.platform !== "win32")("the add route of the Local files on win32", () => {
    let top = "";

    beforeEach(() => {
        freshDb();
        top = realTempDir("inflexa-sources-win32-");
    });

    afterEach(() => {
        rmSync(top, { recursive: true, force: true });
    });

    test("scenario: A win32 item keeps the case of the disk", async () => {
        const projectId = createProject({ name: asStr256("trial"), description: null, tags: [] })._unsafeUnwrap().id;
        const folder = join(top, "Data", "Trial");
        mkdirSync(folder, { recursive: true });

        const first = addedBody.parse(await jsonBody(add(projectId, [join(top, "data", "trial")])));
        const second = addedBody.parse(await jsonBody(add(projectId, [join(top, "DATA", "TRIAL")])));

        expect(first.items.map((item) => item.path)).toEqual([folder]);
        expect(second.items.map((item) => item.id)).toEqual(first.items.map((item) => item.id));
        expect(itemsOf(projectId).map((item) => item.path)).toEqual([folder]);
    });

    test("scenario: A drive root is refused", async () => {
        const projectId = createProject({ name: asStr256("trial"), description: null, tags: [] })._unsafeUnwrap().id;
        const root = parse(top).root;

        const response = await add(projectId, [root]);

        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ error: "validation_error", details: { path: root, rule: "root_or_home" } });
        expect(itemsOf(projectId)).toEqual([]);
    });
});
