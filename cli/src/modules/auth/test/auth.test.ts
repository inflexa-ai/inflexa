import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
    audienceInvalidReason,
    describeAuthError,
    isExpiring,
    pollForToken,
    requestDeviceCode,
    revokeRefreshToken,
    resolveAuth0ConfigFrom,
    tokenWireToStoredAuth,
    type AuthError,
    type StoredAuth,
} from "../auth.ts";
import { currentUserEmail, currentUserSubject, decodeIdTokenClaims } from "../whoami.ts";
import { env } from "../../../lib/env.ts";
import { refreshHoldingLock } from "../../../test_support/auth0_child.ts";
import { fakeFetch, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";

/** A JWT whose payload segment encodes `payloadJson`; header + signature are placeholders. */
function jwtWithPayload(payloadJson: string): string {
    return `header.${Buffer.from(payloadJson).toString("base64url")}.signature`;
}

function storedAuth(overrides: Partial<StoredAuth> = {}): StoredAuth {
    return {
        accessToken: "access",
        refreshToken: "refresh",
        idToken: "id",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        ...overrides,
    };
}

describe("describeAuthError", () => {
    const errors: AuthError[] = [
        { type: "missing_config", missingVars: ["INFLEXA_AUTH0_DOMAIN"] },
        { type: "invalid_audience", variable: "INFLEXA_AUTH0_AUDIENCE", reason: "not_a_uri", valuePrefix: "abcdefghijkl…" },
        { type: "invalid_audience", variable: "INFLEXA_AUTH0_AUDIENCE", reason: "management_api", valuePrefix: "https://dev-…" },
        { type: "not_authenticated" },
        { type: "device_code_request_failed", detail: "boom" },
        { type: "token_poll_failed", detail: "nope" },
        { type: "authorization_expired" },
        { type: "authorization_denied" },
        { type: "refresh_failed", detail: "stale" },
        { type: "refresh_rejected", detail: "invalid_grant" },
        { type: "revoke_failed", detail: "denied" },
        { type: "token_read_failed", cause: new Error("read failed") },
        { type: "token_write_failed", cause: new Error("write failed") },
    ];

    test("returns a non-empty message for every variant", () => {
        for (const error of errors) {
            expect(describeAuthError(error).length).toBeGreaterThan(0);
        }
    });

    test("interpolates the variant's own detail into the message", () => {
        expect(describeAuthError({ type: "missing_config", missingVars: ["INFLEXA_AUTH0_DOMAIN"] })).toContain("INFLEXA_AUTH0_DOMAIN");
        expect(describeAuthError({ type: "device_code_request_failed", detail: "boom" })).toContain("boom");
        expect(describeAuthError({ type: "token_read_failed", cause: new Error("read failed") })).toContain("read failed");
    });

    test("points a non-URI audience back at the pasted value", () => {
        const message = describeAuthError({ type: "invalid_audience", variable: "INFLEXA_AUTH0_AUDIENCE", reason: "not_a_uri", valuePrefix: "abcdefghijkl…" });
        expect(message).toContain("INFLEXA_AUTH0_AUDIENCE");
        expect(message).toContain("abcdefghijkl…");
    });

    test("explains why the Management API cannot be the audience", () => {
        const message = describeAuthError({
            type: "invalid_audience",
            variable: "INFLEXA_AUTH0_AUDIENCE",
            reason: "management_api",
            valuePrefix: "https://dev-…",
        });
        expect(message).toContain("Management API");
        expect(message.toLowerCase()).toContain("refresh token");
    });
});

describe("audienceInvalidReason", () => {
    // Scheme-less base64url text (no `:`, so not a URI). Fabricated, not a credential from the repo.
    const schemeless = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";

    test("accepts the product API identifier for any domain", () => {
        expect(audienceInvalidReason("https://api.inflexa.ai", "dev-tenant.us.auth0.com")).toBeNull();
    });

    test("accepts a non-https URN scheme", () => {
        expect(audienceInvalidReason("urn:inflexa:api", "dev-tenant.us.auth0.com")).toBeNull();
    });

    test("rejects a scheme-less blob as not_a_uri", () => {
        expect(audienceInvalidReason(schemeless, "dev-tenant.us.auth0.com")).toBe("not_a_uri");
    });

    test("rejects the Auth0 Management API for the configured domain", () => {
        expect(audienceInvalidReason("https://dev-tenant.us.auth0.com/api/v2/", "dev-tenant.us.auth0.com")).toBe("management_api");
    });

    test("accepts a third-party API whose path merely contains /api/v2/ on another host", () => {
        expect(audienceInvalidReason("https://other-host.example.com/api/v2/", "dev-tenant.us.auth0.com")).toBeNull();
    });
});

describe("resolveAuth0ConfigFrom", () => {
    test("reports missing vars before checking audience validity", () => {
        const error = resolveAuth0ConfigFrom(undefined, "client", undefined)._unsafeUnwrapErr();
        expect(error).toEqual({ type: "missing_config", missingVars: ["INFLEXA_AUTH0_DOMAIN", "INFLEXA_AUTH0_AUDIENCE"] });
    });

    test("rejects a present-but-invalid audience without leaking the full value", () => {
        // A scheme-less secret in the audience slot: exactly the paste this guard exists to catch.
        const secret = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
        const error = resolveAuth0ConfigFrom("dev-tenant.us.auth0.com", "client", secret)._unsafeUnwrapErr();
        if (error.type !== "invalid_audience") throw new Error(`expected invalid_audience, got ${error.type}`);
        expect(error.reason).toBe("not_a_uri");
        expect(error.variable).toBe("INFLEXA_AUTH0_AUDIENCE");
        expect(error.valuePrefix).toBe(secret.slice(0, 12) + "…");
        // The full secret must never survive into the error object or its rendered message.
        expect(error.valuePrefix).not.toContain(secret);
        expect(describeAuthError(error)).not.toContain(secret);
    });

    test("resolves the config when all three values are present and the audience is valid", () => {
        const config = resolveAuth0ConfigFrom("dev-tenant.us.auth0.com", "client", "https://api.inflexa.ai")._unsafeUnwrap();
        expect(config).toEqual({ domain: "dev-tenant.us.auth0.com", clientId: "client", audience: "https://api.inflexa.ai" });
    });
});

describe("decodeIdTokenClaims", () => {
    test("decodes the displayed claims from the payload segment", () => {
        const token = jwtWithPayload(JSON.stringify({ sub: "auth0|1", email: "a@b.com", name: "Ann" }));
        expect(decodeIdTokenClaims(token)).toEqual({ sub: "auth0|1", email: "a@b.com", name: "Ann" });
    });

    test("strips unknown claims, keeping only sub/email/name", () => {
        const token = jwtWithPayload(JSON.stringify({ email: "a@b.com", role: "admin" }));
        expect(decodeIdTokenClaims(token)).toEqual({ email: "a@b.com" });
    });

    test("keeps an https picture", () => {
        const token = jwtWithPayload(JSON.stringify({ email: "a@b.com", picture: "https://cdn.example/a.png" }));
        expect(decodeIdTokenClaims(token)).toEqual({ email: "a@b.com", picture: "https://cdn.example/a.png" });
    });

    test("a bad picture drops only the picture: the email stays, and the claims still decode", () => {
        for (const picture of [
            "javascript:alert(1)",
            "http://x/a.png",
            "//cdn.example/a.png",
            "not a url",
            "",
            42,
            null,
            { url: "https://cdn.example/a.png" },
        ]) {
            const claims = decodeIdTokenClaims(jwtWithPayload(JSON.stringify({ sub: "auth0|1", email: "a@b.com", picture })));
            expect({ picture, claims }).toEqual({ picture, claims: { sub: "auth0|1", email: "a@b.com" } });
            expect(claims?.picture).toBeUndefined();
        }
    });

    test("returns null when there is no payload segment", () => {
        expect(decodeIdTokenClaims("no-dots-here")).toBeNull();
    });

    test("returns null when the payload is not valid JSON", () => {
        expect(decodeIdTokenClaims(jwtWithPayload("{not json"))).toBeNull();
    });

    test("returns null when the payload is not an object", () => {
        expect(decodeIdTokenClaims(jwtWithPayload(JSON.stringify("just-a-string")))).toBeNull();
    });
});

describe("isExpiring", () => {
    test("false when the access token has well over the safety buffer left", () => {
        expect(isExpiring(storedAuth({ expiresAt: new Date(Date.now() + 3_600_000).toISOString() }))).toBe(false);
    });

    test("true when within the 60s buffer", () => {
        expect(isExpiring(storedAuth({ expiresAt: new Date(Date.now() + 30_000).toISOString() }))).toBe(true);
    });

    test("true when already expired", () => {
        expect(isExpiring(storedAuth({ expiresAt: new Date(Date.now() - 1_000).toISOString() }))).toBe(true);
    });
});

describe("tokenWireToStoredAuth", () => {
    test("builds the stored shape from a complete first-login response", () => {
        const before = Date.now();
        const stored = tokenWireToStoredAuth({ access_token: "AT", refresh_token: "RT", id_token: "IT", expires_in: 3600 }, null)._unsafeUnwrap();
        const after = Date.now();
        expect(stored.accessToken).toBe("AT");
        expect(stored.refreshToken).toBe("RT");
        expect(stored.idToken).toBe("IT");
        const expiresMs = new Date(stored.expiresAt).getTime();
        expect(expiresMs).toBeGreaterThanOrEqual(before + 3600 * 1000);
        expect(expiresMs).toBeLessThanOrEqual(after + 3600 * 1000);
    });

    test("fills the rotated refresh token and id_token from the previous auth when the refresh response omits them", () => {
        const previous = storedAuth({ refreshToken: "OLD_RT", idToken: "OLD_IT" });
        const stored = tokenWireToStoredAuth({ access_token: "NEW_AT", expires_in: 3600 }, previous)._unsafeUnwrap();
        expect(stored.accessToken).toBe("NEW_AT");
        expect(stored.refreshToken).toBe("OLD_RT");
        expect(stored.idToken).toBe("OLD_IT");
    });

    test("errors when a required field (access_token) is missing", () => {
        tokenWireToStoredAuth({ refresh_token: "RT", id_token: "IT", expires_in: 3600 }, null).match(
            () => {
                throw new Error("expected an error for the missing access_token");
            },
            (msg) => expect(msg).toContain("missing required fields"),
        );
    });

    test("errors when no refresh token is available from the response or the previous auth", () => {
        tokenWireToStoredAuth({ access_token: "AT", id_token: "IT", expires_in: 3600 }, null).match(
            () => {
                throw new Error("expected an error for the missing refresh token");
            },
            (msg) => expect(msg).toContain("no refresh token"),
        );
    });
});

describe("currentUserEmail and currentUserSubject", () => {
    /** Put a session on disk where `loadAuth` reads it, inside the sandbox of the test preload. */
    function writeStoredSession(auth: StoredAuth): void {
        mkdirSync(dirname(env.authPath), { recursive: true });
        writeFileSync(env.authPath, JSON.stringify(auth));
    }

    // The suite shares one process, thus a file that survives a failing case would make a later
    // read of the identity see a session that the later case never asked for.
    afterEach(() => rmSync(env.authPath, { force: true }));

    test("gives null with no stored session", () => {
        expect(currentUserEmail()).toBeNull();
    });

    test("gives the email claim of the stored token", () => {
        writeStoredSession(storedAuth({ idToken: jwtWithPayload(JSON.stringify({ sub: "auth0|1", email: "ada@example.com" })) }));
        expect(currentUserEmail()).toBe("ada@example.com");
    });

    test("gives the subject of the stored token, and null when it is absent or empty", () => {
        writeStoredSession(storedAuth({ idToken: jwtWithPayload(JSON.stringify({ sub: "auth0|1", email: "ada@example.com" })) }));
        expect(currentUserSubject()).toBe("auth0|1");
        writeStoredSession(storedAuth({ idToken: jwtWithPayload(JSON.stringify({ email: "ada@example.com" })) }));
        expect(currentUserSubject()).toBeNull();
        writeStoredSession(storedAuth({ idToken: jwtWithPayload(JSON.stringify({ sub: "" })) }));
        expect(currentUserSubject()).toBeNull();
    });

    test("gives null when the token carries no email claim", () => {
        writeStoredSession(storedAuth({ idToken: jwtWithPayload(JSON.stringify({ sub: "auth0|1", name: "Ada" })) }));
        expect(currentUserEmail()).toBeNull();
    });

    test("gives null when the token does not decode", () => {
        writeStoredSession(storedAuth({ idToken: "no-dots-here" }));
        expect(currentUserEmail()).toBeNull();
    });

    // An empty name identifies nobody, thus it must read as an absence and never as a sender.
    test("gives null when the email claim is empty", () => {
        writeStoredSession(storedAuth({ idToken: jwtWithPayload(JSON.stringify({ email: "" })) }));
        expect(currentUserEmail()).toBeNull();
    });

    // One error channel carries each failure of `loadAuth`, thus this case covers the unreadable
    // file and the refused schema together.
    test("gives null when the schema refuses the stored file", () => {
        mkdirSync(dirname(env.authPath), { recursive: true });
        writeFileSync(env.authPath, "{ not json");
        expect(currentUserEmail()).toBeNull();
    });
});

describe("the calls to Auth0", () => {
    const CONFIG = { domain: "tenant.auth0.test", clientId: "client-1", audience: "https://api.inflexa.ai" };

    /** Answer each Auth0 call with `answer`, and keep the URL, the form, and the redirect mode of each call. */
    function auth0(answer: () => Promise<Response>): { url: string; form: URLSearchParams; redirect: RequestRedirect | undefined }[] {
        const calls: { url: string; form: URLSearchParams; redirect: RequestRedirect | undefined }[] = [];
        replaceProperty(
            globalThis,
            "fetch",
            fakeFetch(async (input, init) => {
                calls.push({
                    url: fetchInputUrl(input),
                    form: new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : undefined),
                    redirect: init?.redirect,
                });
                return answer();
            }),
        );
        return calls;
    }

    test("the scope names the license: the device-code request holds read:license in `scope`", async () => {
        const calls = auth0(() =>
            Promise.resolve(
                Response.json({
                    device_code: "dc",
                    user_code: "ABCD",
                    verification_uri_complete: "https://tenant.auth0.test/activate?user_code=ABCD",
                    expires_in: 900,
                    interval: 5,
                }),
            ),
        );
        const device = await requestDeviceCode(CONFIG);
        expect(device._unsafeUnwrap().userCode).toBe("ABCD");
        expect(calls.map((c) => c.url)).toEqual(["https://tenant.auth0.test/oauth/device/code"]);
        expect(calls[0]?.form.get("scope")?.split(" ")).toEqual(["openid", "profile", "email", "offline_access", "read:license"]);
    });

    test("no call to Auth0 follows a redirect: a redirect would post the token to an origin that the request did not name", async () => {
        const calls = auth0(() => Promise.resolve(new Response(null, { status: 200 })));
        expect((await refreshHoldingLock(CONFIG, storedAuth()))._unsafeUnwrapErr()).toMatchObject({ type: "refresh_failed" });
        expect((await revokeRefreshToken(CONFIG, "RT1")).isOk()).toBe(true);
        expect(calls.map((c) => c.redirect)).toEqual(["error", "error"]);
    });

    test("a refresh that Auth0 refuses with 400, 401, or 403 is refresh_rejected", async () => {
        for (const status of [400, 401, 403]) {
            auth0(() => Promise.resolve(Response.json({ error: "invalid_grant", error_description: "Unknown or invalid refresh token." }, { status })));
            const error = (await refreshHoldingLock(CONFIG, storedAuth()))._unsafeUnwrapErr();
            expect(error).toEqual({ type: "refresh_rejected", detail: "Unknown or invalid refresh token." });
        }
    });

    test("a refresh that gets 429 or a 5xx stays refresh_failed: it is temporary, not a verdict on the grant", async () => {
        for (const status of [429, 500, 503]) {
            auth0(() => Promise.resolve(Response.json({ error: "temporarily_unavailable" }, { status })));
            expect({ status, error: (await refreshHoldingLock(CONFIG, storedAuth()))._unsafeUnwrapErr() }).toEqual({
                status,
                error: { type: "refresh_failed", detail: "temporarily_unavailable" },
            });
        }
    });

    test("a refresh that does not reach Auth0, or gets a body that does not parse, is refresh_failed", async () => {
        auth0(() => Promise.reject(new TypeError("fetch failed")));
        expect((await refreshHoldingLock(CONFIG, storedAuth()))._unsafeUnwrapErr()).toMatchObject({ type: "refresh_failed" });
        auth0(() => Promise.resolve(new Response("<html>bad gateway</html>", { status: 400 })));
        expect((await refreshHoldingLock(CONFIG, storedAuth()))._unsafeUnwrapErr()).toEqual({
            type: "refresh_failed",
            detail: "unexpected response (HTTP 400)",
        });
    });
});

describe("bounded Auth0 answers", () => {
    const CONFIG = { domain: "tenant.auth0.test", clientId: "client-1", audience: "https://api.inflexa.ai" };
    const MAX_BYTES = 64 * 1024;
    /** A text that each answer below carries, so that a test can find any part of a body in a detail. */
    const MARK = "BODY-MARK-";

    afterEach(() => rmSync(env.authPath, { force: true }));

    function answerWith(answer: () => Response): void {
        replaceProperty(
            globalThis,
            "fetch",
            fakeFetch(() => Promise.resolve(answer())),
        );
    }

    /** A token answer whose JSON text is exactly `bytes` long: a valid answer with a padding field. */
    function tokenAnswerOf(bytes: number): string {
        const head = JSON.stringify({ access_token: "AT2", refresh_token: "RT2", expires_in: 3600, padding: "" });
        return head.replace('"padding":""', `"padding":"${MARK.repeat(bytes).slice(0, bytes - head.length)}"`);
    }

    /**
     * A body that sends `chunk` on each read and does not end. Past 1 MiB, far past the bound, it errors: a read with no
     * bound then fails the assertion, and does not grow the memory of the test process without end.
     */
    function endless(chunk: string): ReadableStream<Uint8Array> {
        const bytes = new TextEncoder().encode(chunk);
        let sent = 0;
        return new ReadableStream({
            pull: (controller) => {
                if (sent > 1024 * 1024) return controller.error(new Error("the fake body passed 1 MiB"));
                sent += bytes.byteLength;
                controller.enqueue(bytes);
            },
        });
    }

    function writeStoredSession(): string {
        mkdirSync(dirname(env.authPath), { recursive: true });
        const text = JSON.stringify(storedAuth({ refreshToken: "RT1" }));
        writeFileSync(env.authPath, text);
        return text;
    }

    test("a token answer of exactly 64 KiB is read whole, and the refresh succeeds", async () => {
        writeStoredSession();
        const body = tokenAnswerOf(MAX_BYTES);
        expect(Buffer.byteLength(body)).toBe(MAX_BYTES);
        answerWith(() => new Response(body, { headers: { "content-type": "application/json" } }));

        const next = (await refreshHoldingLock(CONFIG, storedAuth({ refreshToken: "RT1" })))._unsafeUnwrap();

        expect(next).toMatchObject({ accessToken: "AT2", refreshToken: "RT2" });
    });

    test("a token answer one byte past 64 KiB is refresh_failed, with no part of the body, and auth.json does not change", async () => {
        const before = writeStoredSession();
        answerWith(() => new Response(tokenAnswerOf(MAX_BYTES + 1), { headers: { "content-type": "application/json" } }));

        const error = (await refreshHoldingLock(CONFIG, storedAuth({ refreshToken: "RT1" })))._unsafeUnwrapErr();

        expect(error).toEqual({ type: "refresh_failed", detail: "the answer of Auth0 is larger than 64.0 KiB (HTTP 200)" });
        expect(readFileSync(env.authPath, "utf8")).toBe(before);
    });

    test("a token answer with no end stops at the bound: refresh_failed with no part of the body", async () => {
        const before = writeStoredSession();
        answerWith(() => new Response(endless(MARK.repeat(100)), { status: 502 }));

        const error = (await refreshHoldingLock(CONFIG, storedAuth({ refreshToken: "RT1" })))._unsafeUnwrapErr();

        expect(error).toEqual({ type: "refresh_failed", detail: "the answer of Auth0 is larger than 64.0 KiB (HTTP 502)" });
        expect(readFileSync(env.authPath, "utf8")).toBe(before);
    });

    test("a token answer whose body stalls ends at the request timeout: refresh_failed with no part of the body", async () => {
        const before = writeStoredSession();
        // The clock of the request: the timeout of 15 s becomes 50 ms, so that the test does not wait 15 s.
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        replaceProperty(AbortSignal, "timeout", () => timeout(50));
        const stalled = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode(`{"error":"${MARK}`)) });
        answerWith(() => new Response(stalled, { status: 200 }));

        const error = (await refreshHoldingLock(CONFIG, storedAuth({ refreshToken: "RT1" })))._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "refresh_failed" });
        expect(error.type === "refresh_failed" && error.detail).toStartWith("TimeoutError");
        expect(JSON.stringify(error)).not.toContain(MARK);
        expect(readFileSync(env.authPath, "utf8")).toBe(before);
    });

    test("a device-code answer that does not parse gives the HTTP status, and no part of the body", async () => {
        answerWith(() => new Response(`<html>${MARK}</html>`, { status: 200 }));
        expect((await requestDeviceCode(CONFIG))._unsafeUnwrapErr()).toEqual({ type: "device_code_request_failed", detail: "unexpected response (HTTP 200)" });
        answerWith(() => new Response(`<html>${MARK}</html>`, { status: 502 }));
        expect((await requestDeviceCode(CONFIG))._unsafeUnwrapErr()).toEqual({ type: "device_code_request_failed", detail: "HTTP 502" });
    });

    test("a revocation that fails gives the error_description of Auth0, else the HTTP status, and no raw body", async () => {
        answerWith(() => new Response(`<html>${MARK}</html>`, { status: 503 }));
        expect((await revokeRefreshToken(CONFIG, "RT1"))._unsafeUnwrapErr()).toEqual({ type: "revoke_failed", detail: "HTTP 503" });
        answerWith(() => Response.json({ error: "invalid_request", error_description: "Missing token." }, { status: 400 }));
        expect((await revokeRefreshToken(CONFIG, "RT1"))._unsafeUnwrapErr()).toEqual({ type: "revoke_failed", detail: "Missing token." });
    });

    test("a token poll counts an answer past the bound as one transient failure, and the login still succeeds", async () => {
        replaceProperty(Promise, "sleep", () => Promise.resolve());
        let polls = 0;
        answerWith(() =>
            polls++ === 0
                ? new Response(endless(MARK.repeat(100)), { status: 200 })
                : Response.json({ access_token: "AT", refresh_token: "RT", id_token: "IT", expires_in: 3600 }),
        );
        const device = { deviceCode: "dc", userCode: "ABCD", verificationUriComplete: "https://tenant.auth0.test/activate", expiresIn: 900, interval: 1 };

        const auth = (await pollForToken(CONFIG, device))._unsafeUnwrap();

        expect(auth).toMatchObject({ accessToken: "AT", refreshToken: "RT" });
        expect(polls).toBe(2);
    });

    test("a token poll ends after five answers past the bound in a row: token_poll_failed with the detail of the bound", async () => {
        replaceProperty(Promise, "sleep", () => Promise.resolve());
        let polls = 0;
        answerWith(() => {
            polls++;
            return new Response(endless(MARK.repeat(100)), { status: 200 });
        });
        const device = { deviceCode: "dc", userCode: "ABCD", verificationUriComplete: "https://tenant.auth0.test/activate", expiresIn: 900, interval: 1 };

        const error = (await pollForToken(CONFIG, device))._unsafeUnwrapErr();

        expect(error).toEqual({ type: "token_poll_failed", detail: "the answer of Auth0 is larger than 64.0 KiB (HTTP 200)" });
        expect(polls).toBe(5);
    });

    test("a device code answer rejects untrusted verification URLs and returns normalized values", async () => {
        for (const bad of [
            "https://other.example/activate?user_code=ABCD",
            "http://tenant.auth0.test/activate?user_code=ABCD",
            "https://tenant.auth0.test:8443/activate?user_code=ABCD",
            "https://user:pass@tenant.auth0.test/activate?user_code=ABCD",
        ]) {
            answerWith(() =>
                Response.json({
                    device_code: "dc",
                    user_code: "ABCD",
                    verification_uri_complete: bad,
                    expires_in: 900,
                    interval: 5,
                }),
            );
            expect((await requestDeviceCode(CONFIG))._unsafeUnwrapErr().type).toBe("device_code_request_failed");
        }
        answerWith(() =>
            Response.json({
                device_code: "dc",
                user_code: "AB\u001b[2KCD",
                verification_uri_complete: "https://tenant.auth0.test/activate\u001b[2K?user_code=ABCD",
                expires_in: 900,
                interval: 5,
            }),
        );
        const device = (await requestDeviceCode(CONFIG))._unsafeUnwrap();
        expect(device.userCode).toBe("AB[2KCD");
        expect(device.verificationUriComplete).not.toContain("\u001b");

        answerWith(() => Response.json({ error: "invalid_request", error_description: "bad\u001b[2K request" }, { status: 400 }));
        const errResult = (await requestDeviceCode(CONFIG))._unsafeUnwrapErr();
        expect(errResult).toEqual({ type: "device_code_request_failed", detail: "bad[2K request" });
    });

    test("saveAuth uses a fresh private temp file and deleteAuth sweeps stale temp files", async () => {
        const { chmodSync, existsSync, statSync, utimesSync } = await import("node:fs");
        const { env } = await import("../../../lib/env.ts");
        const { deleteAuth, saveAuth, withRefreshLock } = await import("../auth.ts");
        const staleTmp = env.authPath + ".tmp";
        const staleLoginTmp = env.authPath + ".login.01900000-0000-7000-8000-000000000000.tmp";
        const freshLoginTmp = env.authPath + ".login.01900000-0000-7000-8000-000000000001.tmp";
        const freshRefreshTmp = env.authPath + ".refresh.01900000-0000-7000-8000-000000000002.tmp";
        const oldTime = new Date(Date.now() - 60_000);
        mkdirSync(dirname(env.authPath), { recursive: true });
        writeFileSync(staleTmp, "stale", { mode: 0o644 });
        chmodSync(staleTmp, 0o644);
        utimesSync(staleTmp, oldTime, oldTime);
        writeFileSync(staleLoginTmp, "stale-login", { mode: 0o600 });
        utimesSync(staleLoginTmp, oldTime, oldTime);
        writeFileSync(freshLoginTmp, "fresh-login", { mode: 0o600 });
        writeFileSync(freshRefreshTmp, "fresh-refresh", { mode: 0o600 });
        try {
            saveAuth(storedAuth())._unsafeUnwrap();
            expect(statSync(env.authPath).mode & 0o777).toBe(0o600);
            expect(existsSync(staleTmp)).toBe(false);
            expect(existsSync(staleLoginTmp)).toBe(false);
            expect(existsSync(freshLoginTmp)).toBe(true);
            expect(existsSync(freshRefreshTmp)).toBe(true);
            // Without a verified held lock, even a young refresh temp file stays.
            deleteAuth({ record: "stale-lock" })._unsafeUnwrap();
            expect(existsSync(env.authPath)).toBe(false);
            expect(existsSync(freshRefreshTmp)).toBe(true);
            // With the real held lock, the refresh temp file goes while the young login temp file stays.
            (await withRefreshLock((lock) => Promise.resolve(deleteAuth(lock))))._unsafeUnwrap()._unsafeUnwrap();
            expect(existsSync(freshRefreshTmp)).toBe(false);
            expect(existsSync(freshLoginTmp)).toBe(true);
        } finally {
            rmSync(staleTmp, { force: true });
            rmSync(staleLoginTmp, { force: true });
            rmSync(freshLoginTmp, { force: true });
            rmSync(freshRefreshTmp, { force: true });
            rmSync(env.authPath, { force: true });
        }
    });

    test("deleteAuth reports token_write_failed when a stale temp file cannot be deleted", async () => {
        const { chmodSync, existsSync, utimesSync } = await import("node:fs");
        const { env } = await import("../../../lib/env.ts");
        const { deleteAuth } = await import("../auth.ts");
        const dir = dirname(env.authPath);
        const staleTmp = `${env.authPath}.login.01900000-0000-7000-8000-000000000099.tmp`;
        const oldTime = new Date(Date.now() - 60_000);
        mkdirSync(dir, { recursive: true });
        writeFileSync(staleTmp, "locked", { mode: 0o600 });
        utimesSync(staleTmp, oldTime, oldTime);
        chmodSync(dir, 0o555);
        try {
            const result = deleteAuth();
            if (process.getuid?.() !== 0) {
                expect(result._unsafeUnwrapErr().type).toBe("token_write_failed");
                expect(existsSync(staleTmp)).toBe(true);
            }
        } finally {
            chmodSync(dir, 0o755);
            rmSync(staleTmp, { force: true });
        }
    });

    test("sweepAuthTempFiles reports a read error from holdsRefreshLock instead of swallowing it", async () => {
        const { chmodSync, existsSync } = await import("node:fs");
        const { env } = await import("../../../lib/env.ts");
        const { sweepAuthTempFiles } = await import("../auth.ts");
        const lockPath = `${env.authPath}.lock`;
        const refreshTmp = `${env.authPath}.refresh.01900000-0000-7000-8000-000000000098.tmp`;
        mkdirSync(dirname(env.authPath), { recursive: true });
        mkdirSync(lockPath, { recursive: true });
        writeFileSync(refreshTmp, "fresh-refresh", { mode: 0o600 });
        try {
            const result = sweepAuthTempFiles({ record: "held" });
            expect(result._unsafeUnwrapErr().type).toBe("token_write_failed");
            expect(existsSync(refreshTmp)).toBe(true);
        } finally {
            chmodSync(dirname(env.authPath), 0o755);
            rmSync(lockPath, { recursive: true, force: true });
            rmSync(refreshTmp, { force: true });
        }
    });
});
