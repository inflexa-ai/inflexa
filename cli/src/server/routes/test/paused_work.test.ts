import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { err, ok } from "neverthrow";
import { z } from "zod";
import { analysisScopeOf, type ChatTurnSession, type Work, type WorkSurface } from "@inflexa-ai/harness";

import type { ServerBootState } from "../../../api/server.ts";
import type { DbError } from "../../../db/errors.ts";
import { insertAnchor } from "../../../db/primary_mutation.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import { idleBoot } from "../../../test_support/server.ts";
import type { ServerBoot } from "../../boot.ts";
import { DEFAULT_PAUSED_WORK_ROUTE_OPTS, pausedWorkCollectionRoutes, pausedWorkRoutes, workRoutes, type PausedWorkRouteOpts } from "../paused_work.ts";

// The routes alone, mounted under the path of the app, with no bearer check: `app.test.ts` covers that. No cli test
// reaches Postgres, thus the paused work of the runtime is a fake over items in memory. A test that computes on a
// body parses the fields that it reads. A key beyond them stays on the parsed value.

const pausedWorkBody = z.looseObject({
    total: z.number(),
    hasMore: z.boolean(),
    pausedWork: z.array(
        z.looseObject({
            workId: z.string(),
            analysisId: z.string(),
            remedy: z.string().optional(),
            waiting: z.array(
                z.looseObject({
                    state: z.string(),
                    cause: z.looseObject({ kind: z.string() }),
                    attempt: z.number(),
                    pausedAt: z.string(),
                    waiter: z.looseObject({ kind: z.string() }).optional(),
                }),
            ),
        }),
    ),
});

const A = "analysis-1";

// A work route reads the project of the analysis from SQLite for the session of the person.
beforeEach(() => {
    freshDb();
    insertAnchor({ id: "anchor-1", createdAt: 1, updatedAt: 1, cachedPath: "/tmp/a", markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis({ id: A, createdAt: 1, updatedAt: 1, name: asStr256("a"), slug: "a", anchorId: "anchor-1", projectId: "p1" });
});
const PAUSED_AT = "2026-10-27T10:00:00.000Z";

/** A turn whose model endpoint refused the credential. */
const CREDENTIAL_TURN: Work = {
    workId: "turn-1",
    kind: "turn",
    analysisId: A,
    threadId: "thread-1",
    userId: null,
    waiting: [{ workflowId: "turn-1", state: "paused", cause: { kind: "credential" }, attempt: 0, userId: null, pausedAt: PAUSED_AT }],
};

/** A run whose two steps wait: one on a refusal of the host, one on the timer of an outage. */
const PAUSED_RUN: Work = {
    workId: "run-1",
    kind: "run",
    analysisId: A,
    userId: null,
    waiting: [
        { workflowId: "run-1-0", state: "paused", cause: { kind: "host", reason: "payment_required" }, attempt: 0, userId: null, pausedAt: PAUSED_AT },
        {
            workflowId: "run-1-1",
            state: "retrying",
            cause: { kind: "outage" },
            attempt: 1,
            userId: null,
            retryAt: "2026-10-27T10:05:00.000Z",
            pausedAt: PAUSED_AT,
        },
    ],
};

/** A fake of the paused work of the runtime, with each resume that it got. */
function fakePausedWork(
    items: Work[],
): WorkSurface & { resumed: { session: ChatTurnSession; workId: string }[]; held: string[]; stopped: string[]; listed: (string | undefined)[] } {
    const resumed: { session: ChatTurnSession; workId: string }[] = [];
    const held: string[] = [];
    const stopped: string[] = [];
    const listed: (string | undefined)[] = [];
    return {
        resumed,
        held,
        stopped,
        listed,
        list: (analysisId) => {
            listed.push(analysisId);
            return Promise.resolve(analysisId === undefined ? items : items.filter((work) => work.analysisId === analysisId));
        },
        listByAnalyses: () => Promise.resolve([]),
        threadsWaitingForPerson: () => Promise.resolve([]),
        attention: () => Promise.resolve([]),
        stop: (session, workId) => {
            const work = items.find((item) => item.workId === workId && item.analysisId === analysisScopeOf(session.scope).analysisId);
            if (work === undefined) return Promise.resolve({ kind: "not_found" });
            stopped.push(workId);
            return Promise.resolve({ kind: "stopped", work });
        },
        resume: (session, workId) => {
            resumed.push({ session, workId });
            const work = items.find((item) => item.workId === workId && item.analysisId === analysisScopeOf(session.scope).analysisId);
            return Promise.resolve(work === undefined ? { kind: "not_found" } : { kind: "resumed", workflows: work.waiting.length });
        },
        hold: (session, workId) => {
            held.push(workId);
            const work = items.find((item) => item.workId === workId && item.analysisId === analysisScopeOf(session.scope).analysisId);
            return Promise.resolve(
                work === undefined ? { kind: "not_found" } : { kind: "held", workflows: work.waiting.filter((wait) => wait.state === "retrying").length },
            );
        },
    };
}

type Handle = { readonly work: WorkSurface };

/** A boot whose runtime is ready. The routes read only the paused work of the runtime. */
function readyBoot(work: WorkSurface): ServerBoot<Handle> {
    const runtime: Handle = { work };
    const state: ServerBootState = {
        version: "0.0.0-test",
        apiVersion: 1,
        startedAt: new Date().toISOString(),
        phase: "ready",
        connection: { provider: "anthropic", mode: "cliproxy", model: "m" },
    };
    return { state: () => state, runtime: () => runtime, start: () => Promise.resolve() };
}

/** The routes under the mount path of the app, thus the `analysisId` parameter resolves as it does in the app. */
function appWith(boot: ServerBoot<Handle>, over: Partial<PausedWorkRouteOpts> = {}): { request: (path: string, init?: RequestInit) => Promise<Response> } {
    const app = new Hono();
    app.route(
        "/api/v1/analyses/:analysisId/paused-work",
        pausedWorkRoutes(boot, { ...DEFAULT_PAUSED_WORK_ROUTE_OPTS, connection: () => ({ provider: "anthropic", mode: "cliproxy" }), ...over }),
    );
    return { request: async (path, init) => app.request(`/api/v1/analyses/${A}/paused-work${path}`, init) };
}

/** The routes of the paused work of each analysis, under their mount path of the app. */
function collectionWith(boot: ServerBoot<Handle>, over: Partial<PausedWorkRouteOpts> = {}): { request: (path?: string) => Promise<Response> } {
    const app = new Hono();
    app.route(
        "/api/v1/paused-work",
        pausedWorkCollectionRoutes(boot, { ...DEFAULT_PAUSED_WORK_ROUTE_OPTS, connection: () => ({ provider: "anthropic", mode: "cliproxy" }), ...over }),
    );
    return { request: async (path = "") => app.request(`/api/v1/paused-work${path}`) };
}

/** The analyses of a fake SQLite read: each id of the list that is in `rows` has a name. */
function namesOf(rows: readonly string[]): NonNullable<PausedWorkRouteOpts["analysisNames"]> {
    return (ids) => ok(new Map(ids.filter((id) => rows.includes(id)).map((id) => [id, `name of ${id}`])));
}

describe("GET {A}/paused-work", () => {
    test("gives the paused work of the analysis and not the work that runs, and the remedy of a failed turn on an item with the cause `credential`", async () => {
        const running: Work = { workId: "run-running", kind: "run", analysisId: A, userId: null, waiting: [] };
        const paused = fakePausedWork([CREDENTIAL_TURN, running, PAUSED_RUN, { ...PAUSED_RUN, workId: "run-elsewhere", analysisId: "analysis-2" }]);
        const response = await appWith(readyBoot(paused)).request("");

        expect(response.status).toBe(200);
        const body = pausedWorkBody.parse(await jsonBody(response));
        expect(paused.listed).toEqual([A]);
        expect(body.total).toBe(2);
        expect(body.pausedWork.map((work) => work.workId)).toEqual(["turn-1", "run-1"]);
        // The `cliproxy` remedy of a dead login names the command that signs in again.
        expect(body.pausedWork[0]?.remedy).toContain("run `inflexa up` in a terminal to sign in again");
        expect(body.pausedWork[1]?.remedy).toBeUndefined();
        expect(body.pausedWork[1]?.waiting.map((wait) => [wait.state, wait.cause.kind, wait.attempt])).toEqual([
            ["paused", "host", 0],
            ["retrying", "outage", 1],
        ]);
    });

    test("the remedy of a `direct` connection names the key variable, the same as for a failed turn", async () => {
        const response = await appWith(readyBoot(fakePausedWork([CREDENTIAL_TURN])), { connection: () => ({ provider: "openai", mode: "direct" }) }).request(
            "",
        );
        const body = pausedWorkBody.parse(await jsonBody(response));
        expect(body.pausedWork[0]?.remedy).toContain("INFLEXA_MODEL_API_KEY");
    });

    test("a run with two waiting steps gives the waiter and the start of each wait", async () => {
        const run: Work = {
            workId: "run-1",
            kind: "run",
            analysisId: A,
            userId: null,
            waiting: [
                {
                    workflowId: "run-1-s1",
                    waiter: { kind: "step", stepId: "s1" },
                    state: "paused",
                    cause: { kind: "outage" },
                    attempt: 0,
                    userId: null,
                    pausedAt: "2026-10-27T10:00:00.000Z",
                },
                {
                    workflowId: "run-1-s2",
                    waiter: { kind: "step", stepId: "s2" },
                    state: "paused",
                    cause: { kind: "outage" },
                    attempt: 0,
                    userId: null,
                    pausedAt: "2026-10-27T10:02:00.000Z",
                },
            ],
        };
        const response = await appWith(readyBoot(fakePausedWork([run]))).request("");
        const body = pausedWorkBody.parse(await jsonBody(response));
        expect(body.pausedWork[0]?.waiting.map((wait) => [wait.waiter, wait.pausedAt])).toEqual([
            [{ kind: "step", stepId: "s1" }, "2026-10-27T10:00:00.000Z"],
            [{ kind: "step", stepId: "s2" }, "2026-10-27T10:02:00.000Z"],
        ]);
    });

    test("a waiting workflow from before the harness recorded the waiter has no `waiter` field, and its item stays in the list", async () => {
        const response = await appWith(readyBoot(fakePausedWork([CREDENTIAL_TURN]))).request("");
        const body = pausedWorkBody.parse(await jsonBody(response));
        expect(body.total).toBe(1);
        expect(body.pausedWork[0]?.waiting[0]).not.toHaveProperty("waiter");
    });

    test("a failed list gives 500 `internal_error`", async () => {
        const failing: WorkSurface = {
            list: () => Promise.reject(new Error("relation cortex_paused_work does not exist")),
            listByAnalyses: () => Promise.resolve([]),
            threadsWaitingForPerson: () => Promise.resolve([]),
            attention: () => Promise.resolve([]),
            stop: () => Promise.resolve({ kind: "not_found" }),
            resume: () => Promise.resolve({ kind: "not_found" }),
            hold: () => Promise.resolve({ kind: "not_found" }),
        };
        const response = await appWith(readyBoot(failing)).request("");
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });
});

describe("GET /api/v1/paused-work", () => {
    const STEP_RUN: Work = {
        workId: "run-2",
        kind: "run",
        analysisId: "analysis-2",
        userId: null,
        waiting: [
            {
                workflowId: "run-2-s1",
                waiter: { kind: "step", stepId: "s1" },
                state: "paused",
                cause: { kind: "outage" },
                attempt: 0,
                userId: null,
                pausedAt: PAUSED_AT,
            },
        ],
    };

    test("gives the paused work of two analyses from one list with no id, each item with its analysis id", async () => {
        const running: Work = { workId: "run-running", kind: "run", analysisId: A, userId: null, waiting: [] };
        const paused = fakePausedWork([CREDENTIAL_TURN, running, STEP_RUN]);
        const response = await collectionWith(readyBoot(paused), { analysisNames: namesOf([A, "analysis-2"]) }).request();

        expect(response.status).toBe(200);
        const body = pausedWorkBody.parse(await jsonBody(response));
        expect(paused.listed).toStrictEqual([undefined]);
        expect(body.total).toBe(2);
        expect(body.pausedWork.map((work) => [work.workId, work.analysisId])).toEqual([
            ["turn-1", A],
            ["run-2", "analysis-2"],
        ]);
        expect(body.pausedWork[1]?.waiting[0]?.waiter).toEqual({ kind: "step", stepId: "s1" });
    });

    test("a server with no paused work gives an empty page, also when a run runs, and reads no SQLite row", async () => {
        const running: Work = { workId: "run-running", kind: "run", analysisId: A, userId: null, waiting: [] };
        const names: string[][] = [];
        const response = await collectionWith(readyBoot(fakePausedWork([running])), {
            analysisNames: (ids) => {
                names.push([...ids]);
                return ok(new Map());
            },
        }).request();

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ pausedWork: [], total: 0, page: 0, perPage: 100, hasMore: false });
        expect(names).toEqual([[]]);
    });

    test("leaves out the work of an analysis with no row before the page, thus `perPage=1` still gives the next work", async () => {
        const orphan: Work = { ...PAUSED_RUN, workId: "run-orphan", analysisId: "analysis-gone" };
        const paused = fakePausedWork([orphan, CREDENTIAL_TURN, STEP_RUN]);
        const routes = collectionWith(readyBoot(paused), { analysisNames: namesOf([A, "analysis-2"]) });

        const first = pausedWorkBody.parse(await jsonBody(routes.request("?perPage=1")));
        expect(first.pausedWork.map((work) => work.workId)).toEqual(["turn-1"]);
        expect(first.total).toBe(2);
        expect(first.hasMore).toBe(true);

        const second = pausedWorkBody.parse(await jsonBody(routes.request("?perPage=1&page=1")));
        expect(second.pausedWork.map((work) => work.workId)).toEqual(["run-2"]);
        expect(second.hasMore).toBe(false);
    });

    test("adds the remedy to an item with the cause `credential` and to no other", async () => {
        const response = await collectionWith(readyBoot(fakePausedWork([CREDENTIAL_TURN, STEP_RUN])), { analysisNames: namesOf([A, "analysis-2"]) }).request();
        const body = pausedWorkBody.parse(await jsonBody(response));
        expect(body.pausedWork[0]?.remedy).toContain("run `inflexa up` in a terminal to sign in again");
        expect(body.pausedWork[1]?.remedy).toBeUndefined();
    });

    test("reads the connection one time, and not when no item needs the remedy", async () => {
        let reads = 0;
        const connection: PausedWorkRouteOpts["connection"] = () => {
            reads += 1;
            return { provider: "anthropic", mode: "cliproxy" };
        };
        const two: Work = { ...CREDENTIAL_TURN, workId: "turn-2" };
        await collectionWith(readyBoot(fakePausedWork([CREDENTIAL_TURN, two])), { connection, analysisNames: namesOf([A]) }).request();
        expect(reads).toBe(1);

        reads = 0;
        await collectionWith(readyBoot(fakePausedWork([STEP_RUN])), { connection, analysisNames: namesOf(["analysis-2"]) }).request();
        expect(reads).toBe(0);
    });

    test("a failed list gives 500 `internal_error`", async () => {
        const failing: WorkSurface = {
            list: () => Promise.reject(new Error("relation cortex_paused_work does not exist")),
            listByAnalyses: () => Promise.resolve([]),
            threadsWaitingForPerson: () => Promise.resolve([]),
            attention: () => Promise.resolve([]),
            stop: () => Promise.resolve({ kind: "not_found" }),
            resume: () => Promise.resolve({ kind: "not_found" }),
            hold: () => Promise.resolve({ kind: "not_found" }),
        };
        const response = await collectionWith(readyBoot(failing), { analysisNames: namesOf([]) }).request();
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });

    test("a failed read of the analysis names gives 500 `internal_error`", async () => {
        const failure: DbError = { type: "query_failed", op: "listAnalysisNames", cause: new Error("disk I/O error") };
        const response = await collectionWith(readyBoot(fakePausedWork([CREDENTIAL_TURN])), { analysisNames: () => err(failure) }).request();
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ error: "internal_error" });
    });

    test("with no runtime it gives 503 `unavailable`", async () => {
        const response = await collectionWith(idleBoot()).request();
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: "unavailable" });
    });
});

describe("POST {A}/paused-work/:workId/resume", () => {
    test("resumes the work with the session of the server, and gives the count of the resumed workflows", async () => {
        const paused = fakePausedWork([PAUSED_RUN]);
        const response = await appWith(readyBoot(paused)).request("/run-1/resume", { method: "POST" });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ workId: "run-1", workflows: 2 });
        expect(paused.resumed).toHaveLength(1);
        expect(paused.resumed[0]?.workId).toBe("run-1");
        expect(paused.resumed[0]?.session.scope).toEqual({ kind: "analysis", analysisId: A, projectId: "p1" });
    });

    test("a renewal that the host refuses gives 403 `forbidden` with its reason", async () => {
        const refusing: WorkSurface = {
            list: () => Promise.resolve([PAUSED_RUN]),
            listByAnalyses: () => Promise.resolve([]),
            threadsWaitingForPerson: () => Promise.resolve([]),
            attention: () => Promise.resolve([]),
            stop: () => Promise.resolve({ kind: "not_found" }),
            resume: () => Promise.resolve({ kind: "refused", cause: "renewal_refused", reason: "only the subject can renew" }),
            hold: () => Promise.resolve({ kind: "not_found" }),
        };
        const response = await appWith(readyBoot(refusing)).request("/run-1/resume", { method: "POST" });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "forbidden", message: "The work stays paused: only the subject can renew" });
    });

    test("an id that no paused work of the analysis has gives 404 `not_found`", async () => {
        const response = await appWith(readyBoot(fakePausedWork([PAUSED_RUN]))).request("/run-unknown/resume", { method: "POST" });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found" });
    });
});

describe("POST {A}/paused-work/:workId/hold", () => {
    test("holds the work, and gives the count of the waits in retrying that it moved to paused", async () => {
        const paused = fakePausedWork([PAUSED_RUN]);
        const response = await appWith(readyBoot(paused)).request("/run-1/hold", { method: "POST" });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ workId: "run-1", workflows: 1 });
        expect(paused.held).toEqual(["run-1"]);
    });

    test("an id that no paused work of the analysis has gives 404 `not_found`", async () => {
        const response = await appWith(readyBoot(fakePausedWork([PAUSED_RUN]))).request("/run-unknown/hold", { method: "POST" });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found" });
    });
});

describe("with no runtime", () => {
    test("the two routes give 503 `unavailable`", async () => {
        const app = appWith(idleBoot());
        expect((await app.request("")).status).toBe(503);
        expect((await app.request("/run-1/resume", { method: "POST" })).status).toBe(503);
    });
});

/** A background call that a message moved out of its turn. */
const BACKGROUND_CALL: Work = {
    workId: "call-1",
    kind: "call",
    analysisId: A,
    threadId: "thread-1",
    userId: null,
    waiting: [],
    call: {
        id: "call-1",
        shortId: "c1",
        kind: "call",
        state: "running",
        title: "execute_command",
        tool: "execute_command",
        startedAt: PAUSED_AT,
        toolCallId: "tool-1",
        turnId: "turn-1",
        actions: ["stop"],
    },
};

/** The work routes under the mount path of the app. */
function workAppWith(boot: ServerBoot<Handle>): { request: (path: string, init?: RequestInit) => Promise<Response> } {
    const app = new Hono();
    app.route("/api/v1/analyses/:analysisId/work", workRoutes(boot, DEFAULT_PAUSED_WORK_ROUTE_OPTS));
    return { request: async (path, init) => app.request(`/api/v1/analyses/${A}/work${path}`, init) };
}

describe("POST {A}/work/:workId/stop", () => {
    test("stops a background call and names its kind", async () => {
        const work = fakePausedWork([BACKGROUND_CALL]);
        const response = await workAppWith(readyBoot(work)).request("/call-1/stop", { method: "POST" });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ workId: "call-1", kind: "call" });
        expect(work.stopped).toEqual(["call-1"]);
    });

    test("an id that no active work of the analysis has gives 404 `not_found`", async () => {
        const work = fakePausedWork([{ ...BACKGROUND_CALL, analysisId: "analysis-2" }]);
        const response = await workAppWith(readyBoot(work)).request("/call-1/stop", { method: "POST" });

        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found" });
        expect(work.stopped).toEqual([]);
    });

    test("gives 503 `unavailable` with no runtime", async () => {
        expect((await workAppWith(idleBoot()).request("/call-1/stop", { method: "POST" })).status).toBe(503);
    });
});
