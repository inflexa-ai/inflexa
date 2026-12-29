import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { Hono } from "hono";
import { ok, okAsync } from "neverthrow";
import { z } from "zod";

import type { BusyReason } from "../../../api/analyses.ts";
import type { PassCause, PassReport } from "../../../api/sources.ts";
import { addItems, createProject, insertAnchor, setStandingItem, writeSourceState } from "../../../db/primary_mutation.ts";
import { listItemsOfSource, listTombstones, TOMBSTONES_FROM_START } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { lockProjects } from "../../../modules/project/project.ts";
import type { PassOutcome, PassProgress } from "../../../modules/staging/pass.ts";
import { freshDb, insertTestAnalysis, itemsOf } from "../../../test_support/db.ts";
import { stringContaining } from "../../../test_support/matchers.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { readRuntime } from "../../../test_support/fake_pool.ts";
import { idleBoot } from "../../../test_support/server.ts";
import type { Project } from "../../../types/project.ts";
import type { ServerBoot } from "../../boot.ts";
import type { PoolRuntime, ServerEnv } from "../../http.ts";
import { sourceRoutes, type SourceRouteOpts } from "../sources.ts";
import { NO_PROOF } from "../../../test_support/source_store.ts";

// The routes under their mount path, with no bearer check. The busy gate reads the turn registry and Postgres, the
// copy probe reads the file system of the sources dir, and the queues of the sources run passes, thus each is a fake
// here. The fake queue records each pass and each trash of an entry, and gives the progress that a test sets.

const queued: {
    passes: [string, PassCause][];
    trashed: [string, string][];
    progress: Map<string, PassProgress>;
    pending: Set<string>;
    gates: string[];
} = {
    passes: [],
    trashed: [],
    progress: new Map(),
    pending: new Set(),
    gates: [],
};

/** A queue of the sources that runs no pass: a pass writes the state that `onPass` gives, and gives `outcome`. */
function fakeWork(onPass: (sourceId: string) => void = () => undefined, outcome: PassOutcome = { kind: "gone" }): SourceRouteOpts<PoolRuntime>["work"] {
    return {
        pass: (sourceId, cause) => {
            queued.passes.push([sourceId, cause]);
            onPass(sourceId);
            return Promise.resolve(ok(outcome));
        },
        firstRead: () => undefined,
        trash: (sourceId, entry) => {
            queued.trashed.push([sourceId, entry]);
            return Promise.resolve(true);
        },
        progress: (sourceId) => queued.progress.get(sourceId) ?? null,
        pending: (sourceId) => queued.pending.has(sourceId),
    };
}

const IDLE: SourceRouteOpts<PoolRuntime> = {
    busyReasons: () => Promise.resolve([]),
    copyProbe: { sourcesDir: "/sources", links: () => Promise.resolve(true), deviceOf: () => Promise.resolve(1) },
    work: fakeWork(),
    profiles: () => okAsync([]),
    sandboxRefusal: (sourceId) => {
        queued.gates.push(sourceId);
        return Promise.resolve(null);
    },
};

// The routes pass the pool to no read: the queue is a fake.
const standInPool: Querier = { query: () => Promise.reject(new Error("the route must not query the pool")) };
const readyBoot: ServerBoot<PoolRuntime> = {
    state: () => ({
        version: "0.0.0-test",
        apiVersion: 1,
        startedAt: "2026-10-02T00:00:00.000Z",
        phase: "ready",
        connection: { provider: "anthropic", mode: "cliproxy", model: "m" },
    }),
    runtime: () => readRuntime(standInPool),
    start: () => Promise.resolve(),
};

function appWith(opts: SourceRouteOpts<PoolRuntime> = IDLE, boot: ServerBoot<PoolRuntime> = idleBoot<PoolRuntime>()): Hono<ServerEnv<PoolRuntime>> {
    const app = new Hono<ServerEnv<PoolRuntime>>();
    app.route("/api/v1/projects/:projectId/sources", sourceRoutes(boot, opts));
    return app;
}

/** A report of a pass with the counts that a test gives. */
function reportOf(counts: Partial<PassReport["counts"]> = {}): PassReport {
    return {
        cause: "add",
        endedAt: "2026-12-16T10:00:00.000Z",
        counts: { files: 3, staged: 3, unchanged: 0, removed: 0, kept: 0, copied: 0, copiedBytes: 0, ...counts },
        paths: {},
    };
}

function post(app: Hono<ServerEnv<PoolRuntime>>, url: string, body: unknown): Promise<Response> {
    return Promise.resolve(app.request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

const sourceView = z.looseObject({
    id: z.string(),
    kind: z.literal("local"),
    name: z.string(),
    state: z.looseObject({ kind: z.string() }),
    itemCount: z.number(),
    stagedBytes: z.number(),
    copyWarning: z.string().nullable(),
    lastPassCounts: z.record(z.string(), z.number()).nullable(),
    profile: z.looseObject({ status: z.string() }).nullable().optional(),
    workPending: z.boolean(),
});
const sourceList = z.looseObject({ sources: z.array(sourceView), total: z.number() });
const itemList = z.looseObject({
    items: z.array(z.object({ id: z.string(), entry: z.string(), path: z.string(), isDir: z.boolean(), state: z.looseObject({ kind: z.string() }) })),
    total: z.number(),
});
/** The detail of one source: a source view with the report of its last pass. */
const detailBody = z.looseObject({ lastPass: z.looseObject({ cause: z.string(), counts: z.record(z.string(), z.number()) }).nullable() });
const addedBody = z.looseObject({
    sourceId: z.string(),
    items: z.array(z.object({ id: z.string(), path: z.string(), entry: z.string(), isDir: z.boolean() })),
    copyWarning: z.string().optional(),
});

const created: string[] = [];

/** A real folder under its physical path, which the source rules let in. */
function tmp(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-sources-")));
    created.push(dir);
    return dir;
}

function project(name = "trial"): Project {
    return createProject({ name: asStr256(name), description: null, tags: [] })._unsafeUnwrap();
}

/** Add the folder `path` to the Local files of the project with no source rule, as migration 14 can leave an item. */
function addRaw(projectId: string, path: string): { sourceId: string; itemId: string } {
    const outcome = addItems(projectId, [{ id: randomUUIDv7(), path, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
    const item = outcome.items[0];
    if (outcome.sourceId === null || item === undefined) throw new Error(`no add of ${path}`);
    return { sourceId: outcome.sourceId, itemId: item.id };
}

beforeEach(() => {
    freshDb();
    queued.passes = [];
    queued.trashed = [];
    queued.progress.clear();
    queued.pending.clear();
    queued.gates = [];
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

describe("GET /api/v1/projects/:projectId/sources", () => {
    test("scenario: A new folder project has no source", async () => {
        const p = project();

        const list = sourceList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources`)));

        expect(list).toMatchObject({ sources: [], total: 0 });
    });

    test("gives the Local files source with its state, its item count, and the counts of the last pass", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");
        addRaw(p.id, "/data/trial/b");
        writeSourceState(sourceId, { stagedBytes: 3, reportJson: JSON.stringify(reportOf()), ...NO_PROOF, items: [] })._unsafeUnwrap();

        const list = sourceList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources`)));

        expect(list.sources).toHaveLength(1);
        expect(list.sources[0]).toMatchObject({ id: sourceId, name: "Local files", state: { kind: "ready" }, itemCount: 2, stagedBytes: 3, copyWarning: null });
        expect(list.sources[0]?.lastPassCounts).toMatchObject({ files: 3, staged: 3 });
    });

    test("a pass that runs shows `staging` with its progress, and a last report with a copy gives the copy warning", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");
        writeSourceState(sourceId, {
            ...NO_PROOF,
            stagedBytes: 3,
            reportJson: JSON.stringify(reportOf({ copied: 2, copiedBytes: 2 })),
            items: [],
        })._unsafeUnwrap();
        queued.progress.set(sourceId, { done: 1, total: null });

        const [view] = sourceList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources`))).sources;

        expect(view?.state).toEqual({ kind: "staging", done: 1, total: 3 });
        expect(view?.copyWarning).toContain("copied 2 files that it could not link");
    });

    test("a last report with uncopied files gives the warning that asks for an add again", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");
        writeSourceState(sourceId, {
            ...NO_PROOF,
            stagedBytes: 3,
            reportJson: JSON.stringify(reportOf({ copied: 1, uncopied: 2 })),
            items: [],
        })._unsafeUnwrap();

        const [view] = sourceList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources`))).sources;

        expect(view?.copyWarning).toContain("did not copy 2 files that it could not link");
    });

    test("names the project by its name, and 404 `not_found` for an unknown project", async () => {
        project("trial");

        expect((await appWith().request("/api/v1/projects/trial/sources")).status).toBe(200);
        const response = await appWith().request("/api/v1/projects/gone/sources");
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
    });
});

describe("GET /api/v1/projects/:projectId/sources/:sourceId/items", () => {
    test("gives the items in the order of their entries, with the state of their last pass or of the string rules", async () => {
        const p = project();
        const { sourceId, itemId: staged } = addRaw(p.id, "/data/trial/b");
        const { itemId: hidden } = addRaw(p.id, "/data/.hidden");
        const { itemId: fresh } = addRaw(p.id, "/data/trial/a");
        writeSourceState(sourceId, {
            ...NO_PROOF,
            stagedBytes: 1,
            reportJson: JSON.stringify(reportOf()),
            items: [
                {
                    itemId: staged,
                    state: "staged",
                    rule: null,
                    reason: null,
                    stagedFiles: 1,
                    stagedBytes: 1,
                    skippedFiles: 2,
                    refusedFiles: 0,
                    uncopiedFiles: 0,
                },
            ],
        })._unsafeUnwrap();

        const list = itemList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources/${sourceId}/items?page=0&perPage=2`)));

        expect(list.total).toBe(3);
        expect(list.items).toEqual([
            { id: hidden, entry: ".hidden", path: "/data/.hidden", isDir: true, state: { kind: "refused", rule: "dot_segment" } },
            { id: fresh, entry: "a", path: "/data/trial/a", isDir: true, state: { kind: "new" } },
        ]);
        const next = itemList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources/${sourceId}/items?page=1&perPage=2`)));
        expect(next.items.map((item) => [item.entry, item.state])).toEqual([
            ["b", { kind: "ready", stagedFiles: 1, stagedBytes: 1, skippedFiles: 2, refusedFiles: 0, uncopiedFiles: 0 }],
        ]);
    });

    test("404 `not_found` for a source of another project", async () => {
        const p = project("trial");
        const other = project("cohort");
        const { sourceId } = addRaw(other.id, "/data/trial/a");

        expect((await appWith().request(`/api/v1/projects/${p.id}/sources/${sourceId}/items`)).status).toBe(404);
    });
});

describe("POST /api/v1/projects/:projectId/sources", () => {
    test("scenarios: The first add makes the Local files source, and a clash gets the name of the parent folder; a second add of a path keeps its item", async () => {
        const p = project();
        const x = tmp();
        const y = tmp();
        writeFileSync(join(x, "counts.csv"), "a");
        writeFileSync(join(y, "counts.csv"), "b");

        const first = addedBody.parse(await jsonBody(post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [join(x, "counts.csv")] })));
        const second = addedBody.parse(
            await jsonBody(post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [join(y, "counts.csv"), join(x, "counts.csv")] })),
        );

        const xName = x.slice(x.lastIndexOf("/") + 1);
        const yName = y.slice(y.lastIndexOf("/") + 1);
        expect(first.items.map((item) => item.entry)).toEqual([`${xName}/counts.csv`]);
        expect(second.sourceId).toBe(first.sourceId);
        expect(second.items.map((item) => item.entry)).toEqual([`${yName}/counts.csv`, `${xName}/counts.csv`]);
        expect(second.items[1]?.id).toBe(first.items[0]?.id);
        expect(first.copyWarning).toBeUndefined();
        expect(queued.passes).toEqual([
            [first.sourceId, "add"],
            [first.sourceId, "add"],
        ]);
    });

    test("scenario: An add with a warning and no consent adds nothing; with `copy` that names the warned path it adds the item with the consent", async () => {
        const p = project();
        const dir = tmp();
        const copying = appWith({ ...IDLE, copyProbe: { ...IDLE.copyProbe, deviceOf: (path) => Promise.resolve(path === dir ? 2 : 1) } });

        for (const body of [{ paths: [dir] }, { paths: [dir], copy: [] }]) {
            const refused = await post(copying, `/api/v1/projects/${p.id}/sources`, body);
            expect(refused.status).toBe(409);
            const error = await errorBody(refused);
            expect(error).toMatchObject({ error: "conflict", details: { copyWarning: stringContaining("another volume"), copyPaths: [dir] } });
        }
        expect(itemsOf(p.id)).toEqual([]);
        expect(queued.passes).toEqual([]);

        const added = addedBody.parse(await jsonBody(post(copying, `/api/v1/projects/${p.id}/sources`, { paths: [dir], copy: [dir] })));

        expect(added.copyWarning).toContain("another volume");
        expect(
            listItemsOfSource(added.sourceId, "", 10)
                ._unsafeUnwrap()
                .map((item) => [item.path, item.copyAllowed]),
        ).toEqual([[dir, true]]);
        expect(queued.passes).toEqual([[added.sourceId, "add"]]);
    });

    test("the consent covers only the paths that the warning names: an add with no warning stores none, also when `copy` names the path", async () => {
        const p = project();
        const other = tmp();
        const clean = tmp();
        const copying = appWith({ ...IDLE, copyProbe: { ...IDLE.copyProbe, deviceOf: (path) => Promise.resolve(path === other ? 2 : 1) } });

        const added = addedBody.parse(await jsonBody(post(copying, `/api/v1/projects/${p.id}/sources`, { paths: [other, clean], copy: [other, clean] })));
        await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [clean], copy: [clean] });

        const consent = new Map(
            listItemsOfSource(added.sourceId, "", 10)
                ._unsafeUnwrap()
                .map((item) => [item.path, item.copyAllowed]),
        );
        expect(consent).toEqual(
            new Map([
                [other, true],
                [clean, false],
            ]),
        );
    });

    test("scenario: An add again of an item with uncopied files asks for the consent, and the probe warns", async () => {
        const p = project();
        const dir = tmp();
        const first = addedBody.parse(await jsonBody(post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [dir] })));
        const itemId = first.items[0]?.id ?? "";
        writeSourceState(first.sourceId, {
            ...NO_PROOF,
            stagedBytes: 0,
            reportJson: JSON.stringify(reportOf({ uncopied: 2 })),
            items: [{ itemId, state: "staged", rule: null, reason: null, stagedFiles: 0, stagedBytes: 0, skippedFiles: 2, refusedFiles: 0, uncopiedFiles: 2 }],
        })._unsafeUnwrap();

        const probe = z
            .object({ copyWarning: z.string(), copyPaths: z.array(z.string()) })
            .parse(await jsonBody(post(appWith(), `/api/v1/projects/${p.id}/sources/link-probe`, { paths: [dir] })));
        expect(probe.copyWarning).toContain(dir);
        expect(probe.copyPaths).toEqual([dir]);
        expect((await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [dir] })).status).toBe(409);
        expect((await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [dir], copy: probe.copyPaths })).status).toBe(201);
        expect(
            listItemsOfSource(first.sourceId, "", 10)
                ._unsafeUnwrap()
                .map((item) => item.copyAllowed),
        ).toEqual([true]);
    });

    test("a `copy` that misses a path of the warning is 409 with the paths of the new warning, and the add writes nothing", async () => {
        const p = project();
        const shown = tmp();
        const later = tmp();
        const copying = appWith({ ...IDLE, copyProbe: { ...IDLE.copyProbe, deviceOf: (path) => Promise.resolve(path === shown || path === later ? 2 : 1) } });

        const refused = await post(copying, `/api/v1/projects/${p.id}/sources`, { paths: [shown, later], copy: [shown] });

        expect(refused.status).toBe(409);
        expect(await errorBody(refused)).toMatchObject({ error: "conflict", details: { copyPaths: [shown, later] } });
        expect(itemsOf(p.id)).toEqual([]);
        expect(queued.passes).toEqual([]);
    });

    test("400 `validation_error` with the path and the rule for a path that a rule refuses, and the project has no item", async () => {
        const p = project();
        const dir = tmp();
        writeFileSync(join(dir, ".env"), "SECRET=1");

        const response = await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [dir, join(dir, ".env")] });

        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ error: "validation_error", details: { path: join(dir, ".env"), rule: "dot_segment" } });
        expect(itemsOf(p.id)).toEqual([]);
    });

    test("404 `not_found` for an unknown project, and no item is written", async () => {
        const response = await post(appWith(), "/api/v1/projects/gone/sources", { paths: [tmp()] });

        expect(response.status).toBe(404);
        expect(queued.passes).toEqual([]);
    });
});

describe("POST /api/v1/projects/:projectId/sources/:sourceId/refresh", () => {
    test("waits for the pass of the source, then gives the source with the report of that pass", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");
        const work = fakeWork((id) => writeSourceState(id, { stagedBytes: 3, reportJson: JSON.stringify(reportOf()), ...NO_PROOF, items: [] })._unsafeUnwrap());

        const response = await appWith({ ...IDLE, work }, readyBoot).request(`/api/v1/projects/${p.id}/sources/${sourceId}/refresh`, { method: "POST" });

        expect(response.status).toBe(200);
        expect(queued.passes).toEqual([[sourceId, "refresh"]]);
        expect(detailBody.parse(await jsonBody(response)).lastPass).toEqual(reportOf());
    });

    test("gives `null` for the report of a source whose pass gave none", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");

        const response = await appWith(IDLE, readyBoot).request(`/api/v1/projects/${p.id}/sources/${sourceId}/refresh`, { method: "POST" });

        expect(detailBody.parse(await jsonBody(response)).lastPass).toBeNull();
    });

    test("404 `not_found` for a source of another project, and no pass runs", async () => {
        const { sourceId } = addRaw(project("cohort").id, "/data/trial/a");

        const response = await appWith(IDLE, readyBoot).request(`/api/v1/projects/${project("trial").id}/sources/${sourceId}/refresh`, { method: "POST" });

        expect(response.status).toBe(404);
        expect(await errorBody(response)).toMatchObject({ error: "not_found" });
        expect(queued.passes).toEqual([]);
    });

    test("scenario: a refresh with no sandbox image answers 409 `conflict` with the line of the gate", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");
        const pending: PassOutcome = { kind: "passed", report: reportOf(), pending: true, retagged: false, sight: { isLost: false, recordChanges: 0 } };
        const opts = { ...IDLE, work: fakeWork(undefined, pending), sandboxRefusal: () => Promise.resolve("The sandbox image is not installed.") };

        const response = await appWith(opts, readyBoot).request(`/api/v1/projects/${p.id}/sources/${sourceId}/refresh`, { method: "POST" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ error: "conflict", message: "The sandbox image is not installed." });
    });

    test("503 `unavailable` before the runtime is ready, because a pass needs the Postgres of the runtime", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");

        const response = await appWith().request(`/api/v1/projects/${p.id}/sources/${sourceId}/refresh`, { method: "POST" });

        expect(response.status).toBe(503);
        expect(queued.passes).toEqual([]);
    });
});

describe("DELETE /api/v1/projects/:projectId/sources/:sourceId/items/:itemId", () => {
    test("scenario: A removed item is not mounted by the next work: the tombstone, the trash of its entry, then a pass", async () => {
        const p = project();
        const { sourceId, itemId } = addRaw(p.id, "/data/trial/a");
        addRaw(p.id, "/data/trial/b");

        const response = await appWith().request(`/api/v1/projects/${p.id}/sources/${sourceId}/items/${itemId}`, { method: "DELETE" });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ removed: true });
        expect(itemsOf(p.id).map((item) => item.path)).toEqual(["/data/trial/b"]);
        expect(
            listTombstones(sourceId, TOMBSTONES_FROM_START, 10)
                ._unsafeUnwrap()
                .map((tombstone) => tombstone.id),
        ).toEqual([itemId]);
        expect(queued.trashed).toEqual([[sourceId, "a"]]);
        expect(queued.passes).toEqual([[sourceId, "remove"]]);
        const again = await appWith().request(`/api/v1/projects/${p.id}/sources/${sourceId}/items/${itemId}`, { method: "DELETE" });
        expect(again.status).toBe(404);
    });

    test("scenario: The project folder stays — a remove of the standing item answers 409 `conflict`", async () => {
        const p = project();
        const standing = setStandingItem(p.id, { id: randomUUIDv7(), path: "/data/trial", isDir: true }, randomUUIDv7())._unsafeUnwrap();

        const response = await appWith().request(`/api/v1/projects/${p.id}/sources/${standing.sourceId}/items/${standing.itemId}`, { method: "DELETE" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({
            error: "conflict",
            message: "The project folder stays in the Local files of its project. It cannot be removed.",
        });
        expect(itemsOf(p.id).map((item) => item.path)).toEqual(["/data/trial"]);
        expect(queued).toMatchObject({ trashed: [], passes: [] });
    });

    test("scenario: A remove during a run answers 409 `busy` with the reasons, and the item stays", async () => {
        const p = project();
        const now = Date.now();
        insertAnchor({ id: "anchor-1", createdAt: now, updatedAt: now, cachedPath: "/data/trial", markerWritten: false, lastSeen: now })._unsafeUnwrap();
        const analysisId = randomUUIDv7();
        insertTestAnalysis({ id: analysisId, createdAt: now, updatedAt: now, name: asStr256("qc"), slug: "qc", anchorId: "anchor-1", projectId: p.id });
        const { sourceId, itemId } = addRaw(p.id, "/data/trial/a");
        const asked: string[][] = [];
        const busy = appWith({
            ...IDLE,
            busyReasons: (ids) => {
                asked.push([...ids]);
                return Promise.resolve<BusyReason[]>(["run"]);
            },
        });

        const response = await busy.request(`/api/v1/projects/${p.id}/sources/${sourceId}/items/${itemId}`, { method: "DELETE" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({
            error: "busy",
            message: "Cannot remove an item while a run is in flight in the project.",
            details: { reasons: ["run"] },
        });
        expect(asked).toEqual([[analysisId]]);
        expect(itemsOf(p.id).map((item) => item.id)).toEqual([itemId]);
        expect(queued.trashed).toEqual([]);
    });

    test("waits for the lock of the project", async () => {
        const p = project();
        const { sourceId, itemId } = addRaw(p.id, "/data/trial/a");
        const release = await lockProjects([p.id]);
        let settled = false;

        const response = Promise.resolve(appWith().request(`/api/v1/projects/${p.id}/sources/${sourceId}/items/${itemId}`, { method: "DELETE" })).then((r) => {
            settled = true;
            return r;
        });
        // A free lock resolves in microtasks, thus a turn of the event loop shows that the remove waits.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(itemsOf(p.id)).toHaveLength(1);

        release();
        expect((await response).status).toBe(200);
        expect(itemsOf(p.id)).toEqual([]);
    });
});

describe("the profile and the pending work of a source view", () => {
    test("gives the state of the profile from the harness and the work that the server holds", async () => {
        const p = project();
        const { sourceId } = addRaw(p.id, "/data/trial/a");
        queued.pending.add(sourceId);
        const opts: SourceRouteOpts<PoolRuntime> = {
            ...IDLE,
            profiles: (_runtime, ids) => {
                expect(ids).toEqual([sourceId]);
                return okAsync([
                    {
                        indexRootId: sourceId,
                        status: "failed",
                        error: "the sandbox stopped",
                        startedAt: null,
                        completedAt: "2026-12-16T10:00:00.000Z",
                        hasResult: false,
                        result: null,
                        fileCount: null,
                        withheld: null,
                        withheldItems: new Map(),
                    },
                ]);
            },
        };

        const list = sourceList.parse(await jsonBody(appWith(opts, readyBoot).request(`/api/v1/projects/${p.id}/sources`)));

        expect(list.sources.map((source) => [source.profile, source.workPending])).toEqual([
            [{ status: "failed", error: "the sandbox stopped", completedAt: "2026-12-16T10:00:00.000Z" }, true],
        ]);
    });

    test("gives no profile before the runtime is ready", async () => {
        const p = project();
        addRaw(p.id, "/data/trial/a");

        const list = sourceList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources`)));

        expect(list.sources.map((source) => Object.hasOwn(source, "profile"))).toEqual([false]);
    });
});

describe("the bound of the paths of a request", () => {
    test("400 for more paths than one request can name, before any rule reads the disk", async () => {
        const p = project();
        const paths = Array.from({ length: 1001 }, (_, index) => `/data/trial/f${index}`);

        const response = await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths });

        expect(response.status).toBe(400);
        expect(itemsOf(p.id)).toEqual([]);
    });

    test("the probe answers 404 for a project that does not exist", async () => {
        const response = await post(appWith(), "/api/v1/projects/gone/sources/link-probe", { paths: ["/data/trial"] });

        expect(response.status).toBe(404);
    });
});

describe("POST /api/v1/projects/:projectId/sources/link-probe", () => {
    test("scenarios: A source on a different volume warns, and A refused path gets no probe; no item is written", async () => {
        const p = project();
        const dir = tmp();
        writeFileSync(join(dir, ".env"), "SECRET=1");
        const otherDevice = appWith({ ...IDLE, copyProbe: { ...IDLE.copyProbe, deviceOf: (path) => Promise.resolve(path === dir ? 2 : 1) } });

        expect(await jsonBody(post(appWith(), `/api/v1/projects/${p.id}/sources/link-probe`, { paths: [dir] }))).toEqual({ copyWarning: null, copyPaths: [] });
        const warned = z
            .object({ copyWarning: z.string() })
            .parse(await jsonBody(post(otherDevice, `/api/v1/projects/${p.id}/sources/link-probe`, { paths: [dir] })));
        expect(warned.copyWarning).toStartWith(`${dir} is on another volume than the data folder of Inflexa`);

        const refused = await post(appWith(), `/api/v1/projects/${p.id}/sources/link-probe`, { paths: [join(dir, ".env")] });
        expect(refused.status).toBe(400);
        expect(await errorBody(refused)).toMatchObject({ error: "validation_error", details: { rule: "dot_segment" } });
        expect(itemsOf(p.id)).toEqual([]);
    });
});
