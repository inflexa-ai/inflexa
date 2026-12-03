import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { err } from "neverthrow";

import { env } from "../../../lib/env.ts";
import { fakeHttp, json, removeLicenseFiles, TEST_NEXUS_URL, type FakeHttp } from "../../../test_support/license.ts";
import { stringContaining } from "../../../test_support/matchers.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { checkLicense, isSecureOrigin, requestBundle, type LicenseCredential, type NexusOpts } from "../nexus.ts";
import { installId } from "../store.ts";

afterEach(removeLicenseFiles);

const TOKEN: LicenseCredential = { kind: "token", token: "at-123" };
const KEY: LicenseCredential = { kind: "key", key: "lk_live_abc" };

function opts(http: FakeHttp, overrides: Partial<NexusOpts> = {}): NexusOpts {
    return { fetch: http.fetch, baseUrl: TEST_NEXUS_URL, installId, cliVersion: "1.4.0", timeoutMs: 5_000, ...overrides };
}

describe("the headers of a license call", () => {
    test("the first call makes the install ID: two calls send the one UUID that install-id holds", async () => {
        expect(existsSync(env.installIdPath)).toBe(false);
        const http = fakeHttp(() => json({ licensed: true }));
        await awaitOk(checkLicense(TOKEN, opts(http)));
        await awaitOk(checkLicense(KEY, opts(http)));
        const stored = readFileSync(env.installIdPath, "utf8").trim();
        expect(http.requests.map((r) => r.headers.get("X-Inflexa-Install-ID"))).toEqual([stored, stored]);
    });

    test("the CLI version header: the CLI 1.4.0 sends `X-Inflexa-CLI-Version: 1.4.0`", async () => {
        const http = fakeHttp(() => json({ licensed: true }));
        await awaitOk(checkLicense(TOKEN, opts(http)));
        expect(http.requests[0]?.headers.get("X-Inflexa-CLI-Version")).toBe("1.4.0");
    });

    test("the default CLI version is the package version with no v prefix", async () => {
        const { DEFAULT_NEXUS_OPTS } = await import("../nexus.ts");
        const pkg = await import("../../../../package.json");
        expect(DEFAULT_NEXUS_OPTS.cliVersion).toBe(pkg.version);
        expect(DEFAULT_NEXUS_OPTS.cliVersion.startsWith("v")).toBe(false);
    });

    test("a token goes to /api/v1/me/license as a Bearer token, with no key header", async () => {
        const http = fakeHttp(() => json({ licensed: true }));
        await awaitOk(checkLicense(TOKEN, opts(http)));
        const request = http.requests[0];
        expect(request?.url.href).toBe(`${TEST_NEXUS_URL}/api/v1/me/license`);
        expect(request?.headers.get("Authorization")).toBe("Bearer at-123");
        expect(request?.headers.has("X-Inflexa-License-Key")).toBe(false);
    });

    test("a key goes to /api/v1/license-key in X-Inflexa-License-Key, with no Authorization header", async () => {
        const http = fakeHttp(() => json({ licensed: true }));
        await awaitOk(checkLicense(KEY, opts(http)));
        const request = http.requests[0];
        expect(request?.url.href).toBe(`${TEST_NEXUS_URL}/api/v1/license-key`);
        expect(request?.headers.get("X-Inflexa-License-Key")).toBe("lk_live_abc");
        expect(request?.headers.has("Authorization")).toBe(false);
    });

    test("each license call and each bundle-route call refuses a redirect: the credential never reaches the second server", async () => {
        let reached = 0;
        const target = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => {
                reached += 1;
                return Response.json({ licensed: true, version: "v1.0.0", sha256: "a".repeat(64), url: "https://bucket.test/b" });
            },
        });
        const redirecting = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => Response.redirect(new URL(new URL(request.url).pathname, target.url).href, 302),
        });
        try {
            const real = opts(
                fakeHttp(() => json({})),
                { baseUrl: redirecting.url.origin, fetch: (url, init) => fetch(url, init) },
            );
            const answers = [
                await awaitOk(checkLicense(TOKEN, real)),
                await awaitOk(checkLicense(KEY, real)),
                await awaitOk(requestBundle(TOKEN, real)),
                await awaitOk(requestBundle(KEY, real)),
            ];
            for (const answer of answers) {
                expect(answer.kind).toBe("no_answer");
                expect(answer.kind === "no_answer" ? answer.detail : "").toStartWith("Nexus did not answer: TypeError: UnexpectedRedirect");
            }
            expect(reached).toBe(0);
        } finally {
            await Promise.all([redirecting.stop(true), target.stop(true)]);
        }
    });

    test("the bundle route of each credential has no query", async () => {
        const http = fakeHttp(() => json({ version: "v1.0.0", sha256: "a".repeat(64), url: "https://bucket.test/b.tar.gz" }));
        await awaitOk(requestBundle(TOKEN, opts(http)));
        await awaitOk(requestBundle(KEY, opts(http)));
        expect(http.requests.map((r) => r.url.href)).toEqual([`${TEST_NEXUS_URL}/api/v1/me/license/bundle`, `${TEST_NEXUS_URL}/api/v1/license-key/bundle`]);
    });
});

describe("the answer of the license route", () => {
    test("a licensed user: 200 with licensed true is `licensed`", async () => {
        expect(await awaitOk(checkLicense(TOKEN, opts(fakeHttp(() => json({ licensed: true })))))).toEqual({ kind: "licensed" });
    });

    test("a user with no seat: 200 with licensed false is `unlicensed`", async () => {
        expect(await awaitOk(checkLicense(TOKEN, opts(fakeHttp(() => json({ licensed: false })))))).toEqual({ kind: "unlicensed" });
    });

    test("401 is `refused`", async () => {
        expect(await awaitOk(checkLicense(KEY, opts(fakeHttp(() => json({ code: 401, message: "no" }, 401)))))).toEqual({ kind: "refused" });
    });

    test("401 with a body larger than 64 KiB is still `refused`: the status decides it before the size", async () => {
        const page = "x".repeat(70 * 1024);
        for (const credential of [KEY, TOKEN]) {
            expect(await awaitOk(checkLicense(credential, opts(fakeHttp(() => new Response(page, { status: 401 })))))).toEqual({ kind: "refused" });
        }
    });

    test("Nexus does not answer: 503, 500, 429, and 404 are each `no_answer` with the status, for a token and for a key", async () => {
        for (const credential of [TOKEN, KEY]) {
            for (const status of [503, 500, 429, 404]) {
                const answer = await awaitOk(
                    checkLicense(credential, opts(fakeHttp(() => json({ code: status, error: "x_reason", message: "detail" }, status)))),
                );
                expect(answer).toEqual({ kind: "no_answer", detail: `Nexus answered HTTP ${status} x_reason: detail` });
            }
        }
    });

    test("403 for a token (a sign-in with no read:license) is `refused`", async () => {
        const answer = await awaitOk(
            checkLicense(TOKEN, opts(fakeHttp(() => json({ code: 403, error: "insufficient_scope", message: "No read:license." }, 403)))),
        );
        expect(answer).toEqual({ kind: "refused" });
    });

    test("403 for a key is `no_answer`, because it names no fault of the key", async () => {
        const answer = await awaitOk(checkLicense(KEY, opts(fakeHttp(() => json({ code: 403, error: "forbidden", message: "No." }, 403)))));
        expect(answer).toEqual({ kind: "no_answer", detail: "Nexus answered HTTP 403 forbidden: No." });
    });

    test("a body one byte larger than 64 KiB is `no_answer`, and the server does not parse it", async () => {
        const frame = JSON.stringify({ licensed: true, pad: "" });
        const large = JSON.stringify({ licensed: true, pad: "x".repeat(64 * 1024 + 1 - frame.length) });
        expect(large.length).toBe(64 * 1024 + 1);
        const answer = await awaitOk(checkLicense(TOKEN, opts(fakeHttp(() => new Response(large)))));
        expect(answer).toEqual({ kind: "no_answer", detail: "Nexus answered HTTP 200 with a body larger than 65536 bytes" });
    });

    test("a body of exactly 64 KiB is read and parsed", async () => {
        const frame = JSON.stringify({ licensed: true, pad: "" });
        const exact = JSON.stringify({ licensed: true, pad: "x".repeat(64 * 1024 - frame.length) });
        expect(exact.length).toBe(64 * 1024);
        expect(await awaitOk(checkLicense(TOKEN, opts(fakeHttp(() => new Response(exact)))))).toEqual({ kind: "licensed" });
    });

    test("a network failure is `no_answer`", async () => {
        const answer = await awaitOk(checkLicense(TOKEN, opts(fakeHttp(() => Promise.reject(new TypeError("fetch failed"))))));
        expect(answer).toEqual({ kind: "no_answer", detail: "Nexus did not answer: TypeError: fetch failed" });
    });

    test("a timeout is `no_answer`", async () => {
        const http = fakeHttp(
            (_url, init) =>
                new Promise<Response>((_resolve, reject) => {
                    init.signal?.addEventListener("abort", () => reject(new Error("aborted", { cause: init.signal?.reason })));
                }),
        );
        const answer = await awaitOk(checkLicense(TOKEN, opts(http, { timeoutMs: 10 })));
        expect(answer.kind).toBe("no_answer");
    });

    test("a body that does not parse is `no_answer`", async () => {
        for (const body of ["<html>proxy</html>", '{"licensed": "yes"}', "{}"]) {
            const answer = await awaitOk(checkLicense(TOKEN, opts(fakeHttp(() => new Response(body)))));
            expect(answer).toEqual({ kind: "no_answer", detail: "Nexus gave a license answer that does not parse." });
        }
    });
});

describe("the answer of the bundle route", () => {
    test("200 with a bundle body is the offer", async () => {
        const offer = { version: "v1.2.3", sha256: "b".repeat(64), url: "https://bucket.test/v1.2.3.tar.gz" };
        expect(await awaitOk(requestBundle(KEY, opts(fakeHttp(() => json(offer)))))).toEqual({ kind: "offer", offer });
    });

    test("403 license_required is `unlicensed`", async () => {
        const http = fakeHttp(() => json({ code: 403, error: "license_required", message: "No seat." }, 403));
        expect(await awaitOk(requestBundle(TOKEN, opts(http)))).toEqual({ kind: "unlicensed" });
    });

    test("a 403 with a different reason is `no_answer`", async () => {
        const http = fakeHttp(() => json({ code: 403, error: "download_limit", message: "Too many." }, 403));
        expect(await awaitOk(requestBundle(TOKEN, opts(http)))).toEqual({ kind: "no_answer", detail: "Nexus answered HTTP 403 download_limit: Too many." });
    });

    test("401 is `refused`, and a body that does not parse is `no_answer`", async () => {
        expect(await awaitOk(requestBundle(KEY, opts(fakeHttp(() => new Response("", { status: 401 })))))).toEqual({ kind: "refused" });
        expect(await awaitOk(requestBundle(KEY, opts(fakeHttp(() => json({ version: "v1.0.0" })))))).toEqual({
            kind: "no_answer",
            detail: "Nexus gave a bundle answer that does not parse.",
        });
    });
});

describe("isSecureOrigin", () => {
    test("accepts https, and http on a loopback host", () => {
        for (const url of [
            "https://api.inflexa.ai",
            "https://api.inflexa.ai/",
            "https://api.example:8443",
            "http://127.0.0.1:8080",
            "http://localhost:8080",
            "http://[::1]:8080",
        ]) {
            expect({ url, secure: isSecureOrigin(url) }).toEqual({ url, secure: true });
        }
    });

    test("refuses http on a different host, another scheme, a path, a query, a fragment, and text that is not a URL", () => {
        for (const url of [
            "https://api.example:8443/x",
            "https://api.inflexa.ai/api/v1",
            "https://api.inflexa.ai/?a=1",
            "https://api.inflexa.ai/#f",
            "http://localhost:8080/api",
            "http://api.example",
            "http://127.0.0.2",
            "http://localhost.example",
            "file:///x",
            "ftp://api.example",
            "javascript:alert(1)",
            "",
            "api.inflexa.ai",
        ]) {
            expect({ url, secure: isSecureOrigin(url) }).toEqual({ url, secure: false });
        }
    });
});

describe("the setup of a call", () => {
    test("a base URL that is not secure is setup_failed that names INFLEXA_API_ORIGIN, and sends no request", async () => {
        for (const baseUrl of ["http://api.example", "file:///x"]) {
            const http = fakeHttp(() => json({ licensed: true }));
            expect((await checkLicense(KEY, opts(http, { baseUrl })))._unsafeUnwrapErr()).toMatchObject({
                type: "setup_failed",
                message: stringContaining("INFLEXA_API_ORIGIN"),
            });
            expect((await requestBundle(TOKEN, opts(http, { baseUrl })))._unsafeUnwrapErr().type).toBe("setup_failed");
            expect(http.requests).toEqual([]);
        }
    });

    test("a loopback http base URL of a dev stack sends the request", async () => {
        const http = fakeHttp(() => json({ licensed: true }));
        expect(await awaitOk(checkLicense(KEY, opts(http, { baseUrl: "http://127.0.0.1:8080" })))).toEqual({ kind: "licensed" });
        expect(http.requests.map((r) => r.url.href)).toEqual(["http://127.0.0.1:8080/api/v1/license-key"]);
    });

    test("a dev run with no Nexus URL: the error names INFLEXA_API_ORIGIN, and the server sends no request", async () => {
        for (const baseUrl of [undefined, "", "not a url"]) {
            const http = fakeHttp(() => json({ licensed: true }));
            const error = (await checkLicense(TOKEN, opts(http, { baseUrl })))._unsafeUnwrapErr();
            expect(error.type).toBe("setup_failed");
            expect(error.message).toContain("INFLEXA_API_ORIGIN");
            expect((await requestBundle(TOKEN, opts(http, { baseUrl })))._unsafeUnwrapErr().message).toContain("INFLEXA_API_ORIGIN");
            expect(http.requests).toEqual([]);
        }
    });

    test("an install ID that the server cannot keep is setup_failed, with no request", async () => {
        const http = fakeHttp(() => json({ licensed: true }));
        const error = (await checkLicense(TOKEN, opts(http, { installId: () => err({ cause: new Error("EACCES: read-only") }) })))._unsafeUnwrapErr();
        expect(error).toEqual({ type: "setup_failed", message: "The server cannot keep the install ID: Error: EACCES: read-only" });
        expect(http.requests).toEqual([]);
    });
});
