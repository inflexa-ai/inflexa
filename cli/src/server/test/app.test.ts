import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, errAsync, ok, okAsync } from "neverthrow";

import type { ServerBootState, ServerState, ShutdownMode } from "../../api/server.ts";
import type { ClientOpts } from "../../client/api.ts";
import { fetchServerState } from "../../client/server.ts";
import { addItems, createProject, insertAnchor } from "../../db/primary_mutation.ts";
import type { FsError } from "../../lib/fs.ts";
import { releaseInstanceLock } from "../../lib/lock.ts";
import { asStr256 } from "../../lib/types.ts";
import { workspaceRootForAnalysisId } from "../../modules/analysis/output.ts";
import { writeMarker } from "../../modules/anchor/marker.ts";
import { signIn } from "../../test_support/browser_session.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../test_support/db.ts";
import { readRuntime } from "../../test_support/fake_pool.ts";
import { offlineGateOpts } from "../../test_support/license.ts";
import { errorBody, jsonBody } from "../../test_support/response_body.ts";
import { NEWEST_VERSION, recordVersion } from "../../test_support/schema_version.ts";
import { heldBoot, idleAppDeps, idleLifecycle, startTestServer } from "../../test_support/server.ts";
import type { MachineSandboxReadiness } from "../../api/machine.ts";
import { fetchSetupStatus, selectSetupEngine, startPostgresSetup } from "../../client/setup.ts";
import { runtimes } from "../../lib/container.ts";
import { awaitOk } from "../../test_support/result.ts";
import { heldPostgresStack, idleSetup, setupMachine } from "../../test_support/setup.ts";
import * as sandboxGate from "../sandbox_gate.ts";
import type { SetupService } from "../setup.ts";
import { createBrowserSessionStore, type BrowserSessionStore } from "../browser_session.ts";
import { z } from "zod";

import { buildApp, DEFAULT_APP_OPTS } from "../app.ts";
import type { ServerBoot } from "../boot.ts";
import type { ServerLifecycle } from "../lifecycle.ts";
import type { PoolRuntime } from "../http.ts";
import { sourceWork } from "../source_queue.ts";
import { serverRoutes, type ServerRouteOpts } from "../routes/server.ts";
import { anyOf, stringContaining } from "../../test_support/matchers.ts";
import { present } from "../../lib/present.ts";

const TOKEN = "a".repeat(64);
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;

const STARTING: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };

describe("the credential check", () => {
    const { boot } = heldBoot(STARTING);
    const app = buildApp(idleAppDeps(TOKEN, { boot }));

    test("no Authorization header gives 401 `unauthorized`", async () => {
        const response = await app.request("/api/v1/server");
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ error: "unauthorized" });
    });

    test("a wrong token, a token of a different length, or a different scheme gives 401", async () => {
        for (const header of [`Bearer ${"b".repeat(64)}`, "Bearer short", `Basic ${TOKEN}`]) {
            const response = await app.request("/api/v1/server", { headers: { Authorization: header } });
            expect(response.status).toBe(401);
        }
    });

    test("the right token passes", async () => {
        expect((await app.request("/api/v1/server", { headers: AUTH })).status).toBe(200);
    });

    test("each setup route needs the bearer token or a session cookie, and no credential starts no boot", async () => {
        const fake = heldBoot({ ...identity, phase: "setup_required", missing: ["engine"], postgresJob: null });
        const setupApp = buildApp(idleAppDeps(TOKEN, { boot: fake.boot }));
        const requests: [string, RequestInit][] = [
            ["/api/v1/setup", {}],
            ["/api/v1/setup/engine", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "docker" }) }],
            ["/api/v1/setup/postgres", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
            [
                "/api/v1/setup/connection/models",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        provider: "openai",
                        baseURL: "http://127.0.0.1:9/v1",
                        credential: { kind: "command", command: "true", scheme: "bearer" },
                    }),
                },
            ],
        ];
        for (const [path, init] of requests) {
            const response = await setupApp.request(path, init);
            expect(response.status).toBe(401);
            expect(await response.json()).toMatchObject({ error: "unauthorized" });
        }
        expect(fake.starts()).toBe(0);
    });

    test("an unknown path under /api/ is checked first, then gives 404 `not_found`", async () => {
        expect((await app.request("/api/v1/nothing")).status).toBe(401);
        const response = await app.request("/api/v1/nothing", { headers: AUTH });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found" });
    });
});

describe("a newer CLI migrates the database under the server (scenario: A request meets a database of a newer CLI)", () => {
    const { boot } = heldBoot(STARTING);
    const app = buildApp(idleAppDeps(TOKEN, { boot }));

    beforeEach(() => {
        recordVersion(freshDb(), NEWEST_VERSION + 1);
    });
    afterEach(resetDb);

    test.each([
        ["GET", "/api/v1/fs/pins"],
        ["GET", "/api/v1/projects"],
        ["GET", "/api/v1/projects/p1/sources"],
        ["GET", "/api/v1/projects/p1/files/search?q=de&by=words"],
        ["GET", "/api/v1/projects/p1/evidence-pins"],
        ["GET", "/api/v1/projects/p1/files/regions?path=/a.png"],
        ["POST", "/api/v1/open-directory"],
        ["GET", "/api/v1/connectors"],
        ["GET", "/api/v1/store"],
        ["POST", "/api/v1/store/transfers"],
        ["POST", "/api/v1/anchors/prune"],
        ["GET", "/api/v1/analyses"],
        ["GET", "/api/v1/analyses/a1"],
        ["GET", "/api/v1/attention"],
        ["GET", "/api/v1/about-me"],
        ["GET", "/api/v1/paused-work"],
    ])("%s %s gives a 500 with the two versions", async (method, path) => {
        const response = await app.request(path, { method, headers: AUTH });

        expect(response.status).toBe(500);
        const { error, message } = await errorBody(response);
        expect(error).toBe("internal_error");
        for (const part of [`version ${NEWEST_VERSION + 1},`, `version ${NEWEST_VERSION}.`, "`inflexa upgrade`"]) expect(message).toContain(part);
    });

    test.each(["/api/v1/server", "/api/v1/updates", "/api/v1/license"])("%s still answers", async (path) => {
        expect((await app.request(path, { headers: AUTH })).status).toBe(200);
    });

    test("a request with no credential gives 401, with no path of the database and no version", async () => {
        const response = await app.request("/api/v1/projects");
        expect(response.status).toBe(401);
        const { message } = await errorBody(response);
        expect(message).not.toContain("agent.dev.db");
        expect(message).not.toContain(`version ${NEWEST_VERSION + 1}`);
    });
});

describe("the agent routes", () => {
    const { boot } = heldBoot(STARTING);
    const app = buildApp(idleAppDeps(TOKEN, { boot }));

    test("`/api/v1/agents` gives the models of the roles, and `/api/v1/catalog/agents` gives the agents of the catalog", async () => {
        const roles = z
            .object({ agents: z.array(z.looseObject({ role: z.string() })) })
            .parse(await (await app.request("/api/v1/agents", { headers: AUTH })).json());
        const catalog = z
            .object({ agents: z.array(z.looseObject({ id: z.string(), kind: z.string() })) })
            .parse(await (await app.request("/api/v1/catalog/agents", { headers: AUTH })).json());

        expect(roles.agents.map((agent) => agent.role)).toContain("conversation");
        expect(catalog.agents.map((agent) => `${agent.kind}:${agent.id}`)).toContain("builtin:analyst");
    });
});

describe("the file system routes", () => {
    // A boot with no runtime: the routes must answer while the runtime boot is not ready.
    const { boot } = heldBoot(STARTING);
    const app = buildApp(idleAppDeps(TOKEN, { boot }));
    const listPath = "/api/v1/fs/list?path=%2F";

    test("no credential gives 401, and the bearer token gives 200 before the runtime boot is ready", async () => {
        expect((await app.request(listPath)).status).toBe(401);
        expect((await app.request("/api/v1/fs/home")).status).toBe(401);
        const response = await app.request(listPath, { headers: AUTH });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ folder: { path: "/" }, entries: anyOf(Array) });
        expect((await app.request("/api/v1/fs/home", { headers: AUTH })).status).toBe(200);
    });

    test("the pins, the recent files, and the places of the picker are in the group and need the credential", async () => {
        freshDb();
        for (const path of ["/api/v1/fs/pins", "/api/v1/fs/recents", "/api/v1/fs/places"]) {
            expect((await app.request(path)).status).toBe(401);
            expect((await app.request(path, { headers: AUTH })).status).toBe(200);
        }
    });
});

describe("the read route", () => {
    const { boot } = heldBoot(STARTING);
    const app = buildApp(idleAppDeps(TOKEN, { boot }));
    let home = "";
    let figure = "";

    beforeEach(async () => {
        freshDb();
        home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-app-files-")));
        (await writeMarker(home, "A1"))._unsafeUnwrap();
        insertAnchor({ id: "A1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        insertTestAnalysis({ id: "a1", createdAt: 1, updatedAt: 1, name: asStr256("A"), slug: "a", anchorId: "A1", projectId: "p1" });
        const root = (await workspaceRootForAnalysisId("a1"))._unsafeUnwrap();
        mkdirSync(join(root, "runs", "R", "A", "figures"), { recursive: true });
        figure = join(root, "runs", "R", "A", "figures", "volcano.png");
        writeFileSync(figure, "png-bytes");
    });

    afterEach(() => {
        releaseInstanceLock("a1");
        rmSync(home, { recursive: true, force: true });
    });

    function readUrl(query = ""): string {
        return `/api/v1/fs/read?path=${encodeURIComponent(figure)}${query}`;
    }

    test("a browser with the session cookie of `signIn` gets the figure, and the bearer token gets it too", async () => {
        const cookie = await signIn(app, TOKEN);
        const response = await app.request(readUrl(), { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" } });
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("image/png");
        expect(await response.text()).toBe("png-bytes");
        expect((await app.request(readUrl("&analysisId=a1"), { headers: AUTH })).status).toBe(200);
    });

    test("a request with no credential gets 401", async () => {
        const response = await app.request(readUrl());
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ error: "unauthorized" });
    });

    test("an unknown analysis gets 404 from the guard", async () => {
        const response = await app.request(readUrl("&analysisId=nope"), { headers: AUTH });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found", message: stringContaining("nope") });
    });

    test("the evidence and the timeline are behind the credential check and the analysis guard, and they need the runtime", async () => {
        for (const path of ["evidence", "evidence/catching-up", "timeline"]) {
            const anonymous = await app.request(`/api/v1/analyses/a1/${path}`);
            expect(anonymous.status).toBe(401);
            expect(await anonymous.json()).toMatchObject({ error: "unauthorized" });
            const unknown = await app.request(`/api/v1/analyses/nope/${path}`, { headers: AUTH });
            expect(unknown.status).toBe(404);
            expect(await unknown.json()).toMatchObject({ error: "not_found", message: "No analysis has the id nope." });
            const known = await app.request(`/api/v1/analyses/a1/${path}`, { headers: AUTH });
            expect(known.status).toBe(503);
            expect(await known.json()).toMatchObject({ error: "unavailable", details: { phase: "starting" } });
        }
    });

    test("the route `GET {A}/files` does not exist: a known analysis gets the not-found message of the app, not the guard", async () => {
        const response = await app.request("/api/v1/analyses/a1/files?path=runs/R/A/figures/volcano.png", { headers: AUTH });
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found", message: "No route for GET /api/v1/analyses/a1/files." });
    });
});

describe("the session cookie", () => {
    const { boot } = heldBoot(STARTING);
    const app = buildApp(idleAppDeps(TOKEN, { boot }));
    const SIGN_IN_AGAIN = "Run `inflexa gui` again.";

    async function expectUnauthorized(response: Response, message: string): Promise<void> {
        expect(response.status).toBe(401);
        const body = await errorBody(response);
        expect(body.error).toBe("unauthorized");
        expect(body.message).toContain(message);
    }

    test("a signed-in browser reaches an API route with the cookie and no Authorization header", async () => {
        const cookie = await signIn(app, TOKEN);
        const response = await app.request("/api/v1/server", { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" } });
        expect(response.status).toBe(200);
    });

    test("only `fetch` of a signed-in page starts the first read of a source (scenario: A list that is not of the project page starts no read)", async () => {
        freshDb();
        const firstRead = spyOn(sourceWork, "firstRead").mockImplementation(() => undefined);
        try {
            const project = createProject({ name: asStr256("old"), description: null, tags: [] })._unsafeUnwrap();
            const { sourceId } = addItems(project.id, [{ id: randomUUIDv7(), path: "/data/old", isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
            const url = `/api/v1/projects/${project.id}/sources`;
            const page = { Cookie: await signIn(app, TOKEN), "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors" };

            expect((await app.request(url, { headers: AUTH })).status).toBe(200);
            expect((await app.request(url, { headers: { ...page, "Sec-Fetch-Mode": "no-cors" } })).status).toBe(200);
            expect((await app.request(url, { headers: { ...page, "Sec-Purpose": "prefetch" } })).status).toBe(200);
            expect((await app.request(url, { headers: { ...page, "Sec-Fetch-Dest": "image" } })).status).toBe(200);
            expect((await app.request(url, { method: "HEAD", headers: page })).status).toBe(200);
            expect(firstRead).not.toHaveBeenCalled();

            expect((await app.request(url, { headers: page })).status).toBe(200);
            expect(firstRead.mock.calls).toEqual([[present(sourceId, "the source of the add")]]);
        } finally {
            firstRead.mockRestore();
            resetDb();
        }
    });

    test("the bearer token still passes beside a cookie", async () => {
        const cookie = await signIn(app, TOKEN);
        expect(
            (await app.request("/api/v1/server", { headers: { ...AUTH, Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" } })).status,
        ).toBe(200);
    });

    test("a cookie of an unknown session gives 401 with the message that names `inflexa gui`", async () => {
        const name = (await signIn(app, TOKEN)).split("=")[0];
        const response = await app.request("/api/v1/server", {
            headers: { Cookie: `${present(name, "the cookie name")}=${"f".repeat(64)}`, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" },
        });
        await expectUnauthorized(response, SIGN_IN_AGAIN);
    });

    test("a cookie of a restarted server gives 401 with the message that names `inflexa gui`", async () => {
        const cookie = await signIn(app, TOKEN);
        const restarted = buildApp(idleAppDeps(TOKEN, { boot }));
        await expectUnauthorized(
            await restarted.request("/api/v1/server", { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" } }),
            SIGN_IN_AGAIN,
        );
    });

    test("a cookie with a wrong name is no credential, and the message is the default one", async () => {
        const cookie = await signIn(app, TOKEN);
        const response = await app.request("/api/v1/server", {
            headers: { Cookie: cookie.replace("inflexa_session", "other_session"), "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" },
        });
        await expectUnauthorized(response, "Send the token");
    });

    test("the name of the cookie carries the port of the listener", async () => {
        const listener = { port: 8436 };
        const cookie = await signIn(app, TOKEN, listener);
        expect(cookie).toStartWith("inflexa_session_8436=");
        const headers = { Cookie: cookie, Host: "127.0.0.1:8436", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" };
        expect((await app.request("/api/v1/server", { headers }, listener)).status).toBe(200);
        // The production server on 8431 reads a cookie named for 8436 as no cookie.
        const other = { port: 8431 };
        await expectUnauthorized(
            await app.request(
                "/api/v1/server",
                { headers: { Cookie: cookie, Host: "127.0.0.1:8431", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" } },
                other,
            ),
            "Send the token",
        );
    });

    test("Sec-Fetch-Site same-origin and none accept the cookie", async () => {
        const cookie = await signIn(app, TOKEN);
        for (const site of ["same-origin", "none"]) {
            expect((await app.request("/api/v1/server", { headers: { Cookie: cookie, "Sec-Fetch-Site": site, "Sec-Fetch-Dest": "empty" } })).status).toBe(200);
        }
    });

    // A page of a different loopback port passes the Host check, and an old browser sends no Sec-Fetch-Site. With no
    // header, the cookie cannot prove that its own page sent the request.
    test("a cookie with no Sec-Fetch-Site is ignored, with the message for a missing token", async () => {
        const cookie = await signIn(app, TOKEN);
        await expectUnauthorized(await app.request("/api/v1/server", { headers: { Cookie: cookie } }), "Send the token");
    });

    test("Sec-Fetch-Site same-site and cross-site ignore the cookie, with the message for a missing token", async () => {
        const cookie = await signIn(app, TOKEN);
        for (const site of ["same-site", "cross-site"]) {
            await expectUnauthorized(
                await app.request("/api/v1/server", { headers: { Cookie: cookie, "Sec-Fetch-Site": site, "Sec-Fetch-Dest": "empty" } }),
                "Send the token",
            );
        }
    });

    test("the cookie opens an API route for the destinations that the page reads or shows, and for no other one (scenario: The page asks for an API route as code)", async () => {
        const cookie = await signIn(app, TOKEN);
        const ask = (site: string, dest: string | null, credential: Record<string, string> = { Cookie: cookie }) => {
            const headers: Record<string, string> = { ...credential, "Sec-Fetch-Site": site };
            if (dest !== null) headers["Sec-Fetch-Dest"] = dest;
            return app.request("/api/v1/server", { headers });
        };
        const code = ["script", "style", "worker", "sharedworker", "serviceworker", "audioworklet", "paintworklet", "sharedstorageworklet", "xslt", "json"];
        for (const site of ["same-origin", "none"]) {
            for (const dest of [...code, "object", "embed", "frame", "fencedframe", "manifest", "a-later-destination", null]) {
                await expectUnauthorized(await ask(site, dest), "Send the token");
            }
            for (const dest of ["empty", "document", "iframe", "image", "audio", "video"]) expect((await ask(site, dest)).status).toBe(200);
        }
        expect((await ask("same-origin", "script", AUTH)).status).toBe(200);
        const unknown = { Cookie: `${present(cookie.split("=")[0], "the cookie name")}=${"f".repeat(64)}` };
        await expectUnauthorized(await ask("same-origin", "script", unknown), "Send the token");
    });

    test("a navigation opens a route with the cookie for GET only, and a request of the page opens one for each method (scenario: A form sends a request to an API route)", async () => {
        const cookie = await signIn(app, TOKEN);
        const send = (method: string, site: string, dest: string) =>
            app.request("/api/v1/session/nonce", { method, headers: { Cookie: cookie, "Sec-Fetch-Site": site, "Sec-Fetch-Dest": dest } });
        for (const site of ["same-origin", "none"]) {
            for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
                for (const dest of ["document", "iframe", "image", "audio", "video"])
                    await expectUnauthorized(await send(method, site, dest), "Send the token");
            }
            const passed = await send("POST", site, "empty");
            expect(passed.status).toBe(403);
            expect((await errorBody(passed)).error).toBe("forbidden");
        }
    });

    test("the bearer token passes whatever Sec-Fetch-Site says", async () => {
        expect((await app.request("/api/v1/server", { headers: { ...AUTH, "Sec-Fetch-Site": "same-site" } })).status).toBe(200);
    });

    test("only GET on exactly /api/v1/session needs no credential", async () => {
        // The sign-in route answers a GET with no nonce by itself: 401 with the sign-in message, not the default one.
        await expectUnauthorized(await app.request("/api/v1/session"), SIGN_IN_AGAIN);
        await expectUnauthorized(await app.request("/api/v1/session?nonce=abc"), SIGN_IN_AGAIN);
        // These requests are refused by the credential check, before any route.
        for (const [method, path] of [
            ["POST", "/api/v1/session"],
            ["GET", "/api/v1/session/"],
            ["GET", "/api/v1/session/nonce"],
        ] as const) {
            await expectUnauthorized(await app.request(path, { method }), "Send the token");
        }
    });
});

describe("the Host and Origin check", () => {
    const { boot } = heldBoot(STARTING);
    const app = buildApp(idleAppDeps(TOKEN, { boot }));
    // The Bun server that `Bun.serve` passes as `c.env`. The check reads the bound port from it.
    const listener = { port: 8436 };
    const send = async (headers: Record<string, string>, path = "/api/v1/server"): Promise<Response> => await app.request(path, { headers }, listener);

    async function expectForbidden(response: Response, header: "Host" | "Origin"): Promise<void> {
        expect(response.status).toBe(403);
        const body = await errorBody(response);
        expect(body.error).toBe("forbidden");
        expect(body.message).toStartWith(`The ${header} header must be`);
    }

    test("a Host that is not a loopback name gives 403 `forbidden`, before the bearer check", async () => {
        for (const host of [
            "rebind.example:8436",
            "rebind.example",
            "0.0.0.0:8436",
            "127.0.0.1.rebind.example",
            "localhost.rebind.example:8436",
            "127.0.0.1:",
            "127.0.0.1:84x",
        ]) {
            await expectForbidden(await send({ Host: host }), "Host");
        }
    });

    test("a request with no Host header gives 403 `forbidden`", async () => {
        await expectForbidden(await send(AUTH), "Host");
    });

    test("each path is checked, not only the API", async () => {
        await expectForbidden(await send({ Host: "rebind.example:8436" }, "/gui/"), "Host");
    });

    test("each loopback name passes, in each case, with any port or none", async () => {
        // An SSH port-forward gives the browser a different local port than the bound one.
        for (const host of [
            "127.0.0.1:8436",
            "localhost:8436",
            "LOCALHOST:8436",
            "[::1]:8436",
            "127.0.0.1:9000",
            "localhost:9000",
            "[::1]:9000",
            "127.0.0.1",
            "localhost",
        ]) {
            expect((await send({ ...AUTH, Host: host })).status).toBe(200);
        }
    });

    test("an Origin that is not the server gives 403 `forbidden`", async () => {
        for (const origin of [
            "http://rebind.example:8436",
            "null",
            "https://127.0.0.1:8436",
            "http://127.0.0.1.rebind.example",
            "http://localhost.rebind.example:8436",
        ]) {
            await expectForbidden(await send({ ...AUTH, Host: "127.0.0.1:8436", Origin: origin }), "Origin");
        }
    });

    test("a loopback origin passes, by each name, with any port or none", async () => {
        for (const origin of [
            "http://127.0.0.1:8436",
            "http://localhost:8436",
            "http://[::1]:8436",
            "http://127.0.0.1:9000",
            "http://localhost:9000",
            "http://localhost",
        ]) {
            expect((await send({ ...AUTH, Host: "127.0.0.1:8436", Origin: origin })).status).toBe(200);
        }
    });

    test("a real listener gives its bound port to the check", async () => {
        const server = startTestServer();
        try {
            const auth = { Authorization: `Bearer ${server.token}` };
            await expectForbidden(await fetch(`${server.baseUrl}/api/v1/server`, { headers: { ...auth, Host: `rebind.example:${server.port}` } }), "Host");
            await expectForbidden(await fetch(`${server.baseUrl}/api/v1/server`, { headers: { ...auth, Origin: "http://rebind.example" } }), "Origin");
            expect((await fetch(`${server.baseUrl}/api/v1/server`, { headers: auth })).status).toBe(200);
        } finally {
            await server.stop();
        }
    });
});

describe("the web GUI", () => {
    const deps = idleAppDeps(TOKEN, { boot: heldBoot(STARTING).boot });

    test("an app with no licensed bundle serves the activation page at /gui/ with no credential", async () => {
        const response = await buildApp(deps, { ...DEFAULT_APP_OPTS, license: offlineGateOpts() }).request("/gui/");
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toStartWith("text/html");
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        const page = await response.text();
        expect(page).toContain("<title>Inflexa Pro</title>");
        expect(page).not.toContain(TOKEN);
    });

    test("/gui with no trailing slash moves to /gui/, where the page is", async () => {
        const response = await buildApp(deps, { ...DEFAULT_APP_OPTS, license: offlineGateOpts() }).request("/gui");
        expect(response.status).toBe(301);
        expect(response.headers.get("Location")).toBe("/gui/");
    });
});

describe("GET /api/v1/server", () => {
    /** The body of `state` while no setup step runs. */
    function idleState(state: ServerBootState, stopping: ShutdownMode | null): ServerState {
        return state.phase === "ready" ? { ...state, stopping } : { ...state, setupBusy: false, stopping };
    }

    test("gives the state of each phase as the boot holds it", async () => {
        const states: ServerBootState[] = [
            {
                ...STARTING,
                boot: {
                    attemptStartedAt: "2026-10-02T00:00:01.000Z",
                    step: { id: "images", startedAt: "2026-10-02T00:00:03.000Z", progress: { doneBytes: 40, totalBytes: 120 } },
                    done: [{ id: "container_engine", startedAt: "2026-10-02T00:00:01.000Z", endedAt: "2026-10-02T00:00:03.000Z" }],
                },
            },
            { ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "claude-test" } },
            {
                ...identity,
                phase: "setup_required",
                missing: ["postgres", "connection"],
                postgresJob: {
                    state: "failed",
                    startedAt: "2026-10-02T00:00:01.000Z",
                    failedAt: "2026-10-02T00:00:04.000Z",
                    failedStep: "containers",
                    message: "the postgres container exited with code 1",
                    reason: null,
                    done: [{ id: "settings", startedAt: "2026-10-02T00:00:01.000Z", endedAt: "2026-10-02T00:00:02.000Z" }],
                },
            },
            {
                ...identity,
                phase: "failed",
                bootError: { code: "postgres_unavailable", message: "start Postgres", detailLines: ["ECONNREFUSED"] },
                attemptStartedAt: "2026-10-02T00:00:01.000Z",
                failedAt: "2026-10-02T00:00:09.000Z",
                failedStep: "containers",
            },
        ];
        for (const state of states) {
            const response = await buildApp(idleAppDeps(TOKEN, { boot: heldBoot(state).boot })).request("/api/v1/server", {
                headers: AUTH,
            });
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual(idleState(state, null));
        }
    });

    test("gives the mode of a stop in progress in each phase, and the phase does not change", async () => {
        const ready: ServerBootState = { ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "claude-test" } };
        for (const state of [STARTING, ready]) {
            const lifecycle = recordingLifecycle(0);
            const app = buildApp(idleAppDeps(TOKEN, { boot: heldBoot(state).boot, lifecycle }));
            const read = async (): Promise<unknown> => (await app.request("/api/v1/server", { headers: AUTH })).json();
            expect(await read()).toEqual(idleState(state, null));

            const stop = await app.request("/api/v1/server/shutdown", {
                method: "POST",
                headers: { ...AUTH, "Content-Type": "application/json" },
                body: JSON.stringify({ mode: "drain" }),
            });
            expect(stop.status).toBe(202);
            expect(await read()).toEqual(idleState(state, "drain"));
        }
    });
});

describe("the setup step of the server state", () => {
    test("GET /api/v1/server and POST /api/v1/server/boot give `setupBusy` in each phase except `ready` (scenario: A setup run does not start while a setup step of the server runs)", async () => {
        const failed: ServerBootState = {
            ...identity,
            phase: "failed",
            bootError: { code: "infra_unready", message: "y", detailLines: [] },
            attemptStartedAt: identity.startedAt,
            failedAt: identity.startedAt,
            failedStep: null,
        };
        const setupRequired: ServerBootState = { ...identity, phase: "setup_required", missing: ["postgres"], postgresJob: null };
        const ready: ServerBootState = { ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "claude-test" } };
        for (const busy of [true, false]) {
            const setup: SetupService = { ...idleSetup(), busy: () => busy };
            for (const state of [STARTING, setupRequired, failed]) {
                const app = buildApp(idleAppDeps(TOKEN, { boot: heldBoot(state).boot, setup }));
                expect(await (await app.request("/api/v1/server", { headers: AUTH })).json()).toEqual({ ...state, setupBusy: busy, stopping: null });
                expect(await (await app.request("/api/v1/server/boot", { method: "POST", headers: AUTH })).json()).toEqual({
                    ...state,
                    setupBusy: busy,
                    stopping: null,
                });
            }
            const app = buildApp(idleAppDeps(TOKEN, { boot: heldBoot(ready).boot, setup }));
            expect(await (await app.request("/api/v1/server", { headers: AUTH })).json()).toEqual({ ...ready, stopping: null });
        }
    });
});

describe("the browser sessions after a restart", () => {
    function appOf(sessions: BrowserSessionStore): ReturnType<typeof buildApp> {
        return buildApp(idleAppDeps(TOKEN, { boot: heldBoot(STARTING).boot, sessions }), { ...DEFAULT_APP_OPTS, license: offlineGateOpts() });
    }

    test("a store that adopts the digests of the predecessor accepts its cookie, and a different secret gets 401", async () => {
        const predecessorSessions = createBrowserSessionStore();
        const cookie = await signIn(appOf(predecessorSessions), TOKEN);
        const successorSessions = createBrowserSessionStore();
        successorSessions.adopt(predecessorSessions.digests());
        const successor = appOf(successorSessions);

        const accepted = await successor.request("/api/v1/server", { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" } });
        expect(accepted.status).toBe(200);

        const name = present(cookie.split("=")[0]);
        const other = await successor.request("/api/v1/server", {
            headers: { Cookie: `${name}=${"f".repeat(64)}`, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" },
        });
        expect(other.status).toBe(401);
        expect(await errorBody(other)).toMatchObject({ error: "unauthorized" });
    });

    test("a store that adopts nothing refuses the cookie of the predecessor", async () => {
        const cookie = await signIn(appOf(createBrowserSessionStore()), TOKEN);
        const response = await appOf(createBrowserSessionStore()).request("/api/v1/server", {
            headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" },
        });
        expect(response.status).toBe(401);
    });
});

describe("POST /api/v1/server/boot", () => {
    test("starts the boot and gives 202 with the state", async () => {
        const failed: ServerBootState = {
            ...identity,
            phase: "failed",
            bootError: { code: "infra_unready", message: "y", detailLines: [] },
            attemptStartedAt: identity.startedAt,
            failedAt: identity.startedAt,
            failedStep: null,
        };
        const fake = heldBoot(failed);
        const response = await buildApp(idleAppDeps(TOKEN, { boot: fake.boot })).request("/api/v1/server/boot", {
            method: "POST",
            headers: AUTH,
        });
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ ...failed, setupBusy: false, stopping: null });
        expect(fake.starts()).toBe(1);
    });

    test("starts an attempt from `setup_required`, and gives 202 with the state", async () => {
        const setupRequired: ServerBootState = { ...identity, phase: "setup_required", missing: ["connection"], postgresJob: null };
        const fake = heldBoot(setupRequired);
        const response = await buildApp(idleAppDeps(TOKEN, { boot: fake.boot })).request("/api/v1/server/boot", { method: "POST", headers: AUTH });
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ ...setupRequired, setupBusy: false, stopping: null });
        expect(fake.starts()).toBe(1);
    });

    test("gives the start request of the body to the boot, and a request with no body starts no engine", async () => {
        const fake = heldBoot(STARTING);
        const app = buildApp(idleAppDeps(TOKEN, { boot: fake.boot }));
        const send = (body: string | undefined): Promise<Response> =>
            Promise.resolve(app.request("/api/v1/server/boot", { method: "POST", headers: { ...AUTH, "Content-Type": "application/json" }, body }));

        expect((await send(JSON.stringify({ startEngine: true }))).status).toBe(202);
        expect((await send(undefined)).status).toBe(202);
        expect((await send("{}")).status).toBe(202);

        expect(fake.requests()).toEqual([{ startEngine: true }, {}, {}]);
    });

    test("a start request that is not a boolean gives 400 `validation_error`, and starts no boot", async () => {
        const fake = heldBoot(STARTING);
        const response = await buildApp(idleAppDeps(TOKEN, { boot: fake.boot })).request("/api/v1/server/boot", {
            method: "POST",
            headers: { ...AUTH, "Content-Type": "application/json" },
            body: JSON.stringify({ startEngine: "yes" }),
        });

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "validation_error", details: { fieldErrors: { startEngine: anyOf(Array) } } });
        expect(fake.starts()).toBe(0);
    });

    test("a body that is not JSON gives 400 `invalid_json`, and starts no boot", async () => {
        const fake = heldBoot(STARTING);
        const response = await buildApp(idleAppDeps(TOKEN, { boot: fake.boot })).request("/api/v1/server/boot", {
            method: "POST",
            headers: { ...AUTH, "Content-Type": "application/json" },
            body: "{startEngine",
        });

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_json" });
        expect(fake.starts()).toBe(0);
    });

    test("gives the mode of a stop in progress in the 202 body", async () => {
        const lifecycle = recordingLifecycle(0);
        lifecycle.requestShutdown("now");
        const response = await buildApp(idleAppDeps(TOKEN, { boot: heldBoot(STARTING).boot, lifecycle })).request("/api/v1/server/boot", {
            method: "POST",
            headers: AUTH,
        });
        expect(response.status).toBe(202);
        expect(await response.json()).toMatchObject({ phase: "starting", stopping: "now" });
    });
});

describe("a handler that throws", () => {
    test("gives 500 `internal_error` with generic text, never the cause", async () => {
        const app = buildApp(idleAppDeps(TOKEN, { boot: heldBoot(STARTING).boot }));
        app.get("/api/v1/boom", () => {
            throw new Error("secret internal detail");
        });
        const response = await app.request("/api/v1/boom", { headers: AUTH });
        expect(response.status).toBe(500);
        const body: unknown = await response.json();
        expect(body).toMatchObject({ error: "internal_error" });
        expect(JSON.stringify(body)).not.toContain("secret internal detail");
    });
});

describe("the client against the app (no port)", () => {
    const state: ServerBootState = { ...identity, phase: "ready", connection: { provider: "openai", mode: "direct", model: "gpt-test" } };
    const app = buildApp(idleAppDeps(TOKEN, { boot: heldBoot(state).boot }));
    const clientWith = (token: string): ClientOpts => ({
        discover: () => okAsync({ baseUrl: "http://127.0.0.1:8436", token }),
        fetch: async (url, init) => await app.request(url, init),
    });

    test("fetchServerState gives the state that the route sends", async () => {
        expect((await fetchServerState(clientWith(TOKEN)))._unsafeUnwrap()).toEqual({ ...state, stopping: null } satisfies ServerState);
    });

    test("a stale token is an `http` 401 with the `unauthorized` body", async () => {
        expect((await fetchServerState(clientWith("c".repeat(64))))._unsafeUnwrapErr()).toMatchObject({
            type: "http",
            status: 401,
            body: { error: "unauthorized" },
        });
    });
});

// The fetchers of the setup routes, against the app: a path or a method that the client and the server spell
// differently fails here.
describe("the setup client against the app (no port)", () => {
    const IMAGES: MachineSandboxReadiness = {
        image: { state: "present", image: "sandbox:test" },
        store: "installed",
        catalogFarmPresent: true,
        downloadBytes: { image: null, store: null },
    };

    function clientOf(service: SetupService): { opts: ClientOpts; starts: () => number } {
        const fake = heldBoot({ ...identity, phase: "setup_required", missing: ["engine", "postgres"], postgresJob: null });
        const app = buildApp(idleAppDeps(TOKEN, { boot: fake.boot, setup: service }));
        return {
            opts: { discover: () => okAsync({ baseUrl: "http://127.0.0.1:8436", token: TOKEN }), fetch: async (url, init) => await app.request(url, init) },
            starts: fake.starts,
        };
    }

    test("fetchSetupStatus gives the body of GET /api/v1/setup", async () => {
        const readiness = spyOn(sandboxGate, "readMachineSandboxReadiness").mockImplementation(() => Promise.resolve(IMAGES));
        try {
            const status = await awaitOk(fetchSetupStatus(clientOf(setupMachine().service).opts));
            expect(status).toMatchObject({ engine: { selected: null }, postgres: { provisioned: false, job: null }, images: IMAGES, license: null });
        } finally {
            readiness.mockRestore();
        }
    });

    test("selectSetupEngine sends PUT /api/v1/setup/engine, and a refusal is an `http` 409 with the message", async () => {
        const { world, service } = setupMachine();
        const client = clientOf(service);
        expect(await awaitOk(selectSetupEngine("docker", client.opts))).toMatchObject({ selected: "docker", ready: true });
        expect(world.selected).toBe(runtimes.docker);
        expect(client.starts()).toBe(1);

        expect((await selectSetupEngine("podman", client.opts))._unsafeUnwrapErr()).toMatchObject({
            type: "http",
            status: 409,
            body: { error: "conflict", message: `${runtimes.podman.label} is installed but not running.` },
        });
    });

    test("startPostgresSetup sends POST /api/v1/setup/postgres with the body, and gets the running job", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        const held = heldPostgresStack();
        world.stack = held.stack;
        const started = await awaitOk(startPostgresSetup({ port: 6000 }, clientOf(service).opts));
        expect(started).toMatchObject({ job: { state: "running" } });
        expect(world.saves).toEqual([{ port: 6000 }]);
        held.end(null);
    });
});

/**
 * A lifecycle that records each stop request and each restart request, and keeps the mode of the first stop, as the
 * real one does. A restart with `successorFault` set starts no stop and gives the fault.
 */
function recordingLifecycle(
    activeTurns: number,
    successorFault: FsError | null = null,
): ServerLifecycle & { requests: ShutdownMode[]; restarts: ShutdownMode[] } {
    const requests: ShutdownMode[] = [];
    const restarts: ShutdownMode[] = [];
    let first: ShutdownMode | null = null;
    let restarting = false;
    return {
        requests,
        restarts,
        requestShutdown: (mode) => {
            requests.push(mode);
            first ??= mode;
            return { mode: first, activeTurns };
        },
        requestRestart: (mode) => {
            restarts.push(mode);
            if (successorFault !== null) return err(successorFault);
            if (first === null) restarting = true;
            first ??= mode;
            return ok({ mode: first, activeTurns });
        },
        restarting: () => restarting,
        stopping: () => first,
        stopForSignal: () => undefined,
        stoppedBySignal: () => false,
    };
}

describe("POST /api/v1/server/shutdown", () => {
    const idle = heldBoot(STARTING).boot;

    test.each([["now"], ["drain"]] as const)("mode %s gives 202 at once, with the mode and the running turns", async (mode) => {
        const lifecycle = recordingLifecycle(2);
        const response = await buildApp(idleAppDeps(TOKEN, { boot: idle, lifecycle })).request("/api/v1/server/shutdown", {
            method: "POST",
            headers: { ...AUTH, "Content-Type": "application/json" },
            body: JSON.stringify({ mode }),
        });
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ mode, activeTurns: 2 });
        expect(lifecycle.requests).toEqual([mode]);
    });

    test("a mode that is not `now` or `drain` gives 400 `validation_error`, and starts no stop", async () => {
        const lifecycle = recordingLifecycle(0);
        const response = await buildApp(idleAppDeps(TOKEN, { boot: idle, lifecycle })).request("/api/v1/server/shutdown", {
            method: "POST",
            headers: { ...AUTH, "Content-Type": "application/json" },
            body: JSON.stringify({ mode: "later" }),
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "validation_error" });
        expect(lifecycle.requests).toEqual([]);
    });

    test("needs the bearer token", async () => {
        const lifecycle = recordingLifecycle(0);
        const response = await buildApp(idleAppDeps(TOKEN, { boot: idle, lifecycle })).request("/api/v1/server/shutdown", {
            method: "POST",
            body: JSON.stringify({ mode: "now" }),
        });
        expect(response.status).toBe(401);
        expect(lifecycle.requests).toEqual([]);
    });
});

describe("POST /api/v1/server/restart", () => {
    const idle = heldBoot(STARTING).boot;

    function restart(lifecycle: ServerLifecycle, init: RequestInit): Promise<Response> {
        return Promise.resolve(buildApp(idleAppDeps(TOKEN, { boot: idle, lifecycle })).request("/api/v1/server/restart", init));
    }

    test.each([["now"], ["drain"]] as const)("mode %s gives 202 with the accepted stop, and asks the lifecycle for a restart", async (mode) => {
        const lifecycle = recordingLifecycle(1);
        const response = await restart(lifecycle, { method: "POST", headers: { ...AUTH, "Content-Type": "application/json" }, body: JSON.stringify({ mode }) });
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ mode, activeTurns: 1 });
        expect(lifecycle.restarts).toEqual([mode]);
        expect(lifecycle.requests).toEqual([]);
    });

    test("a body that is not a stop mode gives 400 `validation_error`, and starts no restart", async () => {
        const lifecycle = recordingLifecycle(0);
        for (const body of [JSON.stringify({ mode: "later" }), JSON.stringify({})]) {
            const response = await restart(lifecycle, { method: "POST", headers: { ...AUTH, "Content-Type": "application/json" }, body });
            expect(response.status).toBe(400);
            expect((await errorBody(response)).error).toBe("validation_error");
        }
        expect(lifecycle.restarts).toEqual([]);
    });

    test("a successor that does not start gives 500 `internal_error`, and the server does not stop", async () => {
        const lifecycle = recordingLifecycle(0, { type: "io_failed", op: "start the successor of the server", cause: new Error("spawn inflexa ENOENT") });
        const response = await restart(lifecycle, {
            method: "POST",
            headers: { ...AUTH, "Content-Type": "application/json" },
            body: JSON.stringify({ mode: "now" }),
        });
        expect(response.status).toBe(500);
        expect(await errorBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
        expect(lifecycle.stopping()).toBeNull();
    });

    test("needs the bearer token", async () => {
        const lifecycle = recordingLifecycle(0);
        const response = await restart(lifecycle, { method: "POST", body: JSON.stringify({ mode: "now" }) });
        expect(response.status).toBe(401);
        expect(lifecycle.restarts).toEqual([]);
    });
});

describe("GET /api/v1/server/activity", () => {
    const counts = (durable: ServerRouteOpts["durableWork"]): ServerRouteOpts => ({
        runningTurnCount: () => 1,
        durableWork: durable,
    });
    // The route passes the pool of the runtime to the ledger read and reads nothing else of it.
    const runtime: PoolRuntime = readRuntime({ query: () => Promise.reject(new Error("the route must not query the pool")) });
    const readyBoot: ServerBoot<PoolRuntime> = { state: () => STARTING, runtime: () => runtime, start: () => Promise.resolve() };

    async function activity(boot: ServerBoot<PoolRuntime>, opts: ServerRouteOpts, lifecycle: ServerLifecycle = idleLifecycle()): Promise<unknown> {
        const response = await serverRoutes(boot, idleSetup(), lifecycle, opts).request("/activity");
        expect(response.status).toBe(200);
        return await jsonBody(response);
    }

    test("counts the turns and the durable work of the ledger", async () => {
        const body = await activity(
            readyBoot,
            counts(() => okAsync({ runs: 3, turns: 0 })),
        );
        expect(body).toEqual({ stopping: null, turns: 1, durable: { state: "counted", runs: 3 } });
    });

    test("with no runtime, no workflow runs in the server", async () => {
        const body = await activity(
            heldBoot(STARTING).boot,
            counts(() => okAsync({ runs: 9, turns: 9 })),
        );
        expect(body).toHaveProperty("durable", { state: "no_runtime" });
    });

    test("a ledger read that fails is `unreadable`, and a stop in progress shows its mode", async () => {
        const lifecycle = recordingLifecycle(0);
        lifecycle.requestShutdown("drain");
        const body = await activity(
            readyBoot,
            counts(() => errAsync(new Error("pg down"))),
            lifecycle,
        );
        expect(body).toHaveProperty("durable", { state: "unreadable" });
        expect(body).toHaveProperty("stopping", "drain");
    });
});
