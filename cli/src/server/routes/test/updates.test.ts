import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { ShutdownAccepted, ShutdownMode } from "../../../api/server.ts";
import type { UpdatesState } from "../../../api/updates.ts";
import type { FsError } from "../../../lib/fs.ts";
import { __setCompiledBinaryForTest } from "../../../lib/install_context.ts";
import { readLicenseRecord } from "../../../modules/license/store.ts";
import { stageCli, type UpdateOpts } from "../../../modules/update/service.ts";
import { signIn } from "../../../test_support/browser_session.ts";
import {
    fakeHttp,
    fixtureArchive,
    json,
    manualTimer,
    removeLicenseFiles,
    seedInstalledBundle,
    settleActivation,
    TEST_BUCKET_URL,
    testGateOpts,
    type FakeHttp,
} from "../../../test_support/license.ts";
import { jsonBody } from "../../../test_support/response_body.ts";
import { idleAppDeps, idleLifecycle } from "../../../test_support/server.ts";
import { fakeRelease, scriptBinary, writeScript, type FakeRelease } from "../../../test_support/updates.ts";
import { buildApp } from "../../app.ts";

const TOKEN = "a".repeat(64);
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const CURRENT = "0.29.5";
const NEWER = "0.30.0";
const START = Date.parse("2026-12-15T10:00:00.000Z");

const OLD_BUNDLE = {
    "index.html": `<!doctype html><title>the bundle v1.2.3</title><script type="module" src="/gui/assets/index-old.js"></script>`,
    "assets/index-old.js": `console.log("v1.2.3");`,
};
const NEW_BUNDLE = {
    "index.html": `<!doctype html><title>the bundle v1.3.0</title><script type="module" src="/gui/assets/index-new.js"></script>`,
    "assets/index-new.js": `console.log("v1.3.0");`,
};

type App = ReturnType<typeof buildApp>;

let newArchive: Awaited<ReturnType<typeof fixtureArchive>>;
let base: string;

beforeAll(async () => {
    newArchive = await fixtureArchive(NEW_BUNDLE);
});

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-updates-")));
    __setCompiledBinaryForTest(true);
});

afterEach(() => {
    __setCompiledBinaryForTest(null);
    removeLicenseFiles();
    rmSync(base, { recursive: true, force: true });
});

const guiDir = (): string => join(base, "gui");
const binary = (): string => join(base, "bin", "inflexa");

/**
 * A Nexus whose licensed answer names `bundleVersion`, and whose bundle route offers `v1.3.0` with `sha256`. A bucket
 * request waits for `bucket` when it is given.
 */
function updateNexus(opts: { readonly bundleVersion?: string; readonly sha256?: string; readonly bucket?: Promise<undefined> } = {}): FakeHttp {
    return fakeHttp(async (url) => {
        if (url.origin === TEST_BUCKET_URL) {
            await opts.bucket;
            return new Response(newArchive.bytes);
        }
        if (url.pathname.endsWith("/bundle"))
            return json({ version: "v1.3.0", sha256: opts.sha256 ?? newArchive.sha256, url: `${TEST_BUCKET_URL}/v1.3.0.tar.gz` });
        return json(opts.bundleVersion === undefined ? { licensed: true } : { licensed: true, bundleVersion: opts.bundleVersion });
    });
}

/** The restarts that the app asked for, and the outcome that each one gets. */
type Restarts = { readonly modes: ShutdownMode[]; readonly outcome: () => Result<ShutdownAccepted, FsError> };

/** Restarts whose successor starts. */
function startedRestarts(): Restarts {
    return { modes: [], outcome: () => ok({ mode: "drain", activeTurns: 0 }) };
}

/** The update options of a test: the real CLI stage of the `install.sh` binary of the test, with `release`. */
function updateOpts(release: FakeRelease, latest: string | null, reads: { count: number } = { count: 0 }): UpdateOpts {
    return {
        now: () => START,
        every: manualTimer().every,
        cliVersion: CURRENT,
        latestCli: () => {
            reads.count += 1;
            return Promise.resolve(latest);
        },
        stageCli: (version) =>
            stageCli(version, { execPath: binary(), currentVersion: CURRENT, fetch: release.fetch, installTimeoutMs: 10_000, versionTimeoutMs: 10_000 }),
    };
}

/** An app that serves the bundle `v1.2.3` through a license key, with the `install.sh` binary `CURRENT` of the test. */
async function readyApp(http: FakeHttp, updates: UpdateOpts, restarts: Restarts = startedRestarts()): Promise<App> {
    await seedInstalledBundle(guiDir(), "v1.2.3", OLD_BUNDLE);
    mkdirSync(join(base, "bin"));
    writeScript(binary(), scriptBinary(CURRENT));
    const lifecycle = {
        ...idleLifecycle(),
        requestRestart: (mode: ShutdownMode) => {
            restarts.modes.push(mode);
            return restarts.outcome();
        },
    };
    const app = buildApp(idleAppDeps(TOKEN, { lifecycle }), { license: testGateOpts({ http, guiDir: guiDir() }), updates });
    const kept = await app.request("/api/v1/license/key", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ key: "lk" }),
    });
    expect(kept.status).toBe(202);
    await settleActivation();
    return app;
}

const phaseSchema = z.looseObject({ apply: z.looseObject({ state: z.string() }) });
const failedSchema = z.looseObject({ apply: z.object({ state: z.literal("failed"), error: z.object({ message: z.string() }) }) });

/** The message of a failed apply. A body that is not a failed apply fails the test at the parse. */
function failureOf(body: unknown): string {
    return failedSchema.parse(body).apply.error.message;
}

/** Read the updates until the apply leaves its download and install phases, and give the last body. */
async function settledState(app: App): Promise<unknown> {
    let body: unknown = null;
    for (let read = 0; read < 500; read += 1) {
        body = await jsonBody(app.request("/api/v1/updates", { headers: AUTH }));
        if (!["downloading", "installing"].includes(phaseSchema.parse(body).apply.state)) return body;
        await Promise.sleep(10);
    }
    return body;
}

async function post(app: App, path: string): Promise<Response> {
    return app.request(path, { method: "POST", headers: AUTH });
}

async function guiIndex(app: App): Promise<string> {
    return (await app.request("/gui/", { headers: AUTH })).text();
}

function recordedBundle(): string | undefined {
    return readLicenseRecord()._unsafeUnwrap().bundle?.version;
}

const checked = new Date(START).toISOString();

describe("the update routes", () => {
    test("before the first check, GET answers the contract body", async () => {
        const app = await readyApp(updateNexus(), updateOpts(fakeRelease(scriptBinary(NEWER)), NEWER));

        const response = await app.request("/api/v1/updates", { headers: AUTH });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toStrictEqual({
            cli: { current: CURRENT, latest: null },
            bundle: { current: "1.2.3", latest: null },
            available: false,
            checkedAt: null,
            apply: { state: "idle", error: null },
        } satisfies UpdatesState);
    });

    test("each update route answers 401 with no credential", async () => {
        const app = await readyApp(updateNexus(), updateOpts(fakeRelease(scriptBinary(NEWER)), NEWER));

        expect((await app.request("/api/v1/updates")).status).toBe(401);
        expect((await app.request("/api/v1/updates/check", { method: "POST" })).status).toBe(401);
        expect((await app.request("/api/v1/updates/apply", { method: "POST" })).status).toBe(401);
    });

    test("POST /check reads the release and asks Nexus, and answers 200 with the result", async () => {
        const http = updateNexus({ bundleVersion: "v1.3.0" });
        const app = await readyApp(http, updateOpts(fakeRelease(scriptBinary(NEWER)), NEWER));
        const asked = http.count("/api/v1/license-key");

        const response = await post(app, "/api/v1/updates/check");

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toStrictEqual({
            cli: { current: CURRENT, latest: NEWER },
            bundle: { current: "1.2.3", latest: "1.3.0" },
            available: true,
            checkedAt: checked,
            apply: { state: "idle", error: null },
        } satisfies UpdatesState);
        expect(http.count("/api/v1/license-key")).toBe(asked + 1);
    });

    test("a request with the bearer token and no browser session starts no check", async () => {
        const reads = { count: 0 };
        const app = await readyApp(updateNexus(), updateOpts(fakeRelease(scriptBinary(NEWER)), NEWER, reads));

        await app.request("/api/v1/updates", { headers: AUTH });
        await settleActivation();

        expect(reads.count).toBe(0);
    });

    test("the first read of a browser session starts a check, and a later read gives its checkedAt", async () => {
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0" }), updateOpts(fakeRelease(scriptBinary(NEWER)), NEWER));
        const cookie = await signIn(app, TOKEN);
        const browser = { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" };

        expect((await app.request("/api/v1/updates", { headers: browser })).status).toBe(200);
        await settleActivation();

        expect(await jsonBody(app.request("/api/v1/updates", { headers: browser }))).toMatchObject({ checkedAt: checked, available: true });
    });
});

describe("the apply", () => {
    test("nothing to update: POST /apply answers 409 with the body, and downloads nothing", async () => {
        const http = updateNexus({ bundleVersion: "v1.2.3" });
        const release = fakeRelease(scriptBinary(NEWER));
        const app = await readyApp(http, updateOpts(release, CURRENT));
        await post(app, "/api/v1/updates/check");

        const response = await post(app, "/api/v1/updates/apply");

        expect(response.status).toBe(409);
        expect(await jsonBody(response)).toMatchObject({ available: false, apply: { state: "idle", error: null } });
        expect(release.urls).toEqual([]);
        expect(http.count("/api/v1/license-key/bundle")).toBe(0);
    });

    test("an update that runs: a second POST /apply answers 409, and the first apply continues", async () => {
        const bucket = Promise.withResolvers<undefined>();
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0", bucket: bucket.promise }), updateOpts(fakeRelease(scriptBinary(NEWER)), CURRENT));
        await post(app, "/api/v1/updates/check");

        const first = await post(app, "/api/v1/updates/apply");
        expect(first.status).toBe(202);
        expect(await jsonBody(first)).toMatchObject({ apply: { state: "downloading", error: null } });
        const second = await post(app, "/api/v1/updates/apply");
        expect(second.status).toBe(409);
        expect(await jsonBody(second)).toMatchObject({ apply: { state: "downloading", error: null } });

        bucket.resolve(undefined);
        expect(await settledState(app)).toMatchObject({ bundle: { current: "1.3.0" }, apply: { state: "idle", error: null } });
    });

    test("a bundle-only update serves the new index.html, keeps the old folder, and does not restart", async () => {
        const restarts = startedRestarts();
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0" }), updateOpts(fakeRelease(scriptBinary(NEWER)), CURRENT), restarts);
        await post(app, "/api/v1/updates/check");
        expect(await guiIndex(app)).toContain("the bundle v1.2.3");

        expect((await post(app, "/api/v1/updates/apply")).status).toBe(202);

        expect(await settledState(app)).toStrictEqual({
            cli: { current: CURRENT, latest: CURRENT },
            bundle: { current: "1.3.0", latest: "1.3.0" },
            available: false,
            checkedAt: checked,
            apply: { state: "idle", error: null },
        } satisfies UpdatesState);
        expect(await guiIndex(app)).toContain("the bundle v1.3.0");
        expect(readdirSync(guiDir()).toSorted()).toEqual(["v1.2.3", "v1.3.0"]);
        const oldAsset = await app.request("/gui/assets/index-old.js", { headers: AUTH });
        expect(oldAsset.status).toBe(200);
        expect(await oldAsset.text()).toBe(OLD_BUNDLE["assets/index-old.js"]);
        expect(recordedBundle()).toBe("v1.3.0");
        expect(restarts.modes).toEqual([]);
    });

    test("a CLI and bundle update installs the release, keeps .prev, and restarts in the mode drain", async () => {
        const restarts = startedRestarts();
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0" }), updateOpts(fakeRelease(scriptBinary(NEWER)), NEWER), restarts);
        await post(app, "/api/v1/updates/check");

        await post(app, "/api/v1/updates/apply");

        expect(await settledState(app)).toMatchObject({ apply: { state: "restarting", error: null } });
        expect(restarts.modes).toEqual(["drain"]);
        expect(readFileSync(binary(), "utf8")).toBe(scriptBinary(NEWER));
        expect(readFileSync(`${binary()}.prev`, "utf8")).toBe(scriptBinary(CURRENT));
        expect(recordedBundle()).toBe("v1.3.0");
    });

    test("a failed CLI download changes no binary, no served bundle, and no record, and no new bundle folder stays", async () => {
        const restarts = startedRestarts();
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0" }), updateOpts(fakeRelease(scriptBinary(NEWER), 500), NEWER), restarts);
        await post(app, "/api/v1/updates/check");

        await post(app, "/api/v1/updates/apply");

        const settled = await settledState(app);
        expect(settled).toMatchObject({ bundle: { current: "1.2.3" } });
        expect(failureOf(settled)).toContain("500");
        expect(readdirSync(join(base, "bin"))).toEqual(["inflexa"]);
        expect(readFileSync(binary(), "utf8")).toBe(scriptBinary(CURRENT));
        expect(readdirSync(guiDir())).toEqual(["v1.2.3"]);
        expect(recordedBundle()).toBe("v1.2.3");
        expect(await guiIndex(app)).toContain("the bundle v1.2.3");
        expect(restarts.modes).toEqual([]);
    });

    test("a successor that does not start puts back the old binary, and the served bundle stays", async () => {
        const restarts: Restarts = { modes: [], outcome: () => err({ type: "io_failed", op: "spawn", cause: new Error("spawn ENOENT") }) };
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0" }), updateOpts(fakeRelease(scriptBinary(NEWER)), NEWER), restarts);
        await post(app, "/api/v1/updates/check");

        await post(app, "/api/v1/updates/apply");

        expect(await settledState(app)).toMatchObject({
            bundle: { current: "1.2.3" },
            apply: {
                state: "failed",
                error: { message: "The server could not start its successor (Error: spawn ENOENT). Inflexa put back the binary that ran before." },
            },
        });
        expect(restarts.modes).toEqual(["drain"]);
        expect(readFileSync(binary(), "utf8")).toBe(scriptBinary(CURRENT));
        expect(readdirSync(guiDir())).toEqual(["v1.2.3"]);
        expect(recordedBundle()).toBe("v1.2.3");
    });

    test("a bundle with a wrong digest changes nothing, and the state gives the message of the integrity check", async () => {
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0", sha256: "0".repeat(64) }), updateOpts(fakeRelease(scriptBinary(NEWER)), CURRENT));
        await post(app, "/api/v1/updates/check");

        await post(app, "/api/v1/updates/apply");

        const settled = await settledState(app);
        expect(settled).toMatchObject({ bundle: { current: "1.2.3" } });
        expect(failureOf(settled)).toContain("SHA-256");
        expect(readdirSync(guiDir())).toEqual(["v1.2.3"]);
        expect(recordedBundle()).toBe("v1.2.3");
    });

    test("a failed apply lets a new apply start", async () => {
        const app = await readyApp(updateNexus({ bundleVersion: "v1.3.0", sha256: "0".repeat(64) }), updateOpts(fakeRelease(scriptBinary(NEWER)), CURRENT));
        await post(app, "/api/v1/updates/check");
        await post(app, "/api/v1/updates/apply");
        expect(await settledState(app)).toMatchObject({ apply: { state: "failed" } });

        expect((await post(app, "/api/v1/updates/apply")).status).toBe(202);
    });
});
