import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { err, ok } from "neverthrow";
import { z } from "zod";

import { env } from "../../../lib/env.ts";
import type { LicenseGateOpts } from "../../../modules/license/gate.ts";
import { writeLicenseRecord } from "../../../modules/license/store.ts";
import { childAuthPath, runAuth0Child, writeAuthFile } from "../../../test_support/auth0_child.ts";
import { signIn as signInBrowser } from "../../../test_support/browser_session.ts";
import {
    fakeHttp,
    fakeSignIn,
    fixtureArchive,
    json,
    manualTimer,
    removeLicenseFiles,
    seedInstalledBundle,
    settleActivation,
    TEST_BUCKET_URL,
    TEST_CLI_VERSION,
    testGateOpts,
    type FakeHttp,
    type FakeSignIn,
} from "../../../test_support/license.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { idleBoot, idleLifecycle } from "../../../test_support/server.ts";
import { buildApp } from "../../app.ts";
import { createPageGrantStore } from "../../report_page_grants.ts";
import { DEFAULT_LICENSE_GATE_OPTS } from "../license.ts";

const TOKEN = "a".repeat(64);
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const START = Date.parse("2026-12-01T10:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

const stateSchema = z.looseObject({ state: z.string() });

let archive: Awaited<ReturnType<typeof fixtureArchive>>;
let base: string;

beforeAll(async () => {
    archive = await fixtureArchive({ "index.html": "<!doctype html><title>Inflexa Pro</title>" });
});

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-license-routes-")));
});

afterEach(() => {
    removeLicenseFiles();
    rmSync(base, { recursive: true, force: true });
});

/** A Nexus that licenses each credential and offers the fixture bundle, and a bucket that serves it. */
function licensingNexus(license: () => Response = () => json({ licensed: true })): FakeHttp {
    return fakeHttp((url) => {
        if (url.origin === TEST_BUCKET_URL) return new Response(archive.bytes);
        if (url.pathname.endsWith("/bundle")) return json({ version: "v1.2.3", sha256: archive.sha256, url: `${TEST_BUCKET_URL}/v1.2.3.tar.gz` });
        return license();
    });
}

function appWith(license: Partial<LicenseGateOpts> & { http: FakeHttp }): ReturnType<typeof buildApp> {
    return buildApp(
        { token: TOKEN, lifecycle: idleLifecycle(), boot: idleBoot(), pageGrants: createPageGrantStore() },
        { now: () => START, license: { ...testGateOpts({ http: license.http, guiDir: join(base, "gui"), now: () => START }), ...license } },
    );
}

async function stateOf(app: ReturnType<typeof buildApp>, headers: Record<string, string> = AUTH): Promise<z.infer<typeof stateSchema>> {
    const response = await app.request("/api/v1/license", { headers });
    expect(response.status).toBe(200);
    return stateSchema.parse(await jsonBody(response));
}

function postKey(app: ReturnType<typeof buildApp>, body: unknown): Promise<Response> {
    return Promise.resolve(
        app.request("/api/v1/license/key", { method: "POST", headers: { ...AUTH, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    );
}

function postCheck(app: ReturnType<typeof buildApp>, headers: Record<string, string> = AUTH): Promise<Response> {
    return Promise.resolve(app.request("/api/v1/license/check", { method: "POST", headers }));
}

/** The fixture bundle on disk, recorded for this CLI version: an activation then asks for the license only and downloads nothing. */
function seedBundle(): Promise<void> {
    return seedInstalledBundle(join(base, "gui"), "v1.2.3", { "index.html": "<!doctype html><title>Inflexa Pro</title>" });
}

describe("the credential of the license routes", () => {
    test("no credential: each license route answers 401 `unauthorized`, writes no key, and calls no Nexus", async () => {
        const http = licensingNexus();
        const signIn = fakeSignIn();
        const app = appWith({ http, signIn });
        const requests: [string, RequestInit][] = [
            ["/api/v1/license", {}],
            ["/api/v1/license/sign-in", { method: "POST" }],
            ["/api/v1/license/key", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: "lk" }) }],
        ];
        for (const [path, init] of requests) {
            const response = await app.request(path, init);
            expect(response.status).toBe(401);
            expect((await errorBody(response)).error).toBe("unauthorized");
        }
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(http.requests).toEqual([]);
        expect(signIn.tokenCalls() + signIn.flowCalls()).toBe(0);
    });

    test("a signed-in browser reads the state with its session cookie", async () => {
        const app = appWith({ http: licensingNexus() });
        const cookie = await signInBrowser(app, TOKEN);
        expect(await stateOf(app, { Cookie: cookie, "Sec-Fetch-Site": "same-origin" })).toEqual({ state: "checking" });
    });
});

describe("GET /api/v1/license", () => {
    test("an idle gate shows `checking` and starts one activation", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: licensingNexus(), signIn });
        expect(await stateOf(app)).toEqual({ state: "checking" });
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "signed_out", notice: null });
        expect(signIn.tokenCalls()).toBe(1);
    });

    test("the poll starts no activation after the first: a signed_out gate stays as it is", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: licensingNexus(), signIn });
        await stateOf(app);
        await settleActivation();
        for (let i = 0; i < 3; i++) await stateOf(app);
        await settleActivation();
        expect(signIn.tokenCalls()).toBe(1);
    });

    test("a licensed sign-in reaches `ready` with the version", async () => {
        await seedBundle();
        const app = appWith({ http: licensingNexus(), signIn: fakeSignIn(() => ({ kind: "token", token: "at" })) });
        await stateOf(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
    });
});

describe("the source in GET /api/v1/license", () => {
    const ACME = { id: "0193b1c2-7c00-7000-8000-000000000001", name: "Acme" };

    test("ready with the source of a key: the body is the exact JSON of the spec", async () => {
        await seedBundle();
        const app = appWith({ http: licensingNexus(() => json({ licensed: true, key: { nickname: "Lab PC 1" }, organization: ACME })) });
        expect((await postKey(app, { key: "lk_live_abc" })).status).toBe(202);
        await settleActivation();
        expect(await stateOf(app)).toEqual({
            state: "ready",
            version: "v1.2.3",
            source: { kind: "key", nickname: "Lab PC 1", organization: { id: ACME.id, name: "Acme" } },
        });
    });

    test("ready with the source of a signed-in user: the body names the organizations", async () => {
        await seedBundle();
        const app = appWith({
            http: licensingNexus(() => json({ licensed: true, organizations: [ACME] })),
            signIn: fakeSignIn(() => ({ kind: "token", token: "at" })),
        });
        await stateOf(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3", source: { kind: "user", organizations: [ACME] } });
    });

    test("ready with no answer from Nexus: a recorded bundle and a licensed answer 3 days ago give ready with no `source`", async () => {
        await seedBundle();
        await awaitOk(
            writeLicenseRecord({ confirmedAt: new Date(START - 3 * DAY).toISOString(), bundle: { version: "v1.2.3", cliVersion: TEST_CLI_VERSION } }),
        );
        const http = licensingNexus(() => json({ code: 503, message: "down" }, 503));
        const app = appWith({ http, signIn: fakeSignIn(() => ({ kind: "token", token: "at" })) });
        await stateOf(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
        expect(http.count("/api/v1/me/license")).toBe(1);
    });
});

describe("POST /api/v1/license/check", () => {
    test("no credential answers 401 `unauthorized` and starts no activation", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: licensingNexus(), signIn });
        const response = await postCheck(app, {});
        expect(response.status).toBe(401);
        expect((await errorBody(response)).error).toBe("unauthorized");
        await settleActivation();
        expect(signIn.tokenCalls()).toBe(0);
    });

    test("an idle gate answers 202 `checking` and starts the activation", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: licensingNexus(), signIn });
        const response = await postCheck(app);
        expect(response.status).toBe(202);
        expect(await jsonBody(response)).toEqual({ state: "checking" });
        await settleActivation();
        expect(signIn.tokenCalls()).toBe(1);
    });

    test("signed_out: a person who signed in with `inflexa auth login` gets the license at the next check", async () => {
        let signedIn = false;
        const signIn = fakeSignIn(() => (signedIn ? { kind: "token", token: "at" } : { kind: "none", notice: null }));
        await seedBundle();
        const app = appWith({ http: licensingNexus(), signIn });
        await postCheck(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "signed_out", notice: null });
        signedIn = true;
        expect((await postCheck(app)).status).toBe(202);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
        expect(signIn.tokenCalls()).toBe(2);
    });

    test("unlicensed: a person who got a seat gets the license at the next check", async () => {
        let licensed = false;
        await seedBundle();
        const app = appWith({ http: licensingNexus(() => json({ licensed })), signIn: fakeSignIn(() => ({ kind: "token", token: "at" })) });
        await postCheck(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "unlicensed" });
        licensed = true;
        await postCheck(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
    });

    test("failed: the next check asks again", async () => {
        const http = licensingNexus(() => json({ code: 503 }, 503));
        const app = appWith({ http, signIn: fakeSignIn(() => ({ kind: "token", token: "at" })) });
        await postCheck(app);
        await settleActivation();
        expect((await stateOf(app)).state).toBe("failed");
        await postCheck(app);
        await settleActivation();
        expect(http.count("/api/v1/me/license")).toBe(2);
    });

    test("a ready gate, and a gate that checks, start no activation", async () => {
        await seedBundle();
        const held = Promise.withResolvers<Response>();
        let answer: () => Response | Promise<Response> = () => held.promise;
        const http = fakeHttp(() => answer());
        const app = appWith({ http, signIn: fakeSignIn(() => ({ kind: "token", token: "at" })) });
        await postCheck(app);
        expect(await jsonBody(postCheck(app))).toEqual({ state: "checking" });
        held.resolve(json({ licensed: true }));
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
        answer = () => json({ licensed: true });
        expect(await jsonBody(postCheck(app))).toEqual({ state: "ready", version: "v1.2.3" });
        await settleActivation();
        expect(http.count("/api/v1/me/license")).toBe(1);
    });

    test("a signed-in browser sends the check with its session cookie", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: licensingNexus(), signIn });
        const cookie = await signInBrowser(app, TOKEN);
        expect((await postCheck(app, { Cookie: cookie, "Sec-Fetch-Site": "same-origin" })).status).toBe(202);
        await settleActivation();
        expect(signIn.tokenCalls()).toBe(1);
    });
});

describe("POST /api/v1/license/sign-in", () => {
    /** A device flow whose end the test decides, and that settles after the handler of the gate ran. */
    function heldFlow(): { readonly signIn: FakeSignIn; end(notice: string): Promise<void> } {
        const decided = Promise.withResolvers<string>();
        const finished = decided.promise.then((notice) => err(notice));
        return {
            signIn: fakeSignIn(undefined, () =>
                ok({ userCode: "WXYZ-1234", verificationUri: "https://auth.test/activate?user_code=WXYZ-1234", expiresInSeconds: 600, finish: () => finished }),
            ),
            end: async (notice) => {
                decided.resolve(notice);
                await finished.then(() => undefined);
            },
        };
    }

    test("a sign-in in progress: two posts start one device flow, and the two answers give the same code", async () => {
        const { signIn } = heldFlow();
        const app = appWith({ http: licensingNexus(), signIn });
        const [first, second] = await Promise.all([
            app.request("/api/v1/license/sign-in", { method: "POST", headers: AUTH }),
            app.request("/api/v1/license/sign-in", { method: "POST", headers: AUTH }),
        ]);
        const expected = {
            state: "signing_in",
            userCode: "WXYZ-1234",
            verificationUri: "https://auth.test/activate?user_code=WXYZ-1234",
            expiresAt: new Date(START + 600_000).toISOString(),
        };
        for (const response of [first, second]) {
            expect(response.status).toBe(202);
            expect(await jsonBody(response)).toEqual(expected);
        }
        expect(signIn.flowCalls()).toBe(1);
    });

    test("a device flow that expires: the state is `signed_out` with a notice that names the expired code", async () => {
        const held = heldFlow();
        const app = appWith({ http: licensingNexus(), signIn: held.signIn });
        expect((await app.request("/api/v1/license/sign-in", { method: "POST", headers: AUTH })).status).toBe(202);
        await held.end("The sign-in code expired before it was confirmed. Select Sign in again.");
        expect(await stateOf(app)).toEqual({ state: "signed_out", notice: "The sign-in code expired before it was confirmed. Select Sign in again." });
    });
});

describe("POST /api/v1/license/key", () => {
    test("a key answers 202, is kept trimmed with mode 0600, and the activation sends it to Nexus", async () => {
        await seedBundle();
        const http = licensingNexus();
        const app = appWith({ http });
        const response = await postKey(app, { key: "  lk_live_abc  " });
        expect(response.status).toBe(202);
        expect(await jsonBody(response)).toEqual({ state: "checking" });
        expect(readFileSync(env.licenseKeyPath, "utf8")).toBe("lk_live_abc\n");
        expect(statSync(env.licenseKeyPath).mode & 0o777).toBe(0o600);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
        expect(http.requests.map((r) => r.headers.get("X-Inflexa-License-Key"))).toEqual(["lk_live_abc"]);
    });

    test("a key of 256 characters is kept", async () => {
        await seedBundle();
        const http = licensingNexus();
        const app = appWith({ http });
        expect((await postKey(app, { key: "k".repeat(256) })).status).toBe(202);
        await settleActivation();
        expect(http.requests[0]?.headers.get("X-Inflexa-License-Key")).toBe("k".repeat(256));
    });

    test("an empty key, a key with a control character, and each other bad key answer 400 `validation_error` and write no key file", async () => {
        const http = licensingNexus();
        const app = appWith({ http });
        const bad: unknown[] = [
            { key: "" },
            { key: "   " },
            { key: "lk\nlive" },
            { key: "lk\u0000x" },
            { key: "lk live" },
            { key: "lké" },
            { key: "k".repeat(257) },
            { key: 5 },
            {},
        ];
        for (const body of bad) {
            const response = await postKey(app, body);
            expect(response.status).toBe(400);
            expect((await errorBody(response)).error).toBe("validation_error");
        }
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(http.requests).toEqual([]);
    });

    test("a body that is not JSON answers 400 `invalid_json`", async () => {
        const app = appWith({ http: licensingNexus() });
        const response = await app.request("/api/v1/license/key", { method: "POST", headers: AUTH, body: "lk_live" });
        expect(response.status).toBe(400);
        expect((await errorBody(response)).error).toBe("invalid_json");
        expect(existsSync(env.licenseKeyPath)).toBe(false);
    });
});

describe("the daily question ends the browser sessions", () => {
    test("a seat that an admin released: the next API request of the browser gets 401", async () => {
        await seedBundle();
        let now = START;
        let licensed = true;
        const timer = manualTimer();
        const app = appWith({
            http: licensingNexus(() => json({ licensed })),
            signIn: fakeSignIn(() => ({ kind: "token", token: "at" })),
            now: () => now,
            every: timer.every,
        });
        const cookie = await signInBrowser(app, TOKEN);
        const browser = { Cookie: cookie, "Sec-Fetch-Site": "same-origin" };
        await stateOf(app, browser);
        await settleActivation();
        expect(await stateOf(app, browser)).toEqual({ state: "ready", version: "v1.2.3" });

        licensed = false;
        now += DAY;
        await timer.tick();
        expect(await stateOf(app)).toEqual({ state: "unlicensed" });
        const response = await app.request("/api/v1/license", { headers: browser });
        expect(response.status).toBe(401);
        expect((await errorBody(response)).error).toBe("unauthorized");
    });
});

describe("only the GUI calls Nexus", () => {
    test("a server that serves the TUI only sends no request to Nexus and starts no timer", async () => {
        const http = licensingNexus();
        const timer = manualTimer();
        const signIn = fakeSignIn(() => ({ kind: "token", token: "at" }));
        const app = appWith({ http, signIn, every: timer.every });
        for (let i = 0; i < 3; i++) {
            expect((await app.request("/api/v1/server", { headers: AUTH })).status).toBe(200);
        }
        await signInBrowser(app, TOKEN);
        await timer.tick();
        await settleActivation();
        expect(http.requests).toEqual([]);
        expect(timer.intervals()).toEqual([]);
        expect(signIn.tokenCalls()).toBe(0);
    });
});

describe("the sign-in of the production gate", () => {
    const { accessToken } = DEFAULT_LICENSE_GATE_OPTS.signIn;

    afterEach(() => rmSync(env.authPath, { force: true }));

    test("no stored sign-in is no credential, with no notice", async () => {
        expect(await accessToken()).toEqual({ kind: "none", notice: null });
    });

    test("a stored token that does not expire is the credential", async () => {
        writeAuthFile(
            env.authPath,
            JSON.stringify({ accessToken: "at-stored", refreshToken: "rt", idToken: "it", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
        );
        expect(await accessToken()).toEqual({ kind: "token", token: "at-stored" });
    });

    test("a stored sign-in that does not read is `failed`, not a missing sign-in", async () => {
        writeAuthFile(env.authPath, "{ not json");
        const outcome = await accessToken();
        expect(outcome.kind).toBe("failed");
    });

    // `getValidAccessToken` and the device flow read the Auth0 values from `bakedEnv`, which this test process cannot
    // set. A child process with the values in its environment makes these calls (license_sign_in_child.ts).
    describe("with the Auth0 values of a build", () => {
        const EXPIRED = { accessToken: "at-old", refreshToken: "rt-old", idToken: "it", expiresAt: new Date(Date.now() - 60_000).toISOString() };
        const DEVICE_CODE = {
            device_code: "dc",
            user_code: "WXYZ-1234",
            verification_uri_complete: "https://tenant.auth0.test/activate",
            expires_in: 900,
            interval: 5,
        };
        let home: string;

        beforeEach(() => {
            home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-license-sign-in-")));
        });

        afterEach(() => rmSync(home, { recursive: true, force: true }));

        test("a refresh that Auth0 refuses (400 invalid_grant) is no credential, with the notice to sign in again", async () => {
            writeAuthFile(childAuthPath(home), EXPIRED);
            const before = readFileSync(childAuthPath(home), "utf8");
            const outcome = await runChild("token", {
                "/oauth/token": { status: 400, body: { error: "invalid_grant", error_description: "Unknown or invalid refresh token." } },
            });
            expect(outcome).toEqual({ kind: "none", notice: "Your sign-in expired. Sign in again." });
            expect(readFileSync(childAuthPath(home), "utf8")).toBe(before);
        });

        test("a refresh that gets 503 is no answer, thus the offline limit applies", async () => {
            writeAuthFile(childAuthPath(home), EXPIRED);
            const outcome = await runChild("token", { "/oauth/token": { status: 503, body: { error: "temporarily_unavailable" } } });
            expect(outcome).toEqual({ kind: "no_answer", detail: "Could not renew the session (temporarily_unavailable) — run `inflexa auth login`." });
        });

        test("an expired device flow tells the person to select Sign in again, and names no command", async () => {
            const outcome = await runChild("flow", {
                "/oauth/device/code": { status: 200, body: DEVICE_CODE },
                "/oauth/token": { status: 403, body: { error: "expired_token" } },
            });
            expect(outcome).toEqual({ finish: "The sign-in code expired before it was confirmed. Select Sign in again." });
        });

        test("a denied device flow tells the person to select Sign in again, and names no command", async () => {
            const outcome = await runChild("flow", {
                "/oauth/device/code": { status: 200, body: DEVICE_CODE },
                "/oauth/token": { status: 403, body: { error: "access_denied" } },
            });
            expect(outcome).toEqual({ finish: "The sign-in was denied in the browser. Select Sign in again." });
        });

        test("a confirmed device flow stores the sign-in", async () => {
            const outcome = await runChild("flow", {
                "/oauth/device/code": { status: 200, body: DEVICE_CODE },
                "/oauth/token": { status: 200, body: { access_token: "at-new", refresh_token: "rt-new", id_token: "it-new", expires_in: 3600 } },
            });
            expect(outcome).toEqual({ finish: "ok" });
            expect(readFileSync(childAuthPath(home), "utf8")).toContain("rt-new");
        });

        async function runChild(mode: "token" | "flow", answers: Record<string, { status: number; body: Record<string, unknown> }>): Promise<unknown> {
            const stdout = await runAuth0Child(join(import.meta.dir, "license_sign_in_child.ts"), [mode, JSON.stringify(answers)], home);
            return JSON.parseResult(stdout, z.looseObject({}))._unsafeUnwrap();
        }
    });
});
