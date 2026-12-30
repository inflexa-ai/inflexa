import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { env } from "../../../lib/env.ts";
import { createLicenseGate, type LicenseGate, type LicenseGateOpts, type SignInOpts } from "../../../modules/license/gate.ts";
import { saveLicenseKey, writeLicenseRecord } from "../../../modules/license/store.ts";
import { AUTH0_CHILD_TEST_TIMEOUT_MS, childAuthPath, runAuth0Child, writeAuthFile } from "../../../test_support/auth0_child.ts";
import { signIn as signInBrowser } from "../../../test_support/browser_session.ts";
import {
    bundleNexus,
    fakeHttp,
    fakeSignIn,
    fixtureArchive,
    json,
    manualTimer,
    removeLicenseFiles,
    seedInstalledBundle,
    settleActivation,
    TEST_CLI_VERSION,
    testGateOpts,
    type FakeHttp,
    type FakeSignIn,
} from "../../../test_support/license.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { idleAppDeps } from "../../../test_support/server.ts";
import { createBrowserSessionStore, SIGN_IN_AGAIN_MESSAGE } from "../../browser_session.ts";
import { buildApp, DEFAULT_APP_OPTS } from "../../app.ts";
import { fakeFetch } from "../../../test_support/fake_fetch.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";
import { DEFAULT_LICENSE_GATE_OPTS, licenseRoutes } from "../license.ts";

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

function appWith(license: Partial<LicenseGateOpts> & { http: FakeHttp }): ReturnType<typeof buildApp> {
    return buildApp(idleAppDeps(TOKEN, { sessions: createBrowserSessionStore(() => START) }), {
        ...DEFAULT_APP_OPTS,
        license: { ...testGateOpts({ http: license.http, guiDir: join(base, "gui"), now: () => START }), ...license },
    });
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
        const http = bundleNexus(archive);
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
        const app = appWith({ http: bundleNexus(archive) });
        const cookie = await signInBrowser(app, TOKEN);
        expect(await stateOf(app, { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" })).toEqual({ state: "checking" });
    });
});

describe("GET /api/v1/license", () => {
    test("an idle gate shows `checking` and starts one activation", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: bundleNexus(archive), signIn });
        expect(await stateOf(app)).toEqual({ state: "checking" });
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "signed_out", notice: null });
        expect(signIn.tokenCalls()).toBe(1);
    });

    test("the poll starts no activation after the first: a signed_out gate stays as it is", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: bundleNexus(archive), signIn });
        await stateOf(app);
        await settleActivation();
        for (let i = 0; i < 3; i++) await stateOf(app);
        await settleActivation();
        expect(signIn.tokenCalls()).toBe(1);
    });

    test("a licensed sign-in reaches `ready` with the version", async () => {
        await seedBundle();
        const app = appWith({ http: bundleNexus(archive), signIn: fakeSignIn(() => ({ kind: "token", token: "at" })) });
        await stateOf(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
    });
});

describe("the source in GET /api/v1/license", () => {
    const ACME = { id: "0193b1c2-7c00-7000-8000-000000000001", name: "Acme" };

    test("ready with the source of a key: the body is the exact JSON of the spec", async () => {
        await seedBundle();
        const app = appWith({ http: bundleNexus(archive, () => json({ licensed: true, key: { nickname: "Lab PC 1" }, organization: ACME })) });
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
            http: bundleNexus(archive, () => json({ licensed: true, organizations: [ACME] })),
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
        const http = bundleNexus(archive, () => json({ code: 503, message: "down" }, 503));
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
        const app = appWith({ http: bundleNexus(archive), signIn });
        const response = await postCheck(app, {});
        expect(response.status).toBe(401);
        expect((await errorBody(response)).error).toBe("unauthorized");
        await settleActivation();
        expect(signIn.tokenCalls()).toBe(0);
    });

    test("an idle gate answers 202 `checking` and starts the activation", async () => {
        const signIn = fakeSignIn();
        const app = appWith({ http: bundleNexus(archive), signIn });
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
        const app = appWith({ http: bundleNexus(archive), signIn });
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
        const app = appWith({ http: bundleNexus(archive, () => json({ licensed })), signIn: fakeSignIn(() => ({ kind: "token", token: "at" })) });
        await postCheck(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "unlicensed" });
        licensed = true;
        await postCheck(app);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
    });

    test("failed: the next check asks again", async () => {
        const http = bundleNexus(archive, () => json({ code: 503 }, 503));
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
        const app = appWith({ http: bundleNexus(archive), signIn });
        const cookie = await signInBrowser(app, TOKEN);
        expect((await postCheck(app, { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" })).status).toBe(202);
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
        const app = appWith({ http: bundleNexus(archive), signIn });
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

    // The start of the device flow asks Auth0, which can take 15 s, and a sign-in waits for a sign-out that runs, which
    // can take 15 s more. The request has no body: Bun.serve closes such a request after 10 s with no byte.
    test("a sign-in lifts the idle timeout of its request before the device flow starts", async () => {
        const events: string[] = [];
        const { signIn } = heldFlow();
        const app = appWith({
            http: bundleNexus(archive),
            signIn: {
                ...signIn,
                startDeviceFlow: () => {
                    events.push("start");
                    return signIn.startDeviceFlow();
                },
            },
        });

        const response = await app.request("/api/v1/license/sign-in", { method: "POST", headers: AUTH }, listenerRecording(events));

        expect(response.status).toBe(202);
        expect(events).toEqual(["timeout POST /api/v1/license/sign-in 0", "start"]);
    });

    test("a device flow that expires: the state is `signed_out` with a notice that names the expired code", async () => {
        const held = heldFlow();
        const app = appWith({ http: bundleNexus(archive), signIn: held.signIn });
        expect((await app.request("/api/v1/license/sign-in", { method: "POST", headers: AUTH })).status).toBe(202);
        await held.end("The sign-in code expired before it was confirmed. Select Sign in again.");
        expect(await stateOf(app)).toEqual({ state: "signed_out", notice: "The sign-in code expired before it was confirmed. Select Sign in again." });
    });
});

describe("POST /api/v1/license/key", () => {
    test("a key answers 202, is kept trimmed with mode 0600, and the activation sends it to Nexus", async () => {
        await seedBundle();
        const http = bundleNexus(archive);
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
        const http = bundleNexus(archive);
        const app = appWith({ http });
        expect((await postKey(app, { key: "k".repeat(256) })).status).toBe(202);
        await settleActivation();
        expect(http.requests[0]?.headers.get("X-Inflexa-License-Key")).toBe("k".repeat(256));
    });

    test("an empty key, a key with a control character, and each other bad key answer 400 `validation_error` and write no key file", async () => {
        const http = bundleNexus(archive);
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
        const app = appWith({ http: bundleNexus(archive) });
        const response = await app.request("/api/v1/license/key", { method: "POST", headers: AUTH, body: "lk_live" });
        expect(response.status).toBe(400);
        expect((await errorBody(response)).error).toBe("invalid_json");
        expect(existsSync(env.licenseKeyPath)).toBe(false);
    });
});

/**
 * A stored sign-in has a refresh token to revoke. The revocation reaches Auth0 only when the build has its values, and it
 * must never reach the network. Each test also deletes the sign-in file that it wrote.
 */
function withFakeRevocation(): void {
    beforeEach(() => {
        replaceProperty(
            globalThis,
            "fetch",
            fakeFetch(() => Promise.resolve(new Response(null, { status: 200 }))),
        );
    });

    afterEach(() => {
        rmSync(env.authPath, { force: true });
    });
}

describe("POST /api/v1/license/sign-out", () => {
    withFakeRevocation();

    function postSignOut(app: ReturnType<typeof buildApp>, headers: Record<string, string> = AUTH): Promise<Response> {
        return Promise.resolve(app.request("/api/v1/license/sign-out", { method: "POST", headers }));
    }

    /** The fake sign-in of a test, with the production delete of the sign-in file and the key file. */
    const productionDelete = (): FakeSignIn => ({ ...fakeSignIn(), deleteSignIn: DEFAULT_LICENSE_GATE_OPTS.signIn.deleteSignIn });

    test("a sign-out: 200 `signed_out` with no notice, the key file and the sign-in file are gone, and the browser session gets 401", async () => {
        await seedBundle();
        const app = appWith({ http: bundleNexus(archive), signIn: productionDelete() });
        expect((await postKey(app, { key: "lk_live_abc" })).status).toBe(202);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "ready", version: "v1.2.3" });
        writeAuthFile(env.authPath, { accessToken: "at", refreshToken: "rt", idToken: "it", expiresAt: new Date(START + DAY).toISOString() });
        const cookie = await signInBrowser(app, TOKEN);
        const browser = { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" };
        expect(await stateOf(app, browser)).toEqual({ state: "ready", version: "v1.2.3" });

        const response = await postSignOut(app);

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ state: "signed_out", notice: null });
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(existsSync(env.authPath)).toBe(false);
        const after = await app.request("/api/v1/license", { headers: browser });
        expect(after.status).toBe(401);
        expect((await errorBody(after)).error).toBe("unauthorized");
        expect(await stateOf(app)).toEqual({ state: "signed_out", notice: null });
    });

    test("a sign-in link of before a sign-out opens no session after it: 401 with the sign-in message, and a new link works", async () => {
        const app = appWith({ http: bundleNexus(archive), signIn: productionDelete() });
        const issued = await app.request("/api/v1/session/nonce", { method: "POST", headers: AUTH });
        expect(issued.status).toBe(201);
        const { nonce } = z.object({ nonce: z.string() }).parse(await jsonBody(issued));

        expect((await postSignOut(app)).status).toBe(200);

        const stale = await app.request(`/api/v1/session?nonce=${nonce}&next=/gui/`);
        expect(stale.status).toBe(401);
        expect(await errorBody(stale)).toMatchObject({ error: "unauthorized", message: SIGN_IN_AGAIN_MESSAGE });
        expect(stale.headers.get("Set-Cookie")).toBeNull();
        const cookie = await signInBrowser(app, TOKEN);
        expect(await stateOf(app, { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" })).toMatchObject({ state: "signed_out" });
    });

    test("a sign-out with no sign-in and no license key answers 200 `signed_out`", async () => {
        const app = appWith({ http: bundleNexus(archive), signIn: productionDelete() });
        const response = await postSignOut(app);
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ state: "signed_out", notice: null });
    });

    test("no credential answers 401 `unauthorized`, and the key file stays", async () => {
        await awaitOk(saveLicenseKey("lk_live_abc"));
        const app = appWith({ http: bundleNexus(archive), signIn: productionDelete() });
        const response = await postSignOut(app, {});
        expect(response.status).toBe(401);
        expect((await errorBody(response)).error).toBe("unauthorized");
        expect(existsSync(env.licenseKeyPath)).toBe(true);
    });

    /** A ready gate over `signIn`, with the count of the ends of the browser sessions. */
    async function readyGate(signIn: SignInOpts): Promise<{ gate: LicenseGate; ended: () => number }> {
        await seedBundle();
        let ended = 0;
        const gate = createLicenseGate(
            { hasSessions: () => true, endSessions: () => void (ended += 1) },
            testGateOpts({ http: bundleNexus(archive), guiDir: join(base, "gui"), now: () => START, signIn }),
        );
        await gate.activate();
        expect(gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        return { gate, ended: () => ended };
    }

    test("a failed delete answers 500 `internal_error`, and changes no state and no session", async () => {
        const { gate, ended } = await readyGate(
            fakeSignIn(
                () => ({ kind: "token", token: "at" }),
                undefined,
                () => err({ message: "Could not delete the license key: EACCES", signInGone: false }),
            ),
        );
        const before = gate.state();

        const response = await licenseRoutes(gate).request("/sign-out", { method: "POST" });

        expect(response.status).toBe(500);
        expect(await errorBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
        expect(gate.state()).toBe(before);
        expect(ended()).toBe(0);
    });

    test.skipIf(process.getuid?.() === 0)(
        "a sign-in file that the production delete cannot remove answers 500, and changes no state and no session",
        async () => {
            writeAuthFile(env.authPath, { accessToken: "at", refreshToken: "rt", idToken: "it", expiresAt: new Date(START + DAY).toISOString() });
            const { gate, ended } = await readyGate({
                ...fakeSignIn(() => ({ kind: "token", token: "at" })),
                deleteSignIn: DEFAULT_LICENSE_GATE_OPTS.signIn.deleteSignIn,
            });
            const before = gate.state();
            const folder = dirname(env.authPath);
            const mode = statSync(folder).mode & 0o777;
            chmodSync(folder, 0o500);
            try {
                const response = await licenseRoutes(gate).request("/sign-out", { method: "POST" });

                expect(response.status).toBe(500);
                expect(await errorBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
            } finally {
                chmodSync(folder, mode);
            }
            expect(existsSync(env.authPath)).toBe(true);
            expect(gate.state()).toBe(before);
            expect(ended()).toBe(0);
        },
    );

    test("a failed temp sweep after auth.json is deleted still answers 500, moves the gate to signed_out, and ends each session", async () => {
        const { spyOn } = await import("bun:test");
        const authMod = await import("../../../modules/auth/auth.ts");
        writeAuthFile(env.authPath, { accessToken: "at", refreshToken: "rt", idToken: "it", expiresAt: new Date(START + DAY).toISOString() });
        const { gate, ended } = await readyGate({
            ...fakeSignIn(() => ({ kind: "token", token: "at" })),
            deleteSignIn: DEFAULT_LICENSE_GATE_OPTS.signIn.deleteSignIn,
        });
        const spy = spyOn(authMod, "sweepAuthTempFiles").mockImplementationOnce(() => err({ type: "token_write_failed", cause: new Error("EACCES") }));
        try {
            const response = await licenseRoutes(gate).request("/sign-out", { method: "POST" });
            expect(response.status).toBe(500);
        } finally {
            spy.mockRestore();
        }
        expect(existsSync(env.authPath)).toBe(false);
        expect(gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(ended()).toBe(1);
    });

    test("a sign-out that succeeds answers 200 with the state `signed_out`, and ends each session", async () => {
        const signIn = fakeSignIn(() => ({ kind: "token", token: "at" }));
        const { gate, ended } = await readyGate(signIn);

        const response = await licenseRoutes(gate).request("/sign-out", { method: "POST" });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ state: "signed_out", notice: null });
        expect(signIn.deleteCalls()).toBe(1);
        expect(ended()).toBe(1);
    });

    // The delete revokes the refresh token at Auth0, which can take 15 s, and the request has no body: Bun.serve closes
    // such a request after 10 s with no byte. The route lifts the idle timeout before the delete starts.
    test("a sign-out lifts the idle timeout of its request before the delete starts", async () => {
        const events: string[] = [];
        const { gate } = await readyGate(
            fakeSignIn(
                () => ({ kind: "token", token: "at" }),
                undefined,
                () => {
                    events.push("delete");
                    return ok(undefined);
                },
            ),
        );

        const response = await licenseRoutes(gate).request("/sign-out", { method: "POST" }, listenerRecording(events));

        expect(response.status).toBe(200);
        expect(events).toEqual(["timeout POST /sign-out 0", "delete"]);
    });
});

/**
 * The server bindings that `Bun.serve` gives a route as `c.env`, with a `timeout` that records each call in `events`. An
 * `app.request()` passes its third argument as `c.env`, thus a route test sees the idle timeout of its request with no
 * socket and no wait of 10 s. `machine.test.ts` pins over a real listener what a timeout of 0 does.
 */
function listenerRecording(events: string[]): { timeout: (request: Request, seconds: number) => void } {
    return {
        timeout: (request, seconds) => void events.push(`timeout ${request.method} ${new URL(request.url).pathname} ${seconds}`),
    };
}

describe("POST /api/v1/license/switch-account", () => {
    withFakeRevocation();

    /** A signed-in user with a device flow that waits, and the production delete of the sign-in file and the key file. */
    function signedInWithFlow(): FakeSignIn {
        return {
            ...fakeSignIn(
                () => ({ kind: "token", token: "at" }),
                () =>
                    ok({
                        userCode: "WXYZ-1234",
                        verificationUri: "https://auth.test/activate?user_code=WXYZ-1234",
                        expiresInSeconds: 600,
                        finish: () => new Promise<Result<void, string>>(() => undefined),
                    }),
            ),
            deleteSignIn: DEFAULT_LICENSE_GATE_OPTS.signIn.deleteSignIn,
        };
    }

    function postSwitch(app: ReturnType<typeof buildApp>, headers: Record<string, string>): Promise<Response> {
        return Promise.resolve(app.request("/api/v1/license/switch-account", { method: "POST", headers }));
    }

    async function browserOf(app: ReturnType<typeof buildApp>): Promise<Record<string, string>> {
        writeAuthFile(env.authPath, { accessToken: "at", refreshToken: "rt", idToken: "it", expiresAt: new Date(START + DAY).toISOString() });
        return { Cookie: await signInBrowser(app, TOKEN), "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" };
    }

    test("scenario: another account: 202 signing_in, the sign-in file is gone, the browser session stays, and /gui/ serves no GUI", async () => {
        const signIn = signedInWithFlow();
        const app = appWith({ http: bundleNexus(archive, () => json({ licensed: false })), signIn });
        const browser = await browserOf(app);
        expect((await postCheck(app, browser)).status).toBe(202);
        await settleActivation();
        expect(await stateOf(app, browser)).toEqual({ state: "unlicensed" });

        const response = await postSwitch(app, browser);

        expect(response.status).toBe(202);
        expect(await jsonBody(response)).toMatchObject({ state: "signing_in", userCode: "WXYZ-1234" });
        expect(existsSync(env.authPath)).toBe(false);
        expect(signIn.flowCalls()).toBe(1);
        expect(await stateOf(app, browser)).toMatchObject({ state: "signing_in" });
        const gui = await app.request("/gui/", { headers: browser });
        expect(gui.status).toBe(200);
        expect(await gui.text()).toContain("<title>Inflexa Pro</title><link");
    });

    test("scenario: another account while the GUI is served: 409 conflict, no file is deleted, and the browser session stays", async () => {
        await seedBundle();
        const signIn = signedInWithFlow();
        const app = appWith({ http: bundleNexus(archive), signIn });
        const browser = await browserOf(app);
        expect((await postCheck(app, browser)).status).toBe(202);
        await settleActivation();
        expect(await stateOf(app, browser)).toMatchObject({ state: "ready" });

        const response = await postSwitch(app, browser);

        expect(response.status).toBe(409);
        expect((await errorBody(response)).error).toBe("conflict");
        expect(existsSync(env.authPath)).toBe(true);
        expect(signIn.flowCalls()).toBe(0);
        expect(await stateOf(app, browser)).toMatchObject({ state: "ready" });
    });

    test("a license key with no seat: the switch deletes the key file", async () => {
        const app = appWith({ http: bundleNexus(archive, () => json({ licensed: false })), signIn: signedInWithFlow() });
        const browser = await browserOf(app);
        expect((await postKey(app, { key: "lk_live_abc" })).status).toBe(202);
        await settleActivation();
        expect(await stateOf(app, browser)).toEqual({ state: "unlicensed", byKey: true });

        const response = await postSwitch(app, browser);

        expect(response.status).toBe(202);
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(existsSync(env.authPath)).toBe(false);
    });

    test("a failed delete: 500 internal_error, the state stays unlicensed, and the browser session stays", async () => {
        const signIn = { ...signedInWithFlow(), deleteSignIn: () => Promise.resolve(err({ message: "Cannot delete the sign-in file.", signInGone: false })) };
        const app = appWith({ http: bundleNexus(archive, () => json({ licensed: false })), signIn });
        const browser = await browserOf(app);
        expect((await postCheck(app, browser)).status).toBe(202);
        await settleActivation();

        const response = await postSwitch(app, browser);

        expect(response.status).toBe(500);
        expect((await errorBody(response)).error).toBe("internal_error");
        expect(await stateOf(app, browser)).toEqual({ state: "unlicensed" });
        expect(signIn.flowCalls()).toBe(0);
    });

    test("each state that is not unlicensed refuses the switch", async () => {
        const signIn = signedInWithFlow();
        const app = appWith({ http: bundleNexus(archive), signIn: { ...signIn, accessToken: () => Promise.resolve({ kind: "none", notice: null }) } });
        expect((await postCheck(app)).status).toBe(202);
        await settleActivation();
        expect(await stateOf(app)).toEqual({ state: "signed_out", notice: null });
        expect((await postSwitch(app, AUTH)).status).toBe(409);
        expect(signIn.flowCalls()).toBe(0);
    });

    test("a request with no credential gets 401, and deletes nothing", async () => {
        const app = appWith({ http: bundleNexus(archive, () => json({ licensed: false })), signIn: signedInWithFlow() });
        writeAuthFile(env.authPath, { accessToken: "at", refreshToken: "rt", idToken: "it", expiresAt: new Date(START + DAY).toISOString() });
        const response = await postSwitch(app, {});
        expect(response.status).toBe(401);
        expect(existsSync(env.authPath)).toBe(true);
    });
});

describe("the daily question ends the browser sessions", () => {
    test("a seat that an admin released: the next API request of the browser gets 401", async () => {
        await seedBundle();
        let now = START;
        let licensed = true;
        const timer = manualTimer();
        const app = appWith({
            http: bundleNexus(archive, () => json({ licensed })),
            signIn: fakeSignIn(() => ({ kind: "token", token: "at" })),
            now: () => now,
            every: timer.every,
        });
        const cookie = await signInBrowser(app, TOKEN);
        const browser = { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" };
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
        const http = bundleNexus(archive);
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

        test(
            "a refresh that Auth0 refuses (400 invalid_grant) is no credential, with the notice to sign in again",
            async () => {
                writeAuthFile(childAuthPath(home), EXPIRED);
                const before = readFileSync(childAuthPath(home), "utf8");
                const outcome = await runChild("token", {
                    "/oauth/token": { status: 400, body: { error: "invalid_grant", error_description: "Unknown or invalid refresh token." } },
                });
                expect(outcome).toEqual({ kind: "none", notice: "Your sign-in expired. Sign in again." });
                expect(readFileSync(childAuthPath(home), "utf8")).toBe(before);
            },
            AUTH0_CHILD_TEST_TIMEOUT_MS,
        );

        test(
            "a refresh that gets 503 is no answer, thus the offline limit applies",
            async () => {
                writeAuthFile(childAuthPath(home), EXPIRED);
                const outcome = await runChild("token", { "/oauth/token": { status: 503, body: { error: "temporarily_unavailable" } } });
                expect(outcome).toEqual({ kind: "no_answer", detail: "the renewal of the sign-in failed: temporarily_unavailable" });
            },
            AUTH0_CHILD_TEST_TIMEOUT_MS,
        );

        test(
            "an expired device flow tells the person to select Sign in again, and names no command",
            async () => {
                const outcome = await runChild("flow", {
                    "/oauth/device/code": { status: 200, body: DEVICE_CODE },
                    "/oauth/token": { status: 403, body: { error: "expired_token" } },
                });
                expect(outcome).toEqual({ finish: "The sign-in code expired before it was confirmed. Select Sign in again." });
            },
            AUTH0_CHILD_TEST_TIMEOUT_MS,
        );

        test(
            "a denied device flow tells the person to select Sign in again, and names no command",
            async () => {
                const outcome = await runChild("flow", {
                    "/oauth/device/code": { status: 200, body: DEVICE_CODE },
                    "/oauth/token": { status: 403, body: { error: "access_denied" } },
                });
                expect(outcome).toEqual({ finish: "The sign-in was denied in the browser. Select Sign in again." });
            },
            AUTH0_CHILD_TEST_TIMEOUT_MS,
        );

        test(
            "a device flow that the person confirms after a sign-out of the gate stores no sign-in",
            async () => {
                writeAuthFile(childAuthPath(home), {
                    accessToken: "at-old",
                    refreshToken: "rt-old",
                    idToken: "it",
                    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                });
                const outcome = await runChild("sign-out-during-flow", {
                    "/oauth/device/code": { status: 200, body: DEVICE_CODE },
                    "/oauth/revoke": { status: 200, body: {} },
                    "/oauth/token": { status: 200, body: { access_token: "at-new", refresh_token: "rt-new", id_token: "it-new", expires_in: 3600 } },
                });
                expect(outcome).toEqual({ shown: "signing_in", signedOut: "ok", finish: ["ok"], state: { state: "signed_out", notice: null } });
                expect(existsSync(childAuthPath(home))).toBe(false);
            },
            AUTH0_CHILD_TEST_TIMEOUT_MS,
        );

        test(
            "a confirmed device flow stores the sign-in",
            async () => {
                const outcome = await runChild("flow", {
                    "/oauth/device/code": { status: 200, body: DEVICE_CODE },
                    "/oauth/token": { status: 200, body: { access_token: "at-new", refresh_token: "rt-new", id_token: "it-new", expires_in: 3600 } },
                });
                expect(outcome).toEqual({ finish: "ok" });
                expect(readFileSync(childAuthPath(home), "utf8")).toContain("rt-new");
            },
            AUTH0_CHILD_TEST_TIMEOUT_MS,
        );

        async function runChild(
            mode: "token" | "flow" | "sign-out-during-flow",
            answers: Record<string, { status: number; body: Record<string, unknown> }>,
        ): Promise<unknown> {
            const stdout = await runAuth0Child(join(import.meta.dir, "license_sign_in_child.ts"), [mode, JSON.stringify(answers)], home);
            return JSON.parseResult(stdout, z.looseObject({}))._unsafeUnwrap();
        }
    });
});
