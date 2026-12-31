import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { errAsync, okAsync, ResultAsync } from "neverthrow";

import type { WorkbenchState } from "@inflexa-ai/harness";
import { insertAnchor } from "../../../db/primary_mutation.ts";
import { getAnalysis } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { fakePool } from "../../../test_support/fake_pool.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { idleAppDeps, idleBoot } from "../../../test_support/server.ts";
import { buildApp } from "../../app.ts";
import type { ServerBoot } from "../../boot.ts";
import type { PoolRuntime } from "../../http.ts";
import { analysisRoutes, DEFAULT_ANALYSIS_ROUTE_OPTS } from "../analyses.ts";
import { DEFAULT_WORKBENCH_ROUTE_OPTS, workbenchRoutes, type WorkbenchRouteOpts } from "../workbench.ts";

const NO_ROWS = fakePool(() => []);
const MAX_BYTES = 200;

/** A store in memory with the rules of the harness store. */
function memoryStore(): WorkbenchRouteOpts & { readonly purge: (analysisId: string) => void } {
    const rows = new Map<string, WorkbenchState>();
    const key = (analysisId: string, userId: string): string => JSON.stringify([analysisId, userId]);
    return {
        read: (_pool, analysisId, userId) => okAsync(rows.get(key(analysisId, userId)) ?? null),
        write: (_pool, { analysisId, userId, revision, format, state }) => {
            const current = rows.get(key(analysisId, userId))?.revision ?? 0;
            const bytes = Buffer.byteLength(JSON.stringify(state));
            if (bytes > MAX_BYTES) return errAsync({ type: "state_too_large", bytes, maxBytes: MAX_BYTES });
            if (revision !== current) return errAsync({ type: "stale_revision", revision: current });
            rows.set(key(analysisId, userId), { revision: current + 1, format, state });
            return okAsync(current + 1);
        },
        purge: (analysisId) => void rows.delete(key(analysisId, "local")),
    };
}

function appOf(
    store: WorkbenchRouteOpts = memoryStore(),
    boot: ServerBoot<PoolRuntime> = { ...idleBoot(), runtime: () => ({ pool: NO_ROWS, reads: NO_ROWS }) },
) {
    const app = new Hono().route("/analyses/:analysisId", workbenchRoutes(boot, store));
    return {
        read: (analysisId = "a1") => app.request(`/analyses/${analysisId}/workbench`),
        write: (body: unknown) => app.request("/analyses/a1/workbench", { method: "PUT", body: JSON.stringify(body) }),
        send: (body: string) => app.request("/analyses/a1/workbench", { method: "PUT", body }),
    };
}

const STATE = { tabs: [{ path: "/runs/r1/plot.png" }], active: 0, later: { any: null } };

beforeEach(() => {
    freshDb();
    insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: "/study", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    for (const id of ["a1", "a2"]) insertTestAnalysis({ id, createdAt: 1, updatedAt: 1, name: asStr256(id), slug: id, anchorId: "A1", projectId: "p1" });
});

describe("the state of the workbench", () => {
    test("a first write and a read, for this analysis only (scenario: A first write and a read)", async () => {
        const app = appOf();
        expect(await jsonBody(app.read())).toEqual({ revision: 0, format: null, state: null });
        expect(await jsonBody(app.write({ revision: 0, format: 3, state: STATE }))).toEqual({ revision: 1 });
        expect(await jsonBody(app.read())).toEqual({ revision: 1, format: 3, state: STATE });
        expect(await jsonBody(app.read("a2"))).toEqual({ revision: 0, format: null, state: null });
    });

    test("a stale window gets the current revision and changes nothing (scenario: A stale window)", async () => {
        const app = appOf();
        await app.write({ revision: 0, format: 1, state: {} });
        const states = [{ window: "a" }, { window: "b" }];
        const both = await Promise.all(states.map((state) => app.write({ revision: 1, format: 1, state })));
        const won = both.findIndex(({ status }) => status === 200);
        const stale = present(both[1 - won]);
        expect(stale.status).toBe(409);
        expect(await jsonBody(stale)).toEqual({
            error: "stale_revision",
            message: "Another window changed the workbench. Read it again.",
            revision: 2,
        });
        expect(await jsonBody(app.read())).toEqual({ revision: 2, format: 1, state: present(states[won]) });
    });

    test("a write on a state that does not exist gives revision 0", async () => {
        const response = await appOf().write({ revision: 2 ** 31 - 1, format: 1, state: {} });
        expect([response.status, await jsonBody(response)]).toMatchObject([409, { error: "stale_revision", revision: 0 }]);
    });

    test("a state that is too large changes nothing (scenario: A state that is too large)", async () => {
        const app = appOf();
        const stateOf = (bytes: number): object => ({ t: "x".repeat(bytes - JSON.stringify({ t: "" }).length) });
        const response = await app.write({ revision: 0, format: 1, state: stateOf(MAX_BYTES + 1) });
        expect([response.status, (await errorBody(response)).error]).toEqual([413, "body_too_large"]);
        expect(await jsonBody(app.read())).toMatchObject({ revision: 0 });
        expect((await app.write({ revision: 0, format: 1, state: stateOf(MAX_BYTES) })).status).toBe(200);
    });

    test("a state with too many levels changes nothing (scenario: A state that is too deep)", async () => {
        const queries: string[] = [];
        const pool = fakePool(({ text }) => {
            queries.push(text);
            return [{ revision: 1 }];
        });
        const app = appOf(DEFAULT_WORKBENCH_ROUTE_OPTS, { ...idleBoot(), runtime: () => ({ pool, reads: NO_ROWS }) });
        const send = (levels: number): Promise<Response> =>
            Promise.resolve(app.send(`{"revision":0,"format":1,"state":{"a":${"[".repeat(levels - 1)}${"]".repeat(levels - 1)}}}`));
        for (const levels of [101, 30_000]) {
            const response = await send(levels);
            expect([levels, response.status, await errorBody(response)]).toEqual([
                levels,
                400,
                {
                    error: "validation_error",
                    message: "The state of the workbench has more than 100 levels.",
                    details: { formErrors: [], fieldErrors: { state: ["more than 100 levels"] } },
                },
            ]);
        }
        expect(queries).toEqual([]);
        expect((await send(100)).status).toBe(200);
    });

    test("a body of another shape (scenario: A state that is no object)", async () => {
        const app = appOf();
        const good = { revision: 0, format: 1, state: {} };
        const states = [[], "tabs", null, undefined, 1, true].map((state) => ({ state }));
        const revisions = [-1, 0.5, 2 ** 31, "0", undefined].map((revision) => ({ revision }));
        const formats = [0.5, 2 ** 31, -(2 ** 31) - 1, "1", null, undefined].map((format) => ({ format }));
        for (const change of [...states, ...revisions, ...formats]) {
            const response = await app.write({ ...good, ...change });
            expect([change, response.status, (await errorBody(response)).error]).toEqual([change, 400, "validation_error"]);
        }
        expect((await errorBody(app.send("{"))).error).toBe("invalid_json");
        expect(await jsonBody(app.read())).toMatchObject({ revision: 0 });
        expect((await app.write({ ...good, format: 2 ** 31 - 1 })).status).toBe(200);
    });

    test("the state comes back as the client sent it", async () => {
        const app = appOf();
        const state = `{"__proto__":{"a":1},"cell":"a\\u0000b"}`;
        expect((await app.send(`{"revision":0,"format":1,"state":${state}}`)).status).toBe(200);
        expect(await (await app.read()).text()).toBe(`{"revision":1,"format":1,"state":${state}}`);
    });

    test("a write during the delete of the analysis stores nothing (scenario: A deleted analysis)", async () => {
        const store = memoryStore();
        const app = appOf(store);
        expect((await app.write({ revision: 0, format: 1, state: STATE })).status).toBe(200);

        const purged = Promise.withResolvers<null>();
        const finish = Promise.withResolvers<null>();
        const boot: ServerBoot<PoolRuntime> = { ...idleBoot(), runtime: () => ({ pool: NO_ROWS, reads: NO_ROWS }) };
        const deletes = new Hono().route(
            "/analyses/:analysisId",
            analysisRoutes(boot, {
                ...DEFAULT_ANALYSIS_ROUTE_OPTS,
                planTextCleanup: () => undefined,
                busyReasons: () => Promise.resolve([]),
                moveAnalysis: () => okAsync(false),
                disposeWorkspace: () => okAsync({ kind: "absent" }),
                purgeAnalysis: (_pool, analysisId) => {
                    store.purge(analysisId);
                    purged.resolve(null);
                    return ResultAsync.fromSafePromise(finish.promise.then(() => ({ threads: 0, messages: 0, workflows: 0 })));
                },
                removeFarm: () => Promise.resolve(),
            }),
        );
        const deleted = Promise.resolve(deletes.request("/analyses/a1", { method: "DELETE" }));
        await purged.promise;
        const write = Promise.resolve(app.write({ revision: 0, format: 1, state: STATE }));
        // A write that does not wait for the lock ends in less time than this.
        const first = await Promise.race([write.then(({ status }) => status), Bun.sleep(50).then(() => "waits")]);
        finish.resolve(null);

        expect(first).toBe("waits");
        expect((await deleted).status).toBe(200);
        const response = await write;
        expect([response.status, (await errorBody(response)).error]).toEqual([404, "not_found"]);
        expect((await store.read(NO_ROWS, "a1", "local"))._unsafeUnwrap()).toBeNull();
    });

    test("no runtime (scenario: The runtime is not ready)", async () => {
        const app = appOf(memoryStore(), { ...idleBoot(), runtime: () => null });
        for (const response of [await app.read(), await app.write({ revision: 0, format: 1, state: {} })]) {
            expect([response.status, await errorBody(response)]).toMatchObject([503, { error: "unavailable", details: { phase: "starting" } }]);
        }
    });

    test("a store that fails gives no cause to the client", async () => {
        const failure = { type: "query_failed", op: "workbench", cause: new Error("secret") } as const;
        const app = appOf({ read: () => errAsync(failure), write: () => errAsync(failure) });
        for (const response of [await app.read(), await app.write({ revision: 0, format: 1, state: {} })]) {
            const body = await errorBody(response);
            expect([response.status, body.error, JSON.stringify(body).includes("secret")]).toEqual([500, "internal_error", false]);
        }
    });

    test("the calls go to the harness store for the local user only, and a write is no activity (scenario: A write is no activity)", async () => {
        const before = getAnalysis("a1")._unsafeUnwrap();
        const queries: (readonly unknown[])[] = [];
        const answer = (row: object) =>
            fakePool(({ values }) => {
                queries.push(values);
                return [row];
            });
        // The read has a limit of time, and its handle refuses a write.
        const handles = { reads: answer({ revision: 4, format: 3, state: STATE }), pool: answer({ revision: 5 }) };
        const app = appOf(DEFAULT_WORKBENCH_ROUTE_OPTS, { ...idleBoot(), runtime: () => handles });
        expect(await jsonBody(app.read())).toEqual({ revision: 4, format: 3, state: STATE });
        expect(await jsonBody(app.write({ revision: 4, format: 3, state: STATE, userId: "other", user_id: "other" }))).toEqual({ revision: 5 });
        expect(queries).toHaveLength(2);
        for (const values of queries) {
            expect(values).toContain("a1");
            expect(values).toContain("local");
            expect(values).not.toContain("other");
        }
        expect(getAnalysis("a1")._unsafeUnwrap()).toEqual(before);
    });

    test("the app has the routes behind the credential and the guard of the analysis", async () => {
        const token = "a".repeat(64);
        const app = buildApp(idleAppDeps(token));
        const status = async (method: string, id: string, headers: Record<string, string>): Promise<number> =>
            (await app.request(`/api/v1/analyses/${id}/workbench`, { method, headers })).status;
        for (const method of ["GET", "PUT"]) {
            const authorized = { Authorization: `Bearer ${token}` };
            expect([await status(method, "a1", authorized), await status(method, "absent", authorized), await status(method, "a1", {})]).toEqual([
                503, 404, 401,
            ]);
        }
    });
});
