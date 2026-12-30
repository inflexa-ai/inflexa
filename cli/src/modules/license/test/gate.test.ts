import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { err, ok, type Result } from "neverthrow";

import type { LicenseOrganization, LicenseSource } from "../../../api/license.ts";
import { env } from "../../../lib/env.ts";
import { present } from "../../../lib/present.ts";
import { saveAuth, type StoredAuth } from "../../auth/auth.ts";
import {
    fakeHttp,
    fakeSignIn,
    fixtureArchive,
    json,
    manualTimer,
    removeLicenseFiles,
    settleActivation,
    TEST_BUCKET_URL,
    testGateOpts,
    type FakeHttp,
    type FakeSignIn,
    type ManualTimer,
} from "../../../test_support/license.ts";
import { awaitOk } from "../../../test_support/result.ts";
import {
    createLicenseGate,
    OFFLINE_LIMIT_MS,
    type DeleteSignInError,
    type GateState,
    type LicenseGate,
    type StartedDeviceFlow,
    type TokenOutcome,
} from "../gate.ts";
import { readLicenseRecord, saveLicenseKey, writeLicenseRecord } from "../store.ts";

const START = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const LICENSE_TOKEN = "/api/v1/me/license";
const LICENSE_KEY = "/api/v1/license-key";
const BUNDLE_TOKEN = "/api/v1/me/license/bundle";
const BUNDLE_KEY = "/api/v1/license-key/bundle";

let archive: Awaited<ReturnType<typeof fixtureArchive>>;
let base: string;
let guiDir: string;

beforeAll(async () => {
    archive = await fixtureArchive({ "index.html": "<!doctype html><title>Inflexa Pro</title>", "assets/index-a1b2.js": "console.log(1);" });
});

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-gate-")));
    guiDir = join(base, "gui");
});

afterEach(() => {
    removeLicenseFiles();
    rmSync(base, { recursive: true, force: true });
});

/** What the fake Nexus answers. A test changes an answer between two questions. */
type Script = {
    license: () => Response | Promise<Response>;
    bundle: () => Response | Promise<Response>;
    /** The answer of the bucket to the download of the archive. */
    archive: () => Response | Promise<Response>;
};

function offer(version = "v1.2.3"): Response {
    return json({ version, sha256: archive.sha256, url: `${TEST_BUCKET_URL}/${version}.tar.gz?sig=s` });
}

const NO_ANSWER = (): Response => json({ code: 503, message: "down" }, 503);

type World = {
    readonly gate: LicenseGate;
    readonly http: FakeHttp;
    readonly timer: ManualTimer;
    readonly signIn: FakeSignIn;
    readonly script: Script;
    advance(ms: number): void;
    /** The count of the calls of `endSessions`. */
    ended(): number;
    sessions: boolean;
};

function makeWorld(o: { signIn?: FakeSignIn; noBaseUrl?: boolean; script?: Partial<Script> } = {}): World {
    let now = START;
    let ended = 0;
    const script: Script = { license: () => json({ licensed: true }), bundle: () => offer(), archive: () => new Response(archive.bytes), ...o.script };
    const http = fakeHttp((url) => {
        if (url.origin === TEST_BUCKET_URL) return script.archive();
        return url.pathname.endsWith("/bundle") ? script.bundle() : script.license();
    });
    const timer = manualTimer();
    const signIn = o.signIn ?? fakeSignIn();
    const world: World = {
        http,
        timer,
        signIn,
        script,
        sessions: false,
        advance: (ms) => void (now += ms),
        ended: () => ended,
        gate: createLicenseGate(
            {
                hasSessions: () => world.sessions,
                endSessions: () => void (ended += 1),
            },
            testGateOpts({
                http,
                guiDir,
                now: () => now,
                signIn,
                every: timer.every,
                baseUrl: o.noBaseUrl === true ? null : undefined,
            }),
        ),
    };
    return world;
}

/** A bundle folder of `version` with `index.html`, and its record. */
async function seedBundle(version: string, cliVersion: string, confirmedAt: string | null): Promise<void> {
    mkdirSync(join(guiDir, version), { recursive: true });
    writeFileSync(join(guiDir, version, "index.html"), "<html></html>");
    await awaitOk(writeLicenseRecord({ confirmedAt, bundle: { version, cliVersion } }));
}

function iso(ms: number): string {
    return new Date(ms).toISOString();
}

const signedInAs = (token: string): FakeSignIn => fakeSignIn(() => ({ kind: "token", token }));

describe("the states of the design table", () => {
    test("idle: a gate that no route activated has state idle, sends no request, and starts no timer", () => {
        const world = makeWorld();
        expect(world.gate.state()).toEqual({ state: "idle" });
        expect(world.http.requests).toEqual([]);
        expect(world.timer.intervals()).toEqual([]);
    });

    test("signed_out: a key file that holds no valid key (a line break in its middle) is no key, with no request", async () => {
        mkdirSync(dirname(env.licenseKeyPath), { recursive: true });
        writeFileSync(env.licenseKeyPath, "lk_live\r\nX-Injected: 1\n");
        const world = makeWorld();
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.http.requests).toEqual([]);
    });

    test("signed_out: no key and no stored sign-in sends no request to Nexus", async () => {
        const world = makeWorld();
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.http.requests).toEqual([]);
    });

    test("signed_out: a revoked key gets 401, and the server deletes the key file", async () => {
        await awaitOk(saveLicenseKey("lk_revoked"));
        const world = makeWorld({ script: { license: () => json({ code: 401, message: "unknown key" }, 401) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "This key is not valid. Check it, then try again.", keyRefused: true });
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(world.http.nexusPaths()).toEqual([LICENSE_KEY]);
    });

    test("signed_out: a token that Nexus refuses", async () => {
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: () => new Response("", { status: 401 }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "Nexus refused the sign-in. Sign in again." });
    });

    test("signed_out: a stored token that gets 403 (a sign-in with no read:license) asks for a new sign-in", async () => {
        const world = makeWorld({
            signIn: signedInAs("at"),
            script: { license: () => json({ code: 403, error: "insufficient_scope", message: "No read:license." }, 403) },
        });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "Nexus refused the sign-in. Sign in again." });
        expect(world.http.nexusPaths()).toEqual([LICENSE_TOKEN]);
    });

    test("a key that gets 403 is no answer, and the key stays", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        const world = makeWorld({ script: { license: () => json({ code: 403, error: "forbidden", message: "No." }, 403) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({
            state: "failed",
            message:
                "Inflexa got no license answer (Nexus answered HTTP 403 forbidden: No). Inflexa Pro works offline for 10 days after the last license answer. Connect to the internet, then load this page again.",
        });
        expect(existsSync(env.licenseKeyPath)).toBe(true);
    });

    test("signed_out: a stored sign-in that Auth0 refused gives its notice, with no request", async () => {
        const world = makeWorld({ signIn: fakeSignIn(() => ({ kind: "none", notice: "Your sign-in expired. Sign in again." })) });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "Your sign-in expired. Sign in again." });
        expect(world.http.requests).toEqual([]);
    });

    test("checking: the state while the license question runs", async () => {
        const answer = Promise.withResolvers<Response>();
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: () => answer.promise } });
        const run = world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "checking" });
        answer.resolve(json({ licensed: true }));
        await run;
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("unlicensed: licensed false removes the time of the last licensed answer and keeps the bundle record", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: () => json({ licensed: false }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "unlicensed" });
        expect(await awaitOk(readLicenseRecord())).toEqual({ confirmedAt: null, bundle: { version: "v1.2.3", cliVersion: "1.4.0" } });
        expect(world.http.count(BUNDLE_TOKEN)).toBe(0);
    });

    test("unlicensed: 403 license_required from the bundle route", async () => {
        const world = makeWorld({
            signIn: signedInAs("at"),
            script: { bundle: () => json({ code: 403, error: "license_required", message: "No seat." }, 403) },
        });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "unlicensed" });
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBeNull();
        expect(existsSync(guiDir)).toBe(false);
    });

    test("ready: the first activation records the answer time and the version that Nexus gave", async () => {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3") });
        expect(await awaitOk(readLicenseRecord())).toEqual({ confirmedAt: iso(START), bundle: { version: "v1.2.3", cliVersion: "1.4.0" } });
        expect(world.http.nexusPaths()).toEqual([LICENSE_TOKEN, BUNDLE_TOKEN]);
        expect(readdirSync(guiDir)).toEqual(["v1.2.3"]);
    });

    test("ready: the download of the bundle sends no credential and no install ID", async () => {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        const download = world.http.requests.find((r) => r.url.origin === TEST_BUCKET_URL);
        expect(download?.url.search).toBe("?sig=s");
        for (const name of ["Authorization", "X-Inflexa-License-Key", "X-Inflexa-Install-ID", "X-Inflexa-CLI-Version"]) {
            expect(download?.headers.has(name)).toBe(false);
        }
    });

    test("failed: no answer and no recorded bundle", async () => {
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: NO_ANSWER } });
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state.state === "failed" ? state.message : "").toContain("works offline for 10 days");
        expect(state.state === "failed" ? state.message : "").toContain("HTTP 503");
    });

    test("failed: a bundle that fails the integrity check, with no recorded bundle", async () => {
        const world = makeWorld({
            signIn: signedInAs("at"),
            script: { bundle: () => json({ version: "v1.2.3", sha256: "0".repeat(64), url: `${TEST_BUCKET_URL}/x` }) },
        });
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state.state === "failed" ? state.message : "").toContain("integrity check");
        expect(readdirSync(guiDir)).toEqual([]);
        expect((await awaitOk(readLicenseRecord())).bundle).toBeNull();
    });

    test("failed: a build with no Nexus URL names INFLEXA_API_ORIGIN and sends no request", async () => {
        const world = makeWorld({ signIn: signedInAs("at"), noBaseUrl: true });
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state.state === "failed" ? state.message : "").toContain("INFLEXA_API_ORIGIN");
        expect(world.http.requests).toEqual([]);
    });

    test("failed: a sign-in that cannot be read gives its message", async () => {
        const world = makeWorld({ signIn: fakeSignIn(() => ({ kind: "failed", message: "auth.json is malformed" })) });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "failed", message: "auth.json is malformed" });
    });

    test("failed: a key file that the server cannot read", async () => {
        mkdirSync(env.licenseKeyPath, { recursive: true });
        try {
            const world = makeWorld({ signIn: signedInAs("at") });
            await world.gate.activate();
            const state = world.gate.state();
            expect(state.state).toBe("failed");
            expect(state.state === "failed" ? state.message : "").toStartWith("The server cannot read the license key:");
            expect(world.http.requests).toEqual([]);
        } finally {
            rmSync(env.licenseKeyPath, { recursive: true, force: true });
        }
    });

    test("failed: a license record that the server cannot read, after a licensed answer and after no answer", async () => {
        mkdirSync(env.licenseRecordPath, { recursive: true });
        try {
            for (const license of [() => json({ licensed: true }), NO_ANSWER]) {
                const world = makeWorld({ signIn: signedInAs("at"), script: { license } });
                await world.gate.activate();
                const state = world.gate.state();
                expect(state.state).toBe("failed");
                expect(state.state === "failed" ? state.message : "").toStartWith("The server cannot read the license record:");
                expect(world.http.count(BUNDLE_TOKEN)).toBe(0);
            }
        } finally {
            rmSync(env.licenseRecordPath, { recursive: true, force: true });
        }
    });

    test("a refresh that did not reach Auth0 counts as no answer, thus the recorded bundle serves within the limit", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const world = makeWorld({ signIn: fakeSignIn(() => ({ kind: "no_answer", detail: "Auth0 did not answer." })) });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(world.http.requests).toEqual([]);
    });

    test("a revoked key whose 401 has a body larger than 64 KiB is deleted", async () => {
        await awaitOk(saveLicenseKey("lk_revoked"));
        const world = makeWorld({ script: { license: () => new Response("x".repeat(70 * 1024), { status: 401 }) } });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "signed_out" });
        expect(existsSync(env.licenseKeyPath)).toBe(false);
    });

    test("a refused key on the bundle route deletes the key file", async () => {
        await awaitOk(saveLicenseKey("lk"));
        const world = makeWorld({ script: { bundle: () => new Response("", { status: 401 }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "This key is not valid. Check it, then try again.", keyRefused: true });
        expect(existsSync(env.licenseKeyPath)).toBe(false);
        expect(world.http.nexusPaths()).toEqual([LICENSE_KEY, BUNDLE_KEY]);
    });
});

describe("the bundle route falls back to the recorded bundle", () => {
    test("no answer from the bundle route serves the bundle of an older CLI", async () => {
        await seedBundle("v1.2.3", "1.3.0", iso(START - DAY));
        const world = makeWorld({ signIn: signedInAs("at"), script: { bundle: NO_ANSWER } });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect((await awaitOk(readLicenseRecord())).bundle).toEqual({ version: "v1.2.3", cliVersion: "1.3.0" });
    });

    test("no answer from the bundle route with no recorded bundle fails", async () => {
        const world = makeWorld({ signIn: signedInAs("at"), script: { bundle: NO_ANSWER } });
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state.state === "failed" ? state.message : "").toContain("Inflexa cannot get Inflexa Pro");
    });

    test("a new bundle that fails the integrity check keeps the recorded bundle", async () => {
        await seedBundle("v1.2.3", "1.3.0", iso(START - DAY));
        const world = makeWorld({
            signIn: signedInAs("at"),
            script: { bundle: () => json({ version: "v1.3.0", sha256: "0".repeat(64), url: `${TEST_BUCKET_URL}/x` }) },
        });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(readdirSync(guiDir)).toEqual(["v1.2.3"]);
    });
});

describe("the license key wins over the signed-in user", () => {
    test("a key and a sign-in: the call goes to /api/v1/license-key with the key, and no Authorization header", async () => {
        await awaitOk(saveLicenseKey("lk_live_abc"));
        const signIn = signedInAs("at");
        const world = makeWorld({ signIn });
        await world.gate.activate();
        expect(world.http.nexusPaths()).toEqual([LICENSE_KEY, BUNDLE_KEY]);
        for (const request of world.http.requests.filter((r) => r.url.origin !== TEST_BUCKET_URL)) {
            expect(request.headers.get("X-Inflexa-License-Key")).toBe("lk_live_abc");
            expect(request.headers.has("Authorization")).toBe(false);
        }
        expect(signIn.tokenCalls()).toBe(0);
    });

    test("a key entry writes the key with mode 0600 and starts an activation", async () => {
        const world = makeWorld();
        await awaitOk(world.gate.enterKey("lk_new"));
        expect(statSync(env.licenseKeyPath).mode & 0o777).toBe(0o600);
        expect(world.gate.state()).toEqual({ state: "checking" });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready" });
        expect(world.http.requests[0]?.headers.get("X-Inflexa-License-Key")).toBe("lk_new");
    });
});

describe("the bundle route is called one time for each CLI version", () => {
    test("a server restart: a bundle that this CLI version selected asks for the license only", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(world.http.nexusPaths()).toEqual([LICENSE_TOKEN]);
        expect(world.http.requests.some((r) => r.url.origin === TEST_BUCKET_URL)).toBe(false);
    });

    test("a recorded bundle that is gone: the record names v1.2.3 and no folder exists", async () => {
        await awaitOk(writeLicenseRecord({ confirmedAt: iso(START - DAY), bundle: { version: "v1.2.3", cliVersion: "1.4.0" } }));
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.http.count(BUNDLE_TOKEN)).toBe(1);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("a recorded folder with no index.html counts as gone", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        rmSync(join(guiDir, "v1.2.3", "index.html"));
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.http.count(BUNDLE_TOKEN)).toBe(1);
    });

    test("a CLI update: a bundle that the CLI 1.3.0 selected makes the CLI 1.4.0 install the version that Nexus gives", async () => {
        await seedBundle("v1.2.3", "1.3.0", iso(START - DAY));
        const world = makeWorld({ signIn: signedInAs("at"), script: { bundle: () => offer("v1.3.0") } });
        await world.gate.activate();
        expect(world.http.count(BUNDLE_TOKEN)).toBe(1);
        expect(world.gate.state()).toEqual({ state: "ready", version: "v1.3.0", root: join(guiDir, "v1.3.0") });
        expect(readdirSync(guiDir)).toEqual(["v1.3.0"]);
        expect((await awaitOk(readLicenseRecord())).bundle).toEqual({ version: "v1.3.0", cliVersion: "1.4.0" });
    });

    test("a CLI update that Nexus answers with the installed version downloads nothing", async () => {
        await seedBundle("v1.2.3", "1.3.0", iso(START - DAY));
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.http.requests.some((r) => r.url.origin === TEST_BUCKET_URL)).toBe(false);
        expect((await awaitOk(readLicenseRecord())).bundle).toEqual({ version: "v1.2.3", cliVersion: "1.4.0" });
    });

    test("two activations of one server call the bundle route one time", async () => {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        await world.gate.activate();
        expect(world.http.count(BUNDLE_TOKEN)).toBe(1);
        expect(world.http.count(LICENSE_TOKEN)).toBe(2);
    });
});

describe("the GUI works offline for 10 days after the last licensed answer", () => {
    test("offline after 3 days: the server serves the recorded bundle", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - 3 * DAY));
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: () => Promise.reject(new TypeError("fetch failed")) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3") });
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBe(iso(START - 3 * DAY));
    });

    test("offline after 11 days: the activation page gets the message about the license server", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - 11 * DAY));
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: NO_ANSWER } });
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state).toEqual({
            state: "failed",
            message:
                "Inflexa got no license answer (Nexus answered HTTP 503: down). Inflexa Pro works offline for 10 days after the last license answer. Connect to the internet, then load this page again.",
        });
    });

    test("the offline message puts the detail in parentheses with no final period of its own", async () => {
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: () => json({}) } });
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state === "failed" ? state.message : "").toStartWith(
            "Inflexa got no license answer (Nexus gave a license answer that does not parse). Inflexa Pro works offline",
        );
    });

    test("the limit: 1 ms under 10 days serves, and exactly 10 days does not", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - OFFLINE_LIMIT_MS + 1));
        const inside = makeWorld({ signIn: signedInAs("at"), script: { license: NO_ANSWER } });
        await inside.gate.activate();
        expect(inside.gate.state().state).toBe("ready");

        await seedBundle("v1.2.3", "1.4.0", iso(START - OFFLINE_LIMIT_MS));
        const outside = makeWorld({ signIn: signedInAs("at"), script: { license: NO_ANSWER } });
        await outside.gate.activate();
        expect(outside.gate.state().state).toBe("failed");
    });

    test("a licensed answer with a time after now counts as expired", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START + HOUR));
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: NO_ANSWER } });
        await world.gate.activate();
        expect(world.gate.state().state).toBe("failed");
    });

    test("a refused token cannot go offline: licensed at day 0, 401 at day 1, no answer at day 2 fails", async () => {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.gate.state().state).toBe("ready");
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBe(iso(START));

        world.advance(DAY);
        world.script.license = () => new Response("", { status: 401 });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "Nexus refused the sign-in. Sign in again." });
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBeNull();

        world.advance(DAY);
        world.script.license = NO_ANSWER;
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state.state === "failed" ? state.message : "").toStartWith("Inflexa got no license answer (Nexus answered HTTP 503: down).");
    });

    test("a refused bundle route cannot go offline: the 401 clears the licensed answer, and no answer next day fails", async () => {
        await seedBundle("v1.2.3", "1.3.0", iso(START - DAY));
        const world = makeWorld({ signIn: signedInAs("at"), script: { bundle: () => new Response("", { status: 401 }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "Nexus refused the sign-in. Sign in again." });
        expect(await awaitOk(readLicenseRecord())).toEqual({ confirmedAt: null, bundle: { version: "v1.2.3", cliVersion: "1.3.0" } });

        world.advance(DAY);
        world.script.license = NO_ANSWER;
        await world.gate.activate();
        expect(world.gate.state().state).toBe("failed");
    });

    test("a sign-in that Auth0 refused cannot go offline: licensed at day 0, no credential at day 1, no answer at day 2 fails", async () => {
        let token: TokenOutcome = { kind: "token", token: "at" };
        const world = makeWorld({ signIn: fakeSignIn(() => token) });
        await world.gate.activate();
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBe(iso(START));

        world.advance(DAY);
        token = { kind: "none", notice: "Your sign-in expired. Sign in again." };
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "Your sign-in expired. Sign in again." });
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBeNull();

        world.advance(DAY);
        token = { kind: "no_answer", detail: "Auth0 did not answer." };
        await world.gate.activate();
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state.state === "failed" ? state.message : "").toStartWith("Inflexa got no license answer (Auth0 did not answer).");
    });

    test("a lost seat cannot go offline: licensed false, then no answer, fails with the bundle on disk", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: () => json({ licensed: false }) } });
        await world.gate.activate();
        world.script.license = NO_ANSWER;
        await world.gate.activate();
        expect(world.gate.state().state).toBe("failed");
    });
});

describe("the daily question", () => {
    async function readyWorld(): Promise<World> {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.gate.state().state).toBe("ready");
        return world;
    }

    test("the first activation starts one timer of one hour, and a second activation starts none", async () => {
        const world = await readyWorld();
        await world.gate.activate();
        expect(world.timer.intervals()).toEqual([HOUR]);
    });

    test("no session: a day passes and the server does not call Nexus", async () => {
        const world = await readyWorld();
        const before = world.http.requests.length;
        world.advance(25 * HOUR);
        await world.timer.tick();
        expect(world.http.requests.length).toBe(before);
    });

    test("ready, a session, and 24 hours: the timer asks Nexus one time", async () => {
        const world = await readyWorld();
        world.sessions = true;
        world.advance(DAY);
        await world.timer.tick();
        expect(world.http.count(LICENSE_TOKEN)).toBe(2);
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBe(iso(START + DAY));
        expect(world.gate.state().state).toBe("ready");
        expect(world.ended()).toBe(0);
        expect(world.http.count(BUNDLE_TOKEN)).toBe(1);
    });

    test("under 24 hours after the last question, the server does not ask", async () => {
        const world = await readyWorld();
        world.sessions = true;
        world.advance(DAY - 1);
        await world.gate.dailyCheck();
        expect(world.http.count(LICENSE_TOKEN)).toBe(1);
    });

    test("a seat that an admin released: licensed false ends each browser session", async () => {
        const world = await readyWorld();
        world.sessions = true;
        world.script.license = () => json({ licensed: false });
        world.advance(DAY);
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(1);
        expect(world.gate.state()).toEqual({ state: "unlicensed" });
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBeNull();
    });

    test("a refused key ends each browser session and deletes the key", async () => {
        await awaitOk(saveLicenseKey("lk"));
        const world = await readyWorld();
        world.sessions = true;
        world.script.license = () => new Response("", { status: 401 });
        world.advance(DAY);
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(1);
        expect(world.gate.state()).toMatchObject({ state: "signed_out" });
        expect(existsSync(env.licenseKeyPath)).toBe(false);
    });

    test("no credential ends each browser session", async () => {
        let signedIn = true;
        const world = makeWorld({ signIn: fakeSignIn(() => (signedIn ? { kind: "token", token: "at" } : { kind: "none", notice: null })) });
        await world.gate.activate();
        world.sessions = true;
        signedIn = false;
        world.advance(DAY);
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(1);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
    });

    test("a day with no answer: with a licensed answer 2 days ago, each browser session continues", async () => {
        const world = await readyWorld();
        world.sessions = true;
        world.script.license = NO_ANSWER;
        world.advance(2 * DAY);
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(0);
        expect(world.gate.state().state).toBe("ready");
    });

    test("a question with no answer counts as the last question", async () => {
        const world = await readyWorld();
        world.sessions = true;
        world.script.license = NO_ANSWER;
        world.advance(DAY);
        await world.gate.dailyCheck();
        world.advance(HOUR);
        await world.gate.dailyCheck();
        expect(world.http.count(LICENSE_TOKEN)).toBe(2);
    });

    test("no answer past 10 days ends each browser session", async () => {
        const world = await readyWorld();
        world.sessions = true;
        world.script.license = NO_ANSWER;
        world.advance(OFFLINE_LIMIT_MS);
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(1);
        expect(world.gate.state().state).toBe("failed");
    });

    test("a question that fails for the setup ends each browser session", async () => {
        let readable = true;
        const world = makeWorld({
            signIn: fakeSignIn(() => (readable ? { kind: "token", token: "at" } : { kind: "failed", message: "auth.json is malformed" })),
        });
        await world.gate.activate();
        world.sessions = true;
        world.advance(DAY);
        readable = false;
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(1);
        expect(world.gate.state()).toEqual({ state: "failed", message: "auth.json is malformed" });
    });

    test("a throw in the daily question counts as no answer: within the limit the sessions stay, past it they end", async () => {
        let throws = false;
        const world = makeWorld({
            signIn: fakeSignIn(() => {
                if (throws) throw new Error("the sign-in store broke");
                return { kind: "token", token: "at" };
            }),
        });
        await world.gate.activate();
        world.sessions = true;
        throws = true;

        world.advance(2 * DAY);
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(0);
        expect(world.gate.state().state).toBe("ready");

        world.advance(OFFLINE_LIMIT_MS);
        await world.gate.dailyCheck();
        expect(world.ended()).toBe(1);
        const state = world.gate.state();
        expect(state.state).toBe("failed");
        expect(state.state === "failed" ? state.message : "").toStartWith("Inflexa got no license answer (Error: the sign-in store broke).");
    });

    test("the license questions run one at a time: an activation during a held daily question asks after it ends", async () => {
        const world = await readyWorld();
        world.sessions = true;
        const log: string[] = [];
        const heldDaily = Promise.withResolvers<Response>();
        const heldActivation = Promise.withResolvers<Response>();
        const answers = [
            () => heldDaily.promise.then((r) => (log.push("answer daily"), r)),
            () => heldActivation.promise.then((r) => (log.push("answer activation"), r)),
        ];
        world.script.license = () => {
            log.push(`request ${log.filter((e) => e.startsWith("request")).length + 1}`);
            const answer = answers.shift();
            if (answer === undefined) throw new Error("an unexpected license request");
            return answer();
        };
        world.advance(DAY);

        const daily = world.gate.dailyCheck();
        await settleActivation();
        world.advance(HOUR);
        const activation = world.gate.activate();
        await settleActivation();
        expect(log).toEqual(["request 1"]);

        heldDaily.resolve(json({ licensed: false }));
        await daily;
        await settleActivation();
        // The daily answer lost the license: it ends the sessions, and it leaves the state to the run that waited behind it.
        expect(log).toEqual(["request 1", "answer daily", "request 2"]);
        expect(world.ended()).toBe(1);
        expect(world.gate.state()).toEqual({ state: "checking" });

        heldActivation.resolve(json({ licensed: true }));
        await activation;
        expect(log).toEqual(["request 1", "answer daily", "request 2", "answer activation"]);
        expect(world.ended()).toBe(1);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect((await awaitOk(readLicenseRecord())).confirmedAt).toBe(iso(START + DAY + HOUR));
    });

    test("a gate that is not ready does not ask", async () => {
        const world = makeWorld();
        await world.gate.activate();
        expect(world.gate.state().state).toBe("signed_out");
        world.sessions = true;
        world.advance(2 * DAY);
        await world.gate.dailyCheck();
        expect(world.http.requests).toEqual([]);
        expect(world.ended()).toBe(0);
    });
});

describe("the update check", () => {
    async function readyWorld(): Promise<World> {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.gate.state().state).toBe("ready");
        return world;
    }

    test("a licensed answer gives the latest bundle that Nexus names, within a day of the last question and with no session", async () => {
        const world = await readyWorld();
        world.script.license = () => json({ licensed: true, bundleVersion: "v1.3.0" });
        expect(await world.gate.recheck()).toBe("v1.3.0");
        expect(world.http.count(LICENSE_TOKEN)).toBe(2);
        expect(world.gate.state().state).toBe("ready");
    });

    test("an answer of an older Nexus gives no latest bundle", async () => {
        const world = await readyWorld();
        expect(await world.gate.recheck()).toBeNull();
        expect(world.http.count(LICENSE_TOKEN)).toBe(2);
    });

    test("a seat that an admin released: the answer applies as the daily one", async () => {
        const world = await readyWorld();
        world.sessions = true;
        world.script.license = () => json({ licensed: false });
        expect(await world.gate.recheck()).toBeNull();
        expect(world.ended()).toBe(1);
        expect(world.gate.state()).toEqual({ state: "unlicensed" });
    });

    test("the activation page: the check asks Nexus nothing", async () => {
        const world = makeWorld();
        expect(await world.gate.recheck()).toBeNull();
        await world.gate.activate();
        expect(world.gate.state().state).toBe("signed_out");
        expect(await world.gate.recheck()).toBeNull();
        expect(world.http.requests).toEqual([]);
    });
});

describe("the bundle of an update", () => {
    async function readyWorld(): Promise<World> {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        return world;
    }

    function bucketCount(world: World): number {
        return world.http.requests.filter((r) => r.url.origin === TEST_BUCKET_URL).length;
    }

    test("a newer offer installs beside the served bundle, and the server serves it only at serve()", async () => {
        const world = await readyWorld();
        world.script.bundle = () => offer("v1.3.0");
        const staged = present(await awaitOk(world.gate.stageLatestBundle()));
        expect(staged.version).toBe("v1.3.0");
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3") });
        expect(readdirSync(guiDir).toSorted()).toEqual(["v1.2.3", "v1.3.0"]);

        staged.serve();
        expect(world.gate.state()).toMatchObject({
            state: "ready",
            version: "v1.3.0",
            root: join(guiDir, "v1.3.0"),
            previousRoot: join(guiDir, "v1.2.3"),
        });
        expect((await awaitOk(readLicenseRecord())).bundle).toEqual({ version: "v1.3.0", cliVersion: "1.4.0" });
        expect(readdirSync(guiDir).toSorted()).toEqual(["v1.2.3", "v1.3.0"]);
    });

    test("an offer of the served version stages nothing and downloads nothing", async () => {
        const world = await readyWorld();
        const before = bucketCount(world);
        expect(await awaitOk(world.gate.stageLatestBundle())).toBeNull();
        expect(bucketCount(world)).toBe(before);
    });

    test("discard removes the folder that the stage made, and the served bundle stays", async () => {
        const world = await readyWorld();
        world.script.bundle = () => offer("v1.3.0");
        const staged = present(await awaitOk(world.gate.stageLatestBundle()));
        await staged.discard();
        expect(readdirSync(guiDir)).toEqual(["v1.2.3"]);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect((await awaitOk(readLicenseRecord())).bundle?.version).toBe("v1.2.3");
    });

    test("discard keeps a folder that was there before the stage", async () => {
        const world = await readyWorld();
        mkdirSync(join(guiDir, "v1.3.0"), { recursive: true });
        writeFileSync(join(guiDir, "v1.3.0", "index.html"), "<html></html>");
        world.script.bundle = () => offer("v1.3.0");
        const before = bucketCount(world);
        const staged = present(await awaitOk(world.gate.stageLatestBundle()));
        expect(bucketCount(world)).toBe(before);
        await staged.discard();
        expect(existsSync(join(guiDir, "v1.3.0", "index.html"))).toBe(true);
    });

    test("a bundle that fails its integrity check changes nothing", async () => {
        const world = await readyWorld();
        world.script.bundle = () => json({ version: "v1.3.0", sha256: "0".repeat(64), url: `${TEST_BUCKET_URL}/v1.3.0.tar.gz` });
        const staged = await world.gate.stageLatestBundle();
        expect(staged._unsafeUnwrapErr()).toContain("integrity check");
        expect(readdirSync(guiDir)).toEqual(["v1.2.3"]);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("a gate that serves no bundle stages nothing and asks Nexus nothing", async () => {
        const world = makeWorld();
        expect((await world.gate.stageLatestBundle())._unsafeUnwrapErr()).toContain("not active");
        expect(world.http.requests).toEqual([]);
    });

    /** The record, the key file, the state, and the ended sessions: what a license outcome changes. */
    async function licenseFacts(world: World): Promise<unknown> {
        return { record: await awaitOk(readLicenseRecord()), key: existsSync(env.licenseKeyPath), state: world.gate.state(), ended: world.ended() };
    }

    test("scenario: an apply whose key the bundle route refuses — the apply fails, and the key, the record, the GUI, and the sessions stay", async () => {
        await awaitOk(saveLicenseKey("lk"));
        const world = makeWorld();
        await world.gate.activate();
        world.sessions = true;
        const before = await licenseFacts(world);
        world.script.bundle = () => json({ code: 401, message: "unknown key" }, 401);

        expect((await world.gate.stageLatestBundle())._unsafeUnwrapErr()).toBe("Nexus refused the sign-in or the license key of Inflexa Pro.");

        expect(await licenseFacts(world)).toEqual(before);
        expect(readdirSync(guiDir)).toEqual(["v1.2.3"]);
    });

    test("an apply whose seat the bundle route no longer licenses fails, and changes no license fact", async () => {
        const world = await readyWorld();
        world.sessions = true;
        const before = await licenseFacts(world);
        world.script.bundle = () => json({ code: 403, error: "license_required", message: "No seat." }, 403);

        expect((await world.gate.stageLatestBundle())._unsafeUnwrapErr()).toBe("Nexus says that this account has no license of Inflexa Pro.");

        expect(await licenseFacts(world)).toEqual(before);
    });

    test("an apply whose bundle route gives no answer fails with the detail, and changes no license fact", async () => {
        const world = await readyWorld();
        const before = await licenseFacts(world);
        world.script.bundle = () => json({ message: "down" }, 503);

        expect((await world.gate.stageLatestBundle())._unsafeUnwrapErr()).toStartWith("Inflexa cannot get Inflexa Pro: ");

        expect(await licenseFacts(world)).toEqual(before);
    });

    test.each([
        ["no sign-in and no key", { kind: "none", notice: null }, "Inflexa Pro has no sign-in and no license key. Sign in again, then update."],
        ["a sign-in with no answer", { kind: "no_answer", detail: "the token route is down" }, "Inflexa got no license answer: the token route is down"],
        ["a sign-in that failed", { kind: "failed", message: "The sign-in store is broken." }, "The sign-in store is broken."],
    ] satisfies [string, TokenOutcome, string][])(
        "an apply with %s fails with its text, asks Nexus nothing, and changes no license fact",
        async (_name, outcome, message) => {
            let token: TokenOutcome = { kind: "token", token: "at" };
            const world = makeWorld({ signIn: fakeSignIn(() => token) });
            await world.gate.activate();
            const before = await licenseFacts(world);
            const requests = world.http.requests.length;
            token = outcome;

            expect((await world.gate.stageLatestBundle())._unsafeUnwrapErr()).toBe(message);

            expect(world.http.requests.length).toBe(requests);
            expect(await licenseFacts(world)).toEqual(before);
        },
    );

    test("an apply whose install ID the server cannot keep fails with the reason, asks Nexus nothing, and changes no license fact", async () => {
        const world = await readyWorld();
        const before = await licenseFacts(world);
        const requests = world.http.requests.length;
        rmSync(env.installIdPath, { force: true });
        mkdirSync(env.installIdPath);

        // The folder goes before `afterEach`, whose delete of the license files takes no folder.
        const staged = await world.gate.stageLatestBundle().finally(() => rmSync(env.installIdPath, { recursive: true, force: true }));

        expect(staged._unsafeUnwrapErr()).toStartWith("The server cannot keep the install ID: ");
        expect(world.http.requests.length).toBe(requests);
        expect(await licenseFacts(world)).toEqual(before);
    });

    test("the apply asks no license question: only the bundle route", async () => {
        const world = await readyWorld();
        world.script.bundle = () => offer("v1.3.0");
        const licenses = world.http.count(LICENSE_TOKEN);

        await awaitOk(world.gate.stageLatestBundle());

        expect(world.http.count(LICENSE_TOKEN)).toBe(licenses);
    });

    test("a sign-out before serve(): the record names the new bundle, and the state stays signed_out", async () => {
        const world = await readyWorld();
        world.script.bundle = () => offer("v1.3.0");
        const staged = present(await awaitOk(world.gate.stageLatestBundle()));
        await awaitOk(world.gate.signOut());
        staged.serve();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect((await awaitOk(readLicenseRecord())).bundle?.version).toBe("v1.3.0");
    });
});

describe("the source of the license", () => {
    const ACME = { id: "0193b1c2-7c00-7000-8000-000000000001", name: "Acme" };
    const ACME_LABS = { id: ACME.id, name: "Acme Labs" };
    const BETA = { id: "0193b1c2-7c00-7000-8000-000000000002", name: "Beta" };
    const USER_ACME: LicenseSource = { kind: "user", organizations: [ACME] };
    const KEY_ACME: LicenseSource = { kind: "key", nickname: "Lab PC 1", organization: ACME };

    const licensedWith = (organizations: LicenseOrganization[]) => (): Response => json({ licensed: true, organizations });

    /** The source of a `ready` state. A state that is not `ready` gives its name, thus an assertion on `undefined` fails for it. */
    function sourceOf(state: GateState): LicenseSource | undefined | string {
        return state.state === "ready" ? state.source : `not ready: ${state.state}`;
    }

    async function readyWithAcme(): Promise<World> {
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: licensedWith([ACME]) } });
        await world.gate.activate();
        expect(sourceOf(world.gate.state())).toEqual(USER_ACME);
        world.sessions = true;
        return world;
    }

    test("ready with a fresh bundle offer carries the source of the licensed answer", async () => {
        const world = makeWorld({ signIn: signedInAs("at"), script: { license: licensedWith([ACME]) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3"), source: USER_ACME });
        expect(world.http.nexusPaths()).toEqual([LICENSE_TOKEN, BUNDLE_TOKEN]);
    });

    test("ready with the recorded bundle of this CLI version carries the source of a license key", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const world = makeWorld({ script: { license: () => json({ licensed: true, key: { nickname: "Lab PC 1" }, organization: ACME }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3"), source: KEY_ACME });
        expect(world.http.nexusPaths()).toEqual([LICENSE_KEY]);
    });

    test("ready with the recorded bundle after the bundle route fails carries the source of the licensed answer", async () => {
        const failures: Script["bundle"][] = [NO_ANSWER, () => json({ version: "v1.3.0", sha256: "0".repeat(64), url: `${TEST_BUCKET_URL}/x` })];
        for (const bundle of failures) {
            await seedBundle("v1.2.3", "1.3.0", iso(START - DAY));
            const world = makeWorld({ signIn: signedInAs("at"), script: { license: licensedWith([ACME]), bundle } });
            await world.gate.activate();
            expect(world.gate.state()).toEqual({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3"), source: USER_ACME });
        }
    });

    test("ready with no answer from Nexus: the offline ready has no source, also after a ready with a source", async () => {
        const world = await readyWithAcme();
        world.advance(3 * DAY);
        world.script.license = NO_ANSWER;
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3") });
    });

    test("a renamed organization: the daily licensed answer gives the state ready the new name", async () => {
        const world = await readyWithAcme();
        world.script.license = licensedWith([ACME_LABS]);
        world.advance(DAY);
        await world.gate.dailyCheck();
        expect(world.gate.state()).toEqual({
            state: "ready",
            version: "v1.2.3",
            root: join(guiDir, "v1.2.3"),
            source: { kind: "user", organizations: [ACME_LABS] },
        });
        expect(world.ended()).toBe(0);
        expect(world.http.count(BUNDLE_TOKEN)).toBe(1);
    });

    test("a daily answer with no display fields: the state ready has no source", async () => {
        const world = await readyWithAcme();
        world.script.license = () => json({ licensed: true });
        world.advance(DAY);
        await world.gate.dailyCheck();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(sourceOf(world.gate.state())).toBeUndefined();
        expect(world.ended()).toBe(0);
    });

    test("a daily question with no answer: with a licensed answer 2 days ago, the state ready keeps its source", async () => {
        const world = await readyWithAcme();
        world.script.license = NO_ANSWER;
        world.advance(2 * DAY);
        await world.gate.dailyCheck();
        expect(world.gate.state()).toEqual({ state: "ready", version: "v1.2.3", root: join(guiDir, "v1.2.3"), source: USER_ACME });
        expect(world.ended()).toBe(0);
        expect(world.http.count(LICENSE_TOKEN)).toBe(2);
    });

    test("a daily licensed answer leaves the state of an activation that started during the question", async () => {
        const world = await readyWithAcme();
        const heldDaily = Promise.withResolvers<Response>();
        const heldActivation = Promise.withResolvers<Response>();
        const answers = [() => heldDaily.promise, () => heldActivation.promise];
        world.script.license = () => {
            const answer = answers.shift();
            if (answer === undefined) throw new Error("an unexpected license request");
            return answer();
        };
        world.advance(DAY);

        const daily = world.gate.dailyCheck();
        await settleActivation();
        world.advance(HOUR);
        const activation = world.gate.activate();
        await settleActivation();

        heldDaily.resolve(json({ licensed: true, organizations: [ACME_LABS] }));
        await daily;
        await settleActivation();
        expect(world.gate.state()).toEqual({ state: "checking" });

        heldActivation.resolve(json({ licensed: true, organizations: [BETA] }));
        await activation;
        expect(sourceOf(world.gate.state())).toEqual({ kind: "user", organizations: [BETA] });
        expect(world.ended()).toBe(0);
    });
});

describe("the device flow", () => {
    function flow(finish: StartedDeviceFlow["finish"]): StartedDeviceFlow {
        return { userCode: "ABCD-EFGH", verificationUri: "https://auth.test/activate?user_code=ABCD-EFGH", expiresInSeconds: 900, finish };
    }

    /**
     * A device flow whose end the test decides. `end` settles the promise that the gate waits on, and it settles after
     * the handler of the gate ran: the gate attached that handler at the sign-in, before the test waits.
     */
    function heldFlow(): { readonly flow: StartedDeviceFlow; end(notice: string | null): Promise<void> } {
        const decided = Promise.withResolvers<string | null>();
        const finished = decided.promise.then((notice) => (notice === null ? ok(undefined) : err(notice)));
        return {
            flow: flow(() => finished),
            end: async (notice) => {
                decided.resolve(notice);
                await finished.then(() => undefined);
            },
        };
    }

    test("a sign-in in progress: two calls start one device flow and show one code", async () => {
        const held = heldFlow();
        const world = makeWorld({ signIn: fakeSignIn(undefined, () => ok(held.flow)) });
        await Promise.all([world.gate.signIn(), world.gate.signIn()]);
        await world.gate.signIn();
        expect(world.signIn.flowCalls()).toBe(1);
        expect(world.gate.state()).toEqual({
            state: "signing_in",
            userCode: "ABCD-EFGH",
            verificationUri: "https://auth.test/activate?user_code=ABCD-EFGH",
            expiresAt: iso(START + 900_000),
        });
    });

    test("a device flow that cannot start goes to signed_out with its reason", async () => {
        const world = makeWorld({ signIn: fakeSignIn(undefined, () => err("Missing INFLEXA_AUTH0_DOMAIN.")) });
        await world.gate.signIn();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "Missing INFLEXA_AUTH0_DOMAIN." });
    });

    test("a device flow that expires goes to signed_out with a notice that names the expired code", async () => {
        const held = heldFlow();
        const world = makeWorld({ signIn: fakeSignIn(undefined, () => ok(held.flow)) });
        await world.gate.signIn();
        await held.end("The sign-in code expired before it was confirmed. Select Sign in again.");
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "The sign-in code expired before it was confirmed. Select Sign in again." });
        expect(world.http.requests).toEqual([]);
    });

    test("a confirmed sign-in starts an activation with the new token", async () => {
        const held = heldFlow();
        let stored = false;
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (stored ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(held.flow),
            ),
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        await world.gate.signIn();
        stored = true;
        await held.end(null);
        expect(world.gate.state()).toEqual({ state: "checking" });
        await settleActivation();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(world.http.nexusPaths()).toEqual([LICENSE_TOKEN]);
        expect(world.http.requests[0]?.headers.get("Authorization")).toBe("Bearer fresh");
    });

    /** A device flow whose `finish` rejects when the test decides: a fault in the poll, not an answer of Auth0. */
    function crashingFlow(): { readonly flow: StartedDeviceFlow; crash(): Promise<void> } {
        const decided = Promise.withResolvers<undefined>();
        const finished = decided.promise.then((): Promise<Result<void, string>> => Promise.reject(new Error("the poll crashed")));
        return {
            flow: flow(() => finished),
            crash: async () => {
                decided.resolve(undefined);
                await finished.then(
                    () => undefined,
                    () => undefined,
                );
            },
        };
    }

    test("a device flow whose finish rejects goes to signed_out with the notice that the sign-in failed", async () => {
        const crashing = crashingFlow();
        const world = makeWorld({ signIn: fakeSignIn(undefined, () => ok(crashing.flow)) });
        await world.gate.signIn();
        await crashing.crash();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "The sign-in failed: Error: the poll crashed" });
    });

    test("a late rejection of a device flow leaves the state of a key that the person entered during the flow", async () => {
        const crashing = crashingFlow();
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const world = makeWorld({ signIn: fakeSignIn(undefined, () => ok(crashing.flow)) });
        await world.gate.signIn();
        await awaitOk(world.gate.enterKey("lk_during_flow"));
        await settleActivation();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(world.http.nexusPaths()).toEqual([LICENSE_KEY]);
        await crashing.crash();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("a late end of a device flow leaves the state of a key that the person entered during the flow", async () => {
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const held = heldFlow();
        const world = makeWorld({ signIn: fakeSignIn(undefined, () => ok(held.flow)) });
        await world.gate.signIn();
        expect(world.gate.state().state).toBe("signing_in");
        await awaitOk(world.gate.enterKey("lk_during_flow"));
        await settleActivation();
        expect(world.http.nexusPaths()).toEqual([LICENSE_KEY]);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        await held.end("The sign-in code expired before it was confirmed. Select Sign in again.");
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });
});

describe("the progress of the bundle download", () => {
    /** A bucket that sends the first `split` bytes of the archive at the first read, then waits for `rest()`. */
    function heldArchive(split: number, headers: Record<string, string>): { readonly answer: () => Response; readonly read: Promise<undefined>; rest(): void } {
        let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
        const read = Promise.withResolvers<undefined>();
        return {
            answer: () =>
                new Response(
                    new ReadableStream<Uint8Array>(
                        {
                            pull(c) {
                                if (controller !== null) return;
                                controller = c;
                                // Two chunks of different lengths: the state must give their sum.
                                c.enqueue(archive.bytes.slice(0, 3));
                                c.enqueue(archive.bytes.slice(3, split));
                                read.resolve(undefined);
                            },
                        },
                        // With no buffer, `pull` runs only when the gate reads the body, which is after the `started` event.
                        { highWaterMark: 0 },
                    ),
                    { headers },
                ),
            read: read.promise,
            rest() {
                controller?.enqueue(archive.bytes.slice(split));
                controller?.close();
            },
        };
    }

    /** Wait until `done` is true. The download does I/O, thus a microtask wait does not reach it. */
    async function until(done: () => boolean): Promise<void> {
        for (let tries = 0; !done(); tries++) {
            if (tries > 1000) throw new Error("the state did not come");
            await Promise.sleep(1);
        }
    }

    function downloaded(state: GateState): number | null {
        return state.state === "checking" && state.download !== undefined ? state.download.bytes : null;
    }

    test("scenario: a download with a known size gives the bytes that arrived and the total", async () => {
        const held = heldArchive(10, { "content-length": String(archive.bytes.length) });
        const world = makeWorld({ signIn: signedInAs("at"), script: { archive: held.answer } });
        const run = world.gate.activate();
        await until(() => downloaded(world.gate.state()) === 10);
        expect(world.gate.state()).toEqual({ state: "checking", license: { account: null }, download: { bytes: 10, totalBytes: archive.bytes.length } });
        held.rest();
        await run;
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("scenario: a download with no known size gives a null total", async () => {
        const held = heldArchive(10, {});
        const world = makeWorld({ signIn: signedInAs("at"), script: { archive: held.answer } });
        const run = world.gate.activate();
        await until(() => downloaded(world.gate.state()) === 10);
        expect(world.gate.state()).toEqual({ state: "checking", license: { account: null }, download: { bytes: 10, totalBytes: null } });
        held.rest();
        await run;
    });

    test("scenario: no download: the extract after the download gives checking with no download", async () => {
        const extract = Promise.withResolvers<undefined>();
        let calls = 0;
        const held = spyOn(Bun.Archive.prototype, "extract").mockImplementation(async function (this: Bun.Archive, ...args) {
            calls += 1;
            await extract.promise;
            // The restore puts the real method back on the prototype, thus this call extracts.
            held.mockRestore();
            return this.extract(...args);
        });
        try {
            const world = makeWorld({ signIn: signedInAs("at") });
            const run = world.gate.activate();
            await until(() => calls === 1);
            expect(world.gate.state()).toEqual({ state: "checking", license: { account: null } });
            extract.resolve(undefined);
            await run;
            expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        } finally {
            held.mockRestore();
        }
    });

    const DANA = "dana@lab.org";
    const withEmail = (signIn: FakeSignIn, email: string | null): FakeSignIn => ({ ...signIn, email: () => email });

    test("scenario: the account of the license: a signed-in user gives the email", async () => {
        const held = heldArchive(10, {});
        const world = makeWorld({ signIn: withEmail(signedInAs("at"), DANA), script: { archive: held.answer } });
        const run = world.gate.activate();
        await until(() => downloaded(world.gate.state()) === 10);
        expect(world.gate.state()).toEqual({ state: "checking", license: { account: DANA }, download: { bytes: 10, totalBytes: null } });
        held.rest();
        await run;
    });

    test("scenario: the account of the license: a license key gives its nickname", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        const held = heldArchive(10, {});
        const world = makeWorld({
            signIn: withEmail(signedInAs("at"), DANA),
            script: {
                license: () =>
                    json({ licensed: true, key: { nickname: "Lab PC 1" }, organization: { id: "0193b1c2-7c00-7000-8000-000000000001", name: "Acme" } }),
                archive: held.answer,
            },
        });
        const run = world.gate.activate();
        await until(() => downloaded(world.gate.state()) === 10);
        expect(world.gate.state()).toEqual({ state: "checking", license: { account: "Lab PC 1" }, download: { bytes: 10, totalBytes: null } });
        held.rest();
        await run;
    });

    test("scenario: a stopped download: failed carries the license and the bytes that arrived", async () => {
        let pulls = 0;
        const stopping = (): Response =>
            new Response(
                new ReadableStream<Uint8Array>(
                    {
                        pull(c) {
                            pulls += 1;
                            if (pulls === 1) c.enqueue(archive.bytes.slice(0, 10));
                            else c.error(new TypeError("socket closed"));
                        },
                    },
                    { highWaterMark: 0 },
                ),
                { headers: { "content-length": String(archive.bytes.length) } },
            );
        const world = makeWorld({ signIn: withEmail(signedInAs("at"), DANA), script: { archive: stopping } });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({
            state: "failed",
            license: { account: DANA },
            download: { bytes: 10, totalBytes: archive.bytes.length },
        });
    });

    test("a body that fails before its first chunk is a plain failed, and the next activation downloads from byte 0", async () => {
        let attempts = 0;
        const archiveAnswer = (): Response => {
            attempts += 1;
            if (attempts > 1) return new Response(archive.bytes);
            return new Response(
                new ReadableStream<Uint8Array>({
                    pull(c) {
                        c.error(new TypeError("socket closed"));
                    },
                }),
                { headers: { "content-length": String(archive.bytes.length) } },
            );
        };
        const world = makeWorld({ signIn: withEmail(signedInAs("at"), DANA), script: { archive: archiveAnswer } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "failed", message: "The download of Inflexa Pro v1.2.3 failed: TypeError: socket closed" });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        const downloads = world.http.requests.filter((request) => request.url.origin === TEST_BUCKET_URL);
        expect(downloads).toHaveLength(2);
        expect(downloads.map((request) => request.headers.get("range"))).toEqual([null, null]);
    });

    test("a bundle larger than the limit is a plain failed, also after its first bytes: a new try cannot help", async () => {
        const twoChunks = (): Response =>
            new Response(
                new ReadableStream<Uint8Array>({
                    start(c) {
                        c.enqueue(archive.bytes.slice(0, 10));
                        c.enqueue(archive.bytes.slice(10));
                        c.close();
                    },
                }),
            );
        const http = makeWorld({ script: { archive: twoChunks } }).http;
        const gate = createLicenseGate(
            { hasSessions: () => false, endSessions: () => undefined },
            testGateOpts({ http, guiDir, now: () => START, signIn: withEmail(signedInAs("at"), DANA), maxBytes: 20 }),
        );
        await gate.activate();
        expect(gate.state()).toEqual({ state: "failed", message: "The bundle of Inflexa Pro v1.2.3 is larger than 20 bytes." });
    });

    test("a switch whose delete ends after an activation served the GUI also ends the browser sessions", async () => {
        const removal = Promise.withResolvers<undefined>();
        const world = makeWorld({
            signIn: { ...withEmail(signedInAs("at"), DANA), deleteSignIn: () => removal.promise.then((): Result<void, DeleteSignInError> => ok(undefined)) },
            script: { license: () => json({ licensed: false }) },
        });
        world.sessions = true;
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "unlicensed", email: DANA });
        const switched = world.gate.switchAccount();
        world.script.license = () => json({ licensed: true });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready" });
        removal.resolve(undefined);
        await awaitOk(switched);
        expect(world.ended()).toBe(1);
    });

    test("a switch whose delete ends after a served GUI left ready also ends the browser sessions", async () => {
        const removal = Promise.withResolvers<undefined>();
        const held = Promise.withResolvers<Response>();
        const world = makeWorld({
            signIn: { ...withEmail(signedInAs("at"), DANA), deleteSignIn: () => removal.promise.then((): Result<void, DeleteSignInError> => ok(undefined)) },
            script: { license: () => json({ licensed: false }) },
        });
        world.sessions = true;
        await world.gate.activate();
        const switched = world.gate.switchAccount();
        world.script.license = () => json({ licensed: true });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready" });
        world.script.license = () => held.promise;
        const next = world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "checking" });
        removal.resolve(undefined);
        await awaitOk(switched);
        expect(world.ended()).toBe(1);
        held.resolve(json({ licensed: false }));
        await next;
    });

    test("a switch whose delete ends while an activation downloads also ends the browser sessions", async () => {
        const removal = Promise.withResolvers<undefined>();
        const held = heldArchive(10, {});
        const world = makeWorld({
            signIn: { ...withEmail(signedInAs("at"), DANA), deleteSignIn: () => removal.promise.then((): Result<void, DeleteSignInError> => ok(undefined)) },
            script: { license: () => json({ licensed: false }), archive: held.answer },
        });
        world.sessions = true;
        await world.gate.activate();
        const switched = world.gate.switchAccount();
        world.script.license = () => json({ licensed: true });
        const run = world.gate.activate();
        await until(() => downloaded(world.gate.state()) === 10);
        removal.resolve(undefined);
        await awaitOk(switched);
        expect(world.ended()).toBe(1);
        held.rest();
        await run;
    });

    test("scenario: a user with no seat: the bundle route also gives the email", async () => {
        const world = makeWorld({
            signIn: withEmail(signedInAs("at"), DANA),
            script: { bundle: () => json({ code: 403, error: "license_required", message: "No seat." }, 403) },
        });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "unlicensed", email: DANA });
    });

    test("a license key with no seat names the key, and an account with no email does not", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        const byKey = makeWorld({ script: { license: () => json({ licensed: false }) } });
        await byKey.gate.activate();
        expect(byKey.gate.state()).toEqual({ state: "unlicensed", byKey: true });
        removeLicenseFiles();
        const noEmail = makeWorld({ signIn: signedInAs("at"), script: { license: () => json({ licensed: false }) } });
        await noEmail.gate.activate();
        expect(noEmail.gate.state()).toEqual({ state: "unlicensed" });
    });

    test("a failure before the first byte is a plain failed", async () => {
        const world = makeWorld({ signIn: withEmail(signedInAs("at"), DANA), script: { archive: () => new Response("expired", { status: 403 }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "failed", message: "The download of Inflexa Pro v1.2.3 failed: HTTP 403." });
    });

    test("scenario: a user with no seat: unlicensed carries the email of the account", async () => {
        const world = makeWorld({ signIn: withEmail(signedInAs("at"), DANA), script: { license: () => json({ licensed: false }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "unlicensed", email: DANA });
    });

    test("a license key with no seat carries no email", async () => {
        await awaitOk(saveLicenseKey("lk_live"));
        const world = makeWorld({ signIn: withEmail(signedInAs("at"), DANA), script: { license: () => json({ licensed: false }) } });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "unlicensed", byKey: true });
    });

    test("scenario: a late progress event: a sign-out before the bucket answers stays: the late download does not bring back checking", async () => {
        let signedIn = true;
        const signIn = fakeSignIn(
            () => (signedIn ? { kind: "token", token: "at" } : { kind: "none", notice: null }),
            undefined,
            () => {
                signedIn = false;
                return ok(undefined);
            },
        );
        const answer = Promise.withResolvers<Response>();
        const held = heldArchive(10, { "content-length": String(archive.bytes.length) });
        const world = makeWorld({ signIn, script: { archive: () => answer.promise } });
        const run = world.gate.activate();
        await until(() => world.http.requests.some((request) => request.url.origin === TEST_BUCKET_URL));
        await awaitOk(world.gate.signOut());
        answer.resolve(held.answer());
        // The gate reads the first chunk only after the `started` event, thus this wait passes that event.
        await held.read;
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        held.rest();
        await run;
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
    });
});

describe("the activation", () => {
    test("a call while one runs gives the same run, and the run asks again", async () => {
        const first = Promise.withResolvers<Response>();
        let calls = 0;
        const world = makeWorld({
            signIn: signedInAs("at"),
            script: {
                license: () => {
                    calls += 1;
                    return calls === 1 ? first.promise : json({ licensed: true });
                },
            },
        });
        const a = world.gate.activate();
        const b = world.gate.activate();
        expect(b).toBe(a);
        first.resolve(json({ licensed: true }));
        await a;
        expect(calls).toBe(2);
        expect(world.gate.state().state).toBe("ready");
    });

    test("a throw inside an activation gives failed, not a checking state that no route leaves", async () => {
        let throws = true;
        const world = makeWorld({
            signIn: fakeSignIn(() => {
                if (throws) throw new Error("the sign-in store broke");
                return { kind: "token", token: "at" };
            }),
        });
        await world.gate.activate();
        expect(world.gate.state()).toEqual({ state: "failed", message: "The license check failed: Error: the sign-in store broke" });
        throws = false;
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("a gate that is never activated sends zero Nexus requests, also with a session and days on the clock", async () => {
        const world = makeWorld({ signIn: signedInAs("at") });
        world.sessions = true;
        for (let day = 0; day < 3; day++) {
            world.advance(DAY);
            world.gate.state();
            await world.gate.dailyCheck();
        }
        expect(world.http.requests).toEqual([]);
        expect(world.timer.intervals()).toEqual([]);
        expect(existsSync(env.installIdPath)).toBe(false);
    });
});

describe("the sign-out", () => {
    function flow(finish: StartedDeviceFlow["finish"]): StartedDeviceFlow {
        return { userCode: "ABCD-EFGH", verificationUri: "https://auth.test/activate?user_code=ABCD-EFGH", expiresInSeconds: 900, finish };
    }

    afterEach(() => rmSync(env.authPath, { force: true }));

    const CONFIRMED: StoredAuth = { accessToken: "at-new", refreshToken: "rt-new", idToken: "it-new", expiresAt: iso(START + HOUR) };

    /**
     * A device flow whose confirmation the test decides. At the confirmation it stores {@link CONFIRMED} with the real
     * `saveAuth` when `keep()` allows it, the same as the production flow of the license routes.
     */
    function savingFlow(): { readonly flow: StartedDeviceFlow; confirm(): Promise<void> } {
        const confirmed = Promise.withResolvers<undefined>();
        const finished: Promise<Result<void, string>>[] = [];
        return {
            flow: flow((keep) => {
                const done = confirmed.promise.then(() => (keep() ? saveAuth(CONFIRMED) : ok(undefined)).mapErr((e) => e.type));
                finished.push(done);
                return done;
            }),
            confirm: async () => {
                confirmed.resolve(undefined);
                for (const done of finished) await done.then(() => undefined);
            },
        };
    }

    test("a ready gate deletes the sign-in, goes to `signed_out` with no notice, and each browser session ends", async () => {
        const world = makeWorld({ signIn: signedInAs("at") });
        await world.gate.activate();
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        world.sessions = true;

        await awaitOk(world.gate.signOut());

        expect(world.signIn.deleteCalls()).toBe(1);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.ended()).toBe(1);
    });

    test("a sign-out with no activation that runs starts no activation", async () => {
        const world = makeWorld();
        await awaitOk(world.gate.signOut());
        await settleActivation();
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.http.requests).toEqual([]);
        expect(world.signIn.tokenCalls()).toBe(0);
    });

    test("a device flow that the person confirms after the sign-out stores no sign-in, leaves `signed_out`, and starts no activation", async () => {
        const saving = savingFlow();
        const world = makeWorld({
            signIn: fakeSignIn(
                () => ({ kind: "token", token: "fresh" }),
                () => ok(saving.flow),
            ),
        });
        await world.gate.signIn();
        expect(world.gate.state().state).toBe("signing_in");

        await awaitOk(world.gate.signOut());
        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(false);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.signIn.tokenCalls()).toBe(0);
        expect(world.http.requests).toEqual([]);
    });

    test("a device flow that the person confirms while the delete runs stores no sign-in", async () => {
        const saving = savingFlow();
        const deleting = Promise.withResolvers<undefined>();
        const world = makeWorld({
            signIn: fakeSignIn(
                () => ({ kind: "token", token: "fresh" }),
                () => ok(saving.flow),
                () => deleting.promise.then((): Result<void, DeleteSignInError> => ok(undefined)),
            ),
        });
        await world.gate.signIn();

        const signedOut = world.gate.signOut();
        await saving.confirm();
        expect(existsSync(env.authPath)).toBe(false);
        deleting.resolve(undefined);
        await awaitOk(signedOut);
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(false);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.signIn.tokenCalls()).toBe(0);
    });

    test("a device flow that expires after the sign-out leaves the state of the sign-out, with no notice", async () => {
        const decided = Promise.withResolvers<undefined>();
        const finished = decided.promise.then((): Result<void, string> => err("The sign-in code expired before it was confirmed. Select Sign in again."));
        const world = makeWorld({ signIn: fakeSignIn(undefined, () => ok(flow(() => finished))) });
        await world.gate.signIn();

        await awaitOk(world.gate.signOut());
        decided.resolve(undefined);
        await finished.then(() => undefined);

        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
    });

    test("a device flow that starts after the sign-out stores its sign-in and signs the person in again", async () => {
        const saving = savingFlow();
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(saving.flow),
            ),
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        await awaitOk(world.gate.signOut());
        await world.gate.signIn();
        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(true);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("an activation that runs at the sign-out asks again after its current question, and settles at `signed_out`", async () => {
        const held = Promise.withResolvers<Response>();
        let signedIn = true;
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (signedIn ? { kind: "token", token: "at" } : { kind: "none", notice: null }),
                undefined,
                () => {
                    signedIn = false;
                    return ok(undefined);
                },
            ),
            script: { license: () => held.promise },
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const activation = world.gate.activate();
        await settleActivation();
        expect(world.gate.state()).toEqual({ state: "checking" });
        expect(world.http.nexusPaths()).toEqual([LICENSE_TOKEN]);

        await awaitOk(world.gate.signOut());
        held.resolve(json({ licensed: true }));
        await activation;

        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.signIn.tokenCalls()).toBe(2);
        expect(world.http.nexusPaths()).toEqual([LICENSE_TOKEN]);
    });

    test("a delete that fails gives its message, changes no state, and ends no session", async () => {
        const world = makeWorld({
            signIn: fakeSignIn(
                () => ({ kind: "token", token: "at" }),
                undefined,
                () => err({ message: "Could not delete the license key: EACCES", signInGone: false }),
            ),
        });
        await world.gate.activate();
        const before = world.gate.state();
        expect(before).toMatchObject({ state: "ready", version: "v1.2.3" });
        world.sessions = true;

        expect((await world.gate.signOut())._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");

        expect(world.gate.state()).toBe(before);
        expect(world.ended()).toBe(0);
    });

    test("a device flow confirmed while a delete runs that then fails ends at `signed_out` with its notice, and a new sign-in starts a new flow", async () => {
        const flows = [savingFlow(), savingFlow()];
        const saving = present(flows[0]);
        const deleting = Promise.withResolvers<undefined>();
        const world = makeWorld({
            signIn: fakeSignIn(
                () => ({ kind: "none", notice: null }),
                () => ok(present(flows[world.signIn.flowCalls() - 1]).flow),
                () =>
                    deleting.promise.then((): Result<void, DeleteSignInError> =>
                        err({ message: "Could not delete the license key: EACCES", signInGone: false }),
                    ),
            ),
        });
        await world.gate.signIn();

        const signedOut = world.gate.signOut();
        await saving.confirm();
        deleting.resolve(undefined);
        expect((await signedOut)._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");

        expect(existsSync(env.authPath)).toBe(false);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: "A sign-out came during the sign-in. Select Sign in again." });
        expect(world.signIn.tokenCalls()).toBe(0);

        await world.gate.signIn();
        expect(world.signIn.flowCalls()).toBe(2);
        expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });
    });

    /** A delete of the sign-in for each sign-out, in order, whose answer the test gives: `null` deletes, a message fails. */
    function heldDeletes(count: number): {
        readonly remove: (deleteCalls: () => number) => () => Promise<Result<void, DeleteSignInError>>;
        answer(index: number, failure: string | null): void;
    } {
        const answers = Array.from({ length: count }, () => Promise.withResolvers<string | null>());
        return {
            // `ok`/`err` stay in return position, where the must-use rule sees the Result consumed.
            remove: (deleteCalls) => () =>
                present(answers[deleteCalls() - 1]).promise.then((failure): Result<void, DeleteSignInError> =>
                    failure === null ? ok(undefined) : err({ message: failure, signInGone: false }),
                ),
            answer: (index, failure) => present(answers[index]).resolve(failure),
        };
    }

    // The review order K2-N1: a failed sign-out must not hand its place to a later sign-out that succeeds. The counts of
    // the gate never go back, thus the flow of the sign-in keeps the count of the start of the flow.
    test("a sign-in during a sign-out that fails starts after it, and a later sign-out that succeeds keeps its confirmation from storing a sign-in", async () => {
        const saving = savingFlow();
        const deletes = heldDeletes(2);
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(saving.flow),
                deletes.remove(() => world.signIn.deleteCalls()),
            ),
        });

        const signOutA = world.gate.signOut();
        const signingIn = world.gate.signIn();
        await settleActivation();
        expect(world.signIn.flowCalls()).toBe(0);
        expect(world.gate.state().state).not.toBe("signing_in");

        deletes.answer(0, "Could not delete the license key: EACCES");
        expect((await signOutA)._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");
        await signingIn;
        expect(world.signIn.flowCalls()).toBe(1);
        expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });

        const signOutB = world.gate.signOut();
        deletes.answer(1, null);
        await awaitOk(signOutB);
        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(false);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.signIn.tokenCalls()).toBe(0);
        expect(world.http.requests).toEqual([]);
    });

    test("a sign-in during a sign-out that succeeds starts its flow after it, and that flow, confirmed, stores the sign-in and activates", async () => {
        const saving = savingFlow();
        const deletes = heldDeletes(1);
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(saving.flow),
                deletes.remove(() => world.signIn.deleteCalls()),
            ),
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));

        const signedOut = world.gate.signOut();
        const signingIn = world.gate.signIn();
        await settleActivation();
        expect(world.signIn.flowCalls()).toBe(0);

        deletes.answer(0, null);
        await awaitOk(signedOut);
        await signingIn;
        expect(world.signIn.flowCalls()).toBe(1);
        expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });

        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(true);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(world.http.requests[0]?.headers.get("Authorization")).toBe("Bearer fresh");
    });

    test("a sign-in waits for each sign-out that runs: two sign-outs, and the flow starts after the second one ends", async () => {
        const deletes = heldDeletes(2);
        const world = makeWorld({
            signIn: fakeSignIn(
                undefined,
                () => ok(savingFlow().flow),
                deletes.remove(() => world.signIn.deleteCalls()),
            ),
        });

        const first = world.gate.signOut();
        const second = world.gate.signOut();
        const signingIn = world.gate.signIn();
        deletes.answer(0, null);
        await awaitOk(first);
        await settleActivation();
        expect(world.signIn.flowCalls()).toBe(0);

        deletes.answer(1, "Could not delete the license key: EACCES");
        expect((await second)._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");
        await signingIn;
        expect(world.signIn.flowCalls()).toBe(1);
        expect(world.gate.state().state).toBe("signing_in");
    });

    test("a delete that throws rejects the sign-out, and a later sign-in starts and stores its sign-in", async () => {
        const saving = savingFlow();
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(saving.flow),
                () => Promise.reject(new Error("the delete crashed")),
            ),
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));

        await expect(world.gate.signOut()).rejects.toThrow("the delete crashed");
        await world.gate.signIn();
        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(true);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("a delete that fails leaves a device flow that runs: its confirmation stores the sign-in and starts the activation", async () => {
        const saving = savingFlow();
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(saving.flow),
                () => err({ message: "Could not delete the license key: EACCES", signInGone: false }),
            ),
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        await world.gate.signIn();
        const shown = world.gate.state();
        expect(shown.state).toBe("signing_in");

        expect((await world.gate.signOut())._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");
        expect(world.gate.state()).toBe(shown);
        await saving.confirm();
        await settleActivation();

        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
        expect(existsSync(env.authPath)).toBe(true);
    });

    /** A sign-in whose device flow starts when the test releases it, and stores {@link CONFIRMED} at the confirmation. */
    function heldStartWorld(remove?: () => Promise<Result<void, DeleteSignInError>>): {
        readonly world: World;
        readonly saving: ReturnType<typeof savingFlow>;
        readonly release: () => void;
    } {
        const saving = savingFlow();
        const starting = Promise.withResolvers<undefined>();
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => starting.promise.then((): Result<StartedDeviceFlow, string> => ok(saving.flow)),
                remove,
            ),
        });
        return { world, saving, release: () => starting.resolve(undefined) };
    }

    test("a device flow whose start a sign-out that succeeds overtakes shows no code, and its confirmation stores no sign-in", async () => {
        const { world, saving, release } = heldStartWorld();
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const signingIn = world.gate.signIn();
        await settleActivation();
        expect(world.signIn.flowCalls()).toBe(1);

        await awaitOk(world.gate.signOut());
        release();
        await signingIn;
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });

        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(false);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.signIn.tokenCalls()).toBe(0);
        expect(world.http.requests).toEqual([]);
    });

    test("a device flow whose start ends while a delete runs that then fails shows its code, and its confirmation stores the sign-in", async () => {
        const deletes = heldDeletes(1);
        const { world, saving, release } = heldStartWorld(deletes.remove(() => world.signIn.deleteCalls()));
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        const signingIn = world.gate.signIn();
        await settleActivation();

        const signedOut = world.gate.signOut();
        release();
        await signingIn;
        deletes.answer(0, "Could not delete the license key: EACCES");
        expect((await signedOut)._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");
        expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });

        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(true);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("a device flow whose start ends while a delete runs that then succeeds ends at `signed_out`, and its confirmation stores no sign-in", async () => {
        const deletes = heldDeletes(1);
        const { world, saving, release } = heldStartWorld(deletes.remove(() => world.signIn.deleteCalls()));
        const signingIn = world.gate.signIn();
        await settleActivation();

        const signedOut = world.gate.signOut();
        release();
        await signingIn;
        deletes.answer(0, null);
        await awaitOk(signedOut);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });

        await saving.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(false);
        expect(world.gate.state()).toEqual({ state: "signed_out", notice: null });
        expect(world.signIn.tokenCalls()).toBe(0);
    });

    test("a sign-in that the person sends during a sign-out, while an older flow shows its code, starts a new flow after a sign-out that succeeds", async () => {
        const older = savingFlow();
        const newer = savingFlow();
        const flows = [older.flow, { ...newer.flow, userCode: "IJKL-MNOP", verificationUri: "https://auth.test/activate?user_code=IJKL-MNOP" }];
        const deletes = heldDeletes(1);
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(present(flows[world.signIn.flowCalls() - 1])),
                deletes.remove(() => world.signIn.deleteCalls()),
            ),
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        await world.gate.signIn();
        expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });

        const signedOut = world.gate.signOut();
        const signingIn = world.gate.signIn();
        await settleActivation();
        expect(world.signIn.flowCalls()).toBe(1);

        deletes.answer(0, null);
        await awaitOk(signedOut);
        await signingIn;
        expect(world.signIn.flowCalls()).toBe(2);
        expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "IJKL-MNOP" });

        await newer.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(true);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    test("a sign-in that the person sends during a sign-out that fails, while an older flow shows its code, starts no new flow, and the older flow stores its sign-in", async () => {
        const older = savingFlow();
        const deletes = heldDeletes(1);
        const world = makeWorld({
            signIn: fakeSignIn(
                () => (existsSync(env.authPath) ? { kind: "token", token: "fresh" } : { kind: "none", notice: null }),
                () => ok(older.flow),
                deletes.remove(() => world.signIn.deleteCalls()),
            ),
        });
        await seedBundle("v1.2.3", "1.4.0", iso(START - DAY));
        await world.gate.signIn();
        const shown = world.gate.state();
        expect(shown).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });

        const signedOut = world.gate.signOut();
        const signingIn = world.gate.signIn();
        await settleActivation();
        deletes.answer(0, "Could not delete the license key: EACCES");
        expect((await signedOut)._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");
        await signingIn;

        expect(world.signIn.flowCalls()).toBe(1);
        expect(world.gate.state()).toBe(shown);

        await older.confirm();
        await settleActivation();

        expect(existsSync(env.authPath)).toBe(true);
        expect(world.gate.state()).toMatchObject({ state: "ready", version: "v1.2.3" });
    });

    /** A device flow that shows `userCode`, and whose confirmation never comes. */
    function flowWithCode(userCode: string): StartedDeviceFlow {
        return { ...flow(() => new Promise(() => undefined)), userCode, verificationUri: `https://auth.test/activate?user_code=${userCode}` };
    }

    test("a sign-in after a sign-out that succeeded, while the start of an older sign-in waits for Auth0, starts a new flow after it and shows its code", async () => {
        const starts = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
        const flows = [flowWithCode("ABCD-EFGH"), flowWithCode("IJKL-MNOP")];
        const world = makeWorld({
            signIn: fakeSignIn(undefined, () => {
                const at = world.signIn.flowCalls() - 1;
                return present(starts[at]).promise.then((): Result<StartedDeviceFlow, string> => ok(present(flows[at])));
            }),
        });
        const first = world.gate.signIn();
        await settleActivation();
        expect(world.signIn.flowCalls()).toBe(1);

        await awaitOk(world.gate.signOut());
        const second = world.gate.signIn();
        for (const start of starts) start.resolve(undefined);
        await first;
        await second;
        await settleActivation();

        expect({ state: world.gate.state(), starts: world.signIn.flowCalls(), joined: second === first }).toMatchObject({
            state: { state: "signing_in", userCode: "IJKL-MNOP" },
            starts: 2,
            joined: false,
        });
    });

    test("a second sign-in with no sign-out between joins the start of the first: the same promise, and one start", async () => {
        const starting = Promise.withResolvers<undefined>();
        const world = makeWorld({
            signIn: fakeSignIn(undefined, () => starting.promise.then((): Result<StartedDeviceFlow, string> => ok(flowWithCode("ABCD-EFGH")))),
        });
        const first = world.gate.signIn();
        await settleActivation();

        const second = world.gate.signIn();
        starting.resolve(undefined);
        await second;

        expect(second).toBe(first);
        expect(world.signIn.flowCalls()).toBe(1);
        expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });
    });

    /**
     * A gate whose device flow starts wait for the test (`starts`, one for each start), whose first start shows
     * ABCD-EFGH and second IJKL-MNOP, and whose one delete of a sign-out the test answers.
     */
    function heldStartsAndDelete(): {
        readonly world: World;
        readonly starts: PromiseWithResolvers<undefined>[];
        readonly deletes: ReturnType<typeof heldDeletes>;
    } {
        const starts = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
        const flows = [flowWithCode("ABCD-EFGH"), flowWithCode("IJKL-MNOP")];
        const deletes = heldDeletes(1);
        const world = makeWorld({
            signIn: fakeSignIn(
                undefined,
                () => {
                    const at = world.signIn.flowCalls() - 1;
                    return present(starts[at]).promise.then((): Result<StartedDeviceFlow, string> => ok(present(flows[at])));
                },
                deletes.remove(() => world.signIn.deleteCalls()),
            ),
        });
        return { world, starts, deletes };
    }

    /** `promise` settles within 1 s: a sign-in must never wait for ever. */
    function settlesSoon(promise: Promise<void>): Promise<string> {
        return Promise.race([promise.then(() => "settled"), Promise.sleep(1_000).then(() => "still waits after 1 s")]);
    }

    test.each([["the delete ends first"], ["Auth0 answers first"]] as const)(
        "a sign-in during a sign-out that succeeds, while an older start waits for Auth0, starts a new flow after it and shows its code (%s)",
        async (order) => {
            const { world, starts, deletes } = heldStartsAndDelete();
            const first = world.gate.signIn();
            await settleActivation();
            const signedOut = world.gate.signOut();
            await settleActivation();

            const second = world.gate.signIn();
            if (order === "the delete ends first") {
                deletes.answer(0, null);
                await awaitOk(signedOut);
                present(starts[0]).resolve(undefined);
            } else {
                present(starts[0]).resolve(undefined);
                await first;
                deletes.answer(0, null);
                await awaitOk(signedOut);
            }
            present(starts[1]).resolve(undefined);
            await first;
            expect(await settlesSoon(second)).toBe("settled");
            await settleActivation();

            expect({ state: world.gate.state(), starts: world.signIn.flowCalls(), joined: second === first }).toMatchObject({
                state: { state: "signing_in", userCode: "IJKL-MNOP" },
                starts: 2,
                joined: false,
            });
        },
    );

    test.each([["the delete fails first"], ["Auth0 answers first"]] as const)(
        "a sign-in during a sign-out that fails, while an older start waits for Auth0, keeps the older flow as the one flow, and each sign-in settles (%s)",
        async (order) => {
            const { world, starts, deletes } = heldStartsAndDelete();
            const first = world.gate.signIn();
            await settleActivation();
            const signedOut = world.gate.signOut();
            await settleActivation();

            const second = world.gate.signIn();
            if (order === "the delete fails first") {
                deletes.answer(0, "Could not delete the license key: EACCES");
                expect((await signedOut)._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");
                present(starts[0]).resolve(undefined);
            } else {
                present(starts[0]).resolve(undefined);
                await first;
                deletes.answer(0, "Could not delete the license key: EACCES");
                expect((await signedOut)._unsafeUnwrapErr()).toBe("Could not delete the license key: EACCES");
            }
            expect(await settlesSoon(first)).toBe("settled");
            expect(await settlesSoon(second)).toBe("settled");
            await settleActivation();

            expect(world.signIn.flowCalls()).toBe(1);
            expect(world.gate.state()).toMatchObject({ state: "signing_in", userCode: "ABCD-EFGH" });
        },
    );
});
