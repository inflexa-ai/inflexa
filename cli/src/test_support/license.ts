import { rmSync } from "node:fs";
import { join } from "node:path";

import { err, ok, type Result } from "neverthrow";

import { env } from "../lib/env.ts";
import type { DeleteSignInError, LicenseGateOpts, SignInOpts, StartedDeviceFlow, TokenOutcome } from "../modules/license/gate.ts";
import { installId, writeLicenseRecord } from "../modules/license/store.ts";

/** The origin of the fake Nexus. */
export const TEST_NEXUS_URL = "https://nexus.test";

/** The origin of the fake bucket that holds the bundle archives. */
export const TEST_BUCKET_URL = "https://bucket.test";

/** The CLI version that the fake gate sends. */
export const TEST_CLI_VERSION = "1.4.0";

/** One request that the fake HTTP got. */
export type RecordedRequest = {
    readonly url: URL;
    readonly headers: Headers;
    readonly redirect: RequestRedirect | undefined;
};

/** A fake `fetch` for Nexus and the bucket, with the requests that it got. */
export type FakeHttp = {
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
    readonly requests: RecordedRequest[];
    /** The paths of the requests to the fake Nexus, in order. */
    nexusPaths(): string[];
    /** The count of the requests to `path` of the fake Nexus. */
    count(path: string): number;
};

/** A fake `fetch` that records each request and answers it with `answer`. A rejection of `answer` is a network failure. */
export function fakeHttp(answer: (url: URL, init: RequestInit) => Response | Promise<Response>): FakeHttp {
    const requests: RecordedRequest[] = [];
    const nexusPaths = (): string[] => requests.filter((r) => r.url.origin === TEST_NEXUS_URL).map((r) => r.url.pathname);
    return {
        requests,
        fetch: async (url, init) => {
            const parsed = new URL(url);
            requests.push({ url: parsed, headers: new Headers(init.headers), redirect: init.redirect });
            return answer(parsed, init);
        },
        nexusPaths,
        count: (path) => nexusPaths().filter((p) => p === path).length,
    };
}

/** A JSON response. */
export function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A gzip tar archive of `files`, and the SHA-256 that Nexus gives for it. */
export async function fixtureArchive(files: Record<string, string>): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly sha256: string }> {
    const bytes = await new Bun.Archive(files, { compress: "gzip" }).bytes();
    return { bytes, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

/** A timer that runs only when a test calls `tick`. */
export type ManualTimer = {
    readonly every: LicenseGateOpts["every"];
    /** The interval of each timer that the code started. */
    intervals(): number[];
    /** Run the function of each timer that runs, and settle when each run settles. */
    tick(): Promise<void>;
};

export function manualTimer(): ManualTimer {
    const timers: { ms: number; fn: () => Promise<void>; stopped: boolean }[] = [];
    return {
        every: (ms, fn) => {
            const timer = { ms, fn, stopped: false };
            timers.push(timer);
            return () => {
                timer.stopped = true;
            };
        },
        intervals: () => timers.map((t) => t.ms),
        tick: async () => {
            await Promise.all(timers.filter((timer) => !timer.stopped).map((timer) => timer.fn()));
        },
    };
}

/** A sign-in that the test controls, with the count of each call. */
export type FakeSignIn = SignInOpts & {
    tokenCalls(): number;
    flowCalls(): number;
    deleteCalls(): number;
};

/**
 * A sign-in that gives `token`, starts `flow`, and deletes with `remove`. The default has no stored sign-in, no device
 * flow, a delete that succeeds and touches no file, and no email.
 */
export function fakeSignIn(
    token: () => TokenOutcome = () => ({ kind: "none", notice: null }),
    flow: () => Result<StartedDeviceFlow, string> | Promise<Result<StartedDeviceFlow, string>> = () => err("This test has no device flow."),
    remove: () => Result<void, DeleteSignInError> | Promise<Result<void, DeleteSignInError>> = () => ok(undefined),
): FakeSignIn {
    let tokenCalls = 0;
    let flowCalls = 0;
    let deleteCalls = 0;
    return {
        accessToken: () => {
            tokenCalls += 1;
            return Promise.resolve(token());
        },
        startDeviceFlow: () => {
            flowCalls += 1;
            return Promise.resolve(flow());
        },
        deleteSignIn: () => {
            deleteCalls += 1;
            return Promise.resolve(remove());
        },
        tokenCalls: () => tokenCalls,
        flowCalls: () => flowCalls,
        deleteCalls: () => deleteCalls,
        email: () => null,
    };
}

/** The {@link LicenseGateOpts} of a test: the fake HTTP for Nexus and the bucket, the real files of the sandbox, and no real timer. */
export function testGateOpts(opts: {
    readonly http: FakeHttp;
    readonly guiDir: string;
    readonly now?: () => number;
    readonly signIn?: SignInOpts;
    readonly every?: LicenseGateOpts["every"];
    readonly cliVersion?: string;
    /** `null` is a build with no Nexus URL. */
    readonly baseUrl?: string | null;
    readonly maxBytes?: number;
}): LicenseGateOpts {
    return {
        now: opts.now ?? Date.now,
        nexus: {
            fetch: opts.http.fetch,
            baseUrl: opts.baseUrl === null ? undefined : (opts.baseUrl ?? TEST_NEXUS_URL),
            installId,
            cliVersion: opts.cliVersion ?? TEST_CLI_VERSION,
            timeoutMs: 5_000,
        },
        bundle: {
            fetch: opts.http.fetch,
            guiDir: opts.guiDir,
            maxBytes: opts.maxBytes ?? 1024 * 1024,
            maxExtractedBytes: 512 * 1024 * 1024,
            timeoutMs: 5_000,
        },
        signIn: opts.signIn ?? fakeSignIn(),
        every: opts.every ?? manualTimer().every,
    };
}

/** Delete the license files of the sandbox data root: the key, the install ID, and the record. */
export function removeLicenseFiles(): void {
    for (const path of [env.licenseKeyPath, env.installIdPath, env.licenseRecordPath]) rmSync(path, { force: true });
}

/** The {@link LicenseGateOpts} of an app test that does not test the GUI: Nexus never answers, and the sign-in is absent. */
export function offlineGateOpts(): LicenseGateOpts {
    return testGateOpts({ http: fakeHttp(() => json({ code: 503, message: "This test has no Nexus." }, 503)), guiDir: env.guiDir });
}

/**
 * Wait until the microtasks that a request left behind ran. A route starts an activation with `void gate.activate()`,
 * thus the test has no promise of it. An activation with a fake Nexus and no bundle download does no I/O but the sync
 * reads and writes of the license files, and a macrotask runs only after the microtask queue is empty. Thus such an
 * activation has settled when this wait ends. An activation that downloads a bundle does I/O and does not settle here.
 */
export function settleActivation(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

/** Extract the archive of `files` as the installed bundle `version` in `guiDir`, and record it for this CLI version. */
export async function seedInstalledBundle(guiDir: string, version: string, files: Record<string, string>): Promise<void> {
    await new Bun.Archive(files).extract(join(guiDir, version));
    const written = writeLicenseRecord({ confirmedAt: new Date().toISOString(), bundle: { version, cliVersion: TEST_CLI_VERSION } });
    if (written.isErr()) throw new Error("seedInstalledBundle: the license record was not written", { cause: written.error });
}

/**
 * A Nexus that answers each license question with `license` and offers the bundle `v1.2.3` of `archive`, and a bucket
 * that serves the archive. The default licenses each credential.
 */
export function bundleNexus(
    archive: { readonly bytes: Uint8Array<ArrayBuffer>; readonly sha256: string },
    license: () => Response = () => json({ licensed: true }),
): FakeHttp {
    return fakeHttp((url) => {
        if (url.origin === TEST_BUCKET_URL) return new Response(archive.bytes);
        if (url.pathname.endsWith("/bundle")) return json({ version: "v1.2.3", sha256: archive.sha256, url: `${TEST_BUCKET_URL}/v1.2.3.tar.gz` });
        return license();
    });
}
