import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { z } from "zod";

import type { BusyReason } from "../../../api/analyses.ts";
import { db } from "../../../db/primary.ts";
import { attachSources, createProject, insertAnchor, writeSourceRefused, writeSourceState } from "../../../db/primary_mutation.ts";
import { listSourceRefsOfProject } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { lockProjects, SOURCE_CHANNEL } from "../../../modules/project/project.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleBoot } from "../../../test_support/server.ts";
import type { Project } from "../../../types/project.ts";
import type { PoolRuntime, ServerEnv } from "../../http.ts";
import { sourceRoutes, type SourceRouteOpts } from "../sources.ts";
import type { PassCause, PassReport } from "../../../api/sources.ts";
import type { PassOutcome, PassProgress } from "../../../modules/staging/pass.ts";
import type { ServerBoot } from "../../boot.ts";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { ok, okAsync } from "neverthrow";

// The routes under their mount path, with no bearer check. The busy gate reads the turn registry and Postgres, the
// copy probe reads the file system of the sources dir, and the queues of the sources run passes, thus each is a fake
// here. The fake queue records each pass and each cleanup, and gives the progress that a test sets.

const queued: { passes: [string, PassCause][]; removes: string[]; progress: Map<string, PassProgress>; pending: Set<string>; gates: string[] } = {
    passes: [],
    removes: [],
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
        remove: (sourceId) => {
            queued.removes.push(sourceId);
            return Promise.resolve();
        },
        progress: (sourceId) => queued.progress.get(sourceId) ?? null,
        pending: (sourceId) => queued.pending.has(sourceId),
    };
}

const IDLE: SourceRouteOpts<PoolRuntime> = {
    busyReasons: () => Promise.resolve([]),
    copyProbe: { sourcesDir: "/sources", clones: () => Promise.resolve(true), deviceOf: () => Promise.resolve(1) },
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
    runtime: () => ({ pool: standInPool }),
    start: () => Promise.resolve(),
};

function appWith(opts: SourceRouteOpts<PoolRuntime> = IDLE, boot: ServerBoot<PoolRuntime> = idleBoot<PoolRuntime>()): Hono<ServerEnv<PoolRuntime>> {
    const app = new Hono<ServerEnv<PoolRuntime>>();
    app.route("/api/v1/projects/:projectId/sources", sourceRoutes(boot, opts));
    return app;
}

/** A report of a pass with the counts and the paths that a test gives. */
function reportOf(over: Partial<PassReport> = {}): PassReport {
    return {
        cause: "attach",
        endedAt: "2026-12-16T10:00:00.000Z",
        unreachable: null,
        counts: { files: 3, staged: 3, unchanged: 0, removed: 0, kept: 0 },
        paths: {},
        ...over,
    };
}

function post(app: Hono<ServerEnv<PoolRuntime>>, url: string, body: unknown): Promise<Response> {
    return Promise.resolve(app.request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

const sourceView = z.looseObject({
    id: z.string(),
    path: z.string(),
    isDir: z.boolean(),
    state: z.looseObject({ kind: z.string() }),
    lastPassCounts: z.record(z.string(), z.number()).nullable(),
    profile: z.looseObject({ status: z.string() }).nullable().optional(),
    workPending: z.boolean(),
});
const sourceList = z.looseObject({ sources: z.array(sourceView), total: z.number(), mountLimit: z.number() });
const attachedBody = z.looseObject({
    attached: z.array(z.object({ id: z.string(), path: z.string(), isDir: z.boolean() })),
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

/** An id that sorts after each earlier id of the test, thus a tie of `attached_at` keeps the order of the attach. */
let nextId = 0;
function orderedId(): string {
    nextId += 1;
    return `00000000-0000-7000-8000-${String(nextId).padStart(12, "0")}`;
}

/** Attach the folder `path` to the project with no source rule, as migration 14 can leave a source. Gives the id. */
function attachRaw(projectId: string, path: string): string {
    const outcome = attachSources(projectId, [{ id: orderedId(), path, isDir: true }])._unsafeUnwrap();
    const source = outcome.type === "attached" ? outcome.sources[0] : undefined;
    if (source === undefined) throw new Error(`no attach of ${path}`);
    return source.id;
}

/** {@link attachRaw} for each path of `paths`, in order. */
function attachEach(projectId: string, paths: readonly string[]): void {
    for (const path of paths) attachRaw(projectId, path);
}

/** The paths of `sources` rows, sorted. */
function sourceRows(): string[] {
    return db()
        ._unsafeUnwrap()
        .query<{ path: string }, []>("SELECT path FROM sources ORDER BY path")
        .all()
        .map((row) => row.path);
}

beforeEach(() => {
    freshDb();
    nextId = 0;
    queued.passes = [];
    queued.removes = [];
    queued.progress.clear();
    queued.pending.clear();
    queued.gates = [];
});

afterEach(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

describe("GET /api/v1/projects/:projectId/sources", () => {
    test("gives the sources newest attach first, with the mount limit, the state of each, and the counts of the last pass", async () => {
        const p = project();
        const waiting = attachRaw(p.id, "/data/trial/a");
        const ready = attachRaw(p.id, "/data/trial/b");
        const refused = attachRaw(p.id, "/data/trial/c");
        const foreign = attachRaw(p.id, "/data/trial/d");
        const hidden = attachRaw(p.id, "/data/trial/.e");
        const gone = attachRaw(p.id, "/data/trial/f");
        const staging = attachRaw(p.id, "/data/trial/g");
        const counts = { files: 3, staged: 3, unchanged: 0, removed: 0, kept: 0, dot: 1 };
        writeSourceState(ready, SOURCE_CHANNEL, { stagedBytes: 12, reportJson: JSON.stringify(reportOf({ counts })) })._unsafeUnwrap();
        writeSourceRefused(refused, SOURCE_CHANNEL, "not_real_path")._unsafeUnwrap();
        writeSourceRefused(foreign, SOURCE_CHANNEL, "a_rule_of_a_later_build")._unsafeUnwrap();
        writeSourceState(gone, SOURCE_CHANNEL, { stagedBytes: 5, reportJson: JSON.stringify(reportOf({ unreachable: "absent", counts })) })._unsafeUnwrap();
        writeSourceState(staging, SOURCE_CHANNEL, { stagedBytes: 5, reportJson: JSON.stringify(reportOf({ counts })) })._unsafeUnwrap();
        queued.progress.set(staging, { done: 2, total: null });

        const response = await appWith().request(`/api/v1/projects/${p.id}/sources`);

        expect(response.status).toBe(200);
        const list = sourceList.parse(await jsonBody(response));
        expect(list).toMatchObject({ total: 7, mountLimit: 64 });
        expect(list.sources.map((source) => [source.id, source.state, source.lastPassCounts])).toEqual([
            [staging, { kind: "staging", done: 2, total: 3 }, counts],
            [gone, { kind: "unreachable", reason: "absent" }, counts],
            [hidden, { kind: "refused", rule: "dot_segment" }, null],
            [foreign, { kind: "refused", rule: "unresolved" }, null],
            [refused, { kind: "refused", rule: "not_real_path" }, null],
            [ready, { kind: "ready" }, counts],
            [waiting, { kind: "staging", done: 0, total: null }, null],
        ]);
    });

    test("scenario: a migrated project above the limit lists each source, with the mount limit", async () => {
        const p = project();
        attachEach(
            p.id,
            Array.from({ length: 64 }, (_, index) => `/data/trial/s${index}`),
        );
        // Migration 14 can leave more than 64 links: it writes them with no cap.
        const conn = db()._unsafeUnwrap();
        for (let index = 64; index < 70; index++) {
            const id = orderedId();
            conn.query("INSERT INTO sources (id, created_at, updated_at, path, is_dir) VALUES (?, 1, 1, ?, 1)").run(id, `/data/trial/s${index}`);
            conn.query("INSERT INTO project_sources (attached_at, project_id, source_id) VALUES (?, ?, ?)").run(Date.now(), p.id, id);
        }

        const list = sourceList.parse(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources?perPage=100`)));

        expect(list.total).toBe(70);
        expect(list.sources).toHaveLength(70);
        expect(list.mountLimit).toBe(64);
    });

    test("names the project by its name, and 404 `not_found` for an unknown project", async () => {
        const p = project("trial-42");
        attachRaw(p.id, "/data/trial/a");

        const byName = sourceList.parse(await jsonBody(appWith().request(`/api/v1/projects/${encodeURIComponent(p.name)}/sources`)));
        expect(byName.sources.map((source) => source.path)).toEqual(["/data/trial/a"]);

        const unknown = await appWith().request("/api/v1/projects/nope/sources");
        expect(unknown.status).toBe(404);
        expect(await errorBody(unknown)).toMatchObject({ error: "not_found", message: "Project not found." });
    });
});

describe("POST /api/v1/projects/:projectId/sources", () => {
    test("201 with the attached sources and no copy warning; a second attach of a path keeps its id", async () => {
        const p = project();
        const dir = tmp();
        mkdirSync(join(dir, "counts"));
        writeFileSync(join(dir, "meta.tsv"), "x");

        const response = await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [join(dir, "counts"), join(dir, "meta.tsv")] });

        expect(response.status).toBe(201);
        const body = attachedBody.parse(await jsonBody(response));
        expect(body.copyWarning).toBeUndefined();
        expect(body.attached.map((source) => [source.path, source.isDir])).toEqual([
            [join(dir, "counts"), true],
            [join(dir, "meta.tsv"), false],
        ]);

        const again = attachedBody.parse(await jsonBody(post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [join(dir, "counts")] })));
        expect(again.attached.map((source) => source.id)).toEqual(body.attached.slice(0, 1).map((source) => source.id));
        expect(listSourceRefsOfProject(p.id, 10)._unsafeUnwrap()).toHaveLength(2);
        // Each attach queues a pass of each source that it names, also of a source that the project held.
        expect(queued.passes).toEqual([...body.attached.map((source): [string, PassCause] => [source.id, "attach"]), [again.attached[0]?.id ?? "", "attach"]]);
    });

    test("gives the copy warning when the sources dir cannot clone, and attaches the source", async () => {
        const p = project();
        const dir = tmp();
        const copying = appWith({ ...IDLE, copyProbe: { ...IDLE.copyProbe, clones: () => Promise.resolve(false) } });

        const body = attachedBody.parse(await jsonBody(post(copying, `/api/v1/projects/${p.id}/sources`, { paths: [dir] })));

        expect(body.copyWarning).toContain("cannot clone files");
        expect(body.attached.map((source) => source.path)).toEqual([dir]);
    });

    test("400 `validation_error` with the path and the rule for a path that a rule refuses, and the project has no new source", async () => {
        const p = project();
        const dir = tmp();
        writeFileSync(join(dir, ".env"), "SECRET=1");
        writeFileSync(join(dir, "ok.csv"), "x");

        for (const [path, rule] of [
            [join(dir, ".env"), "dot_segment"],
            [join(dir, "gone"), "unresolved"],
        ] as const) {
            const response = await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [join(dir, "ok.csv"), path] });
            expect(response.status).toBe(400);
            expect(await errorBody(response)).toMatchObject({ error: "validation_error", details: { path, rule } });
        }
        const relative = await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: ["data/counts.csv"] });
        expect(relative.status).toBe(400);
        expect((await errorBody(relative)).error).toBe("validation_error");
        expect(sourceRows()).toEqual([]);
    });

    test("scenario: the 65th source is refused with 409 `too_many_sources`, the message asks for the folder, and the project keeps 64", async () => {
        const p = project();
        attachEach(
            p.id,
            Array.from({ length: 64 }, (_, index) => `/data/trial/s${index}`),
        );
        const dir = tmp();
        writeFileSync(join(dir, "s65.csv"), "x");

        const response = await post(appWith(), `/api/v1/projects/${p.id}/sources`, { paths: [join(dir, "s65.csv")] });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({
            error: "too_many_sources",
            message: "A project can hold at most 64 sources, and this one would hold 65. Name the folder that holds the files instead.",
            details: { current: 64, requested: 1 },
        });
        expect(listSourceRefsOfProject(p.id, 100)._unsafeUnwrap()).toHaveLength(64);
    });

    test("404 `not_found` for an unknown project, and no source is written", async () => {
        const dir = tmp();

        const response = await post(appWith(), "/api/v1/projects/nope/sources", { paths: [dir] });

        expect(response.status).toBe(404);
        expect(sourceRows()).toEqual([]);
    });
});

describe("GET /api/v1/projects/:projectId/sources/:sourceId", () => {
    test("gives the source with the whole report of its last pass, or `null` before the first pass", async () => {
        const p = project();
        const passed = attachRaw(p.id, "/data/trial/a");
        const fresh = attachRaw(p.id, "/data/trial/b");
        const report = reportOf({ counts: { files: 2, staged: 2, unchanged: 0, removed: 0, kept: 0, link: 1 }, paths: { link: ["ref.csv -> /data/other"] } });
        writeSourceState(passed, SOURCE_CHANNEL, { stagedBytes: 7, reportJson: JSON.stringify(report) })._unsafeUnwrap();

        const detail = await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources/${passed}`));
        expect(detail).toMatchObject({
            id: passed,
            path: "/data/trial/a",
            state: { kind: "ready" },
            stagedBytes: 7,
            lastPassCounts: report.counts,
            lastPass: report,
        });

        expect(await jsonBody(appWith().request(`/api/v1/projects/${p.id}/sources/${fresh}`))).toMatchObject({ id: fresh, lastPass: null });
    });

    test("404 `not_found` for a source of another project", async () => {
        const p = project("trial");
        const other = project("cohort");
        const theirs = attachRaw(other.id, "/data/cohort/a");

        const response = await appWith().request(`/api/v1/projects/${p.id}/sources/${theirs}`);

        expect(response.status).toBe(404);
        expect(await errorBody(response)).toMatchObject({ error: "not_found", message: "Source not found." });
    });
});

describe("POST /api/v1/projects/:projectId/sources/:sourceId/refresh", () => {
    test("waits for the pass of the source, then gives the source with the report of that pass", async () => {
        const p = project();
        const id = attachRaw(p.id, "/data/trial/a");
        const report = reportOf({ cause: "refresh" });
        const work = fakeWork((sourceId) => writeSourceState(sourceId, SOURCE_CHANNEL, { stagedBytes: 3, reportJson: JSON.stringify(report) })._unsafeUnwrap());

        const response = await appWith({ ...IDLE, work }, readyBoot).request(`/api/v1/projects/${p.id}/sources/${id}/refresh`, { method: "POST" });

        expect(response.status).toBe(200);
        expect(queued.passes).toEqual([[id, "refresh"]]);
        expect(await jsonBody(response)).toMatchObject({ id, state: { kind: "ready" }, stagedBytes: 3, lastPass: report });
    });

    test("scenario: a refresh with no sandbox image answers 409 `conflict` with the line of the gate, and no profile starts", async () => {
        const p = project();
        const id = attachRaw(p.id, "/data/trial/a");
        const pending: PassOutcome = { kind: "passed", report: reportOf({ cause: "refresh" }), pending: true };
        const line = "The sandbox image is not installed. Run `inflexa sandbox pull` to download it.";
        const opts: SourceRouteOpts<PoolRuntime> = { ...IDLE, work: fakeWork(() => undefined, pending), sandboxRefusal: () => Promise.resolve(line) };

        const response = await appWith(opts, readyBoot).request(`/api/v1/projects/${p.id}/sources/${id}/refresh`, { method: "POST" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toMatchObject({ error: "conflict", message: line });
    });

    test("a refresh whose pass leaves no profile pending asks no gate", async () => {
        const p = project();
        const id = attachRaw(p.id, "/data/trial/a");
        const unchanged: PassOutcome = { kind: "passed", report: reportOf({ cause: "refresh" }), pending: false };

        const response = await appWith({ ...IDLE, work: fakeWork(() => undefined, unchanged) }, readyBoot).request(
            `/api/v1/projects/${p.id}/sources/${id}/refresh`,
            {
                method: "POST",
            },
        );

        expect(response.status).toBe(200);
        expect(queued.gates).toEqual([]);
    });

    test("404 `not_found` for a source of another project, and no pass runs", async () => {
        const p = project("trial");
        const theirs = attachRaw(project("cohort").id, "/data/cohort/a");

        const response = await appWith(IDLE, readyBoot).request(`/api/v1/projects/${p.id}/sources/${theirs}/refresh`, { method: "POST" });

        expect(response.status).toBe(404);
        expect(queued.passes).toEqual([]);
    });

    test("503 `unavailable` before the runtime is ready, because a pass needs the Postgres of the runtime", async () => {
        const p = project();
        const id = attachRaw(p.id, "/data/trial/a");

        const response = await appWith().request(`/api/v1/projects/${p.id}/sources/${id}/refresh`, { method: "POST" });

        expect(response.status).toBe(503);
        expect(queued.passes).toEqual([]);
    });
});

describe("DELETE /api/v1/projects/:projectId/sources/:sourceId", () => {
    test("detaches the source; the source goes with its last link, and stays while another project holds it", async () => {
        const p = project("trial");
        const other = project("cohort");
        const own = attachRaw(p.id, "/data/trial/own");
        const shared = attachRaw(p.id, "/data/shared/ref");
        attachRaw(other.id, "/data/shared/ref");

        for (const id of [own, shared]) {
            const response = await appWith().request(`/api/v1/projects/${p.id}/sources/${id}`, { method: "DELETE" });
            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toEqual({ detached: true });
        }

        expect(listSourceRefsOfProject(p.id, 10)._unsafeUnwrap()).toEqual([]);
        expect(sourceRows()).toEqual(["/data/shared/ref"]);
        // Only the source that no project holds after the detach gets its cleanup.
        expect(queued.removes).toEqual([own]);
        const again = await appWith().request(`/api/v1/projects/${p.id}/sources/${own}`, { method: "DELETE" });
        expect(again.status).toBe(404);
    });

    test("409 `busy` with the reasons while work of an analysis of the project holds the mounts, and the source stays", async () => {
        const p = project();
        const now = Date.now();
        insertAnchor({ id: "anchor-1", createdAt: now, updatedAt: now, cachedPath: "/data/trial", markerWritten: false, lastSeen: now })._unsafeUnwrap();
        const analysisId = randomUUIDv7();
        insertTestAnalysis({ id: analysisId, createdAt: now, updatedAt: now, name: asStr256("qc"), slug: "qc", anchorId: "anchor-1", projectId: p.id });
        const source = attachRaw(p.id, "/data/trial/a");
        const asked: string[][] = [];
        const busy = appWith({
            ...IDLE,
            busyReasons: (ids) => {
                asked.push([...ids]);
                return Promise.resolve<BusyReason[]>(["run"]);
            },
        });

        const response = await busy.request(`/api/v1/projects/${p.id}/sources/${source}`, { method: "DELETE" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({
            error: "busy",
            message: "Cannot detach a source while a run is in flight in the project.",
            details: { reasons: ["run"] },
        });
        expect(asked).toEqual([[analysisId]]);
        expect(
            listSourceRefsOfProject(p.id, 10)
                ._unsafeUnwrap()
                .map((ref) => ref.id),
        ).toEqual([source]);
    });

    test("waits for the lock of the project", async () => {
        const p = project();
        const source = attachRaw(p.id, "/data/trial/a");
        const release = await lockProjects([p.id]);
        let settled = false;

        const response = Promise.resolve(appWith().request(`/api/v1/projects/${p.id}/sources/${source}`, { method: "DELETE" })).then((r) => {
            settled = true;
            return r;
        });
        // A free lock resolves in microtasks, thus a turn of the event loop shows that the detach waits.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(listSourceRefsOfProject(p.id, 10)._unsafeUnwrap()).toHaveLength(1);

        release();
        expect((await response).status).toBe(200);
        expect(listSourceRefsOfProject(p.id, 10)._unsafeUnwrap()).toEqual([]);
    });
});

describe("the profile and the pending work of a source view", () => {
    test("gives the state of the profile from the harness and the work that the server holds", async () => {
        const p = project();
        const profiled = attachRaw(p.id, "/data/trial/a");
        const waiting = attachRaw(p.id, "/data/trial/b");
        queued.pending.add(waiting);
        const opts: SourceRouteOpts<PoolRuntime> = {
            ...IDLE,
            profiles: (_runtime, ids) => {
                expect(ids).toEqual([waiting, profiled]);
                return okAsync([
                    {
                        sourceId: profiled,
                        status: "failed",
                        error: "the sandbox stopped",
                        startedAt: null,
                        completedAt: "2026-12-16T10:00:00.000Z",
                        hasResult: false,
                        result: null,
                        fileCount: null,
                    },
                ]);
            },
        };

        const list = sourceList.parse(await jsonBody(appWith(opts, readyBoot).request(`/api/v1/projects/${p.id}/sources`)));

        expect(list.sources.map((source) => [source.id, source.profile, source.workPending])).toEqual([
            [waiting, null, true],
            [profiled, { status: "failed", error: "the sandbox stopped", completedAt: "2026-12-16T10:00:00.000Z" }, false],
        ]);
    });

    test("gives no profile before the runtime is ready", async () => {
        const p = project();
        attachRaw(p.id, "/data/trial/a");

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
        expect(listSourceRefsOfProject(p.id, 10)._unsafeUnwrap()).toEqual([]);
    });

    test("the probe answers 404 for a project that does not exist", async () => {
        const response = await post(appWith(), "/api/v1/projects/gone/sources/clone-probe", { paths: ["/data/trial"] });

        expect(response.status).toBe(404);
    });
});

describe("POST /api/v1/projects/:projectId/sources/clone-probe", () => {
    test("gives the copy warning of the paths, refuses a path by the rules, and writes no source", async () => {
        const p = project();
        const dir = tmp();
        writeFileSync(join(dir, ".env"), "SECRET=1");
        const otherDevice = appWith({ ...IDLE, copyProbe: { ...IDLE.copyProbe, deviceOf: (path) => Promise.resolve(path === dir ? 2 : 1) } });

        expect(await jsonBody(post(appWith(), `/api/v1/projects/${p.id}/sources/clone-probe`, { paths: [dir] }))).toEqual({ copyWarning: null });
        const warned = z
            .object({ copyWarning: z.string() })
            .parse(await jsonBody(post(otherDevice, `/api/v1/projects/${p.id}/sources/clone-probe`, { paths: [dir] })));
        expect(warned.copyWarning).toStartWith(`${dir} is on another volume than the data folder of Inflexa`);

        const refused = await post(appWith(), `/api/v1/projects/${p.id}/sources/clone-probe`, { paths: [join(dir, ".env")] });
        expect(refused.status).toBe(400);
        expect(await errorBody(refused)).toMatchObject({ error: "validation_error", details: { rule: "dot_segment" } });
        expect(sourceRows()).toEqual([]);
    });
});
