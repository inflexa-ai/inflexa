import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { env } from "../../../lib/env.ts";
import {
    AUTH0_CHILD_TEST_TIMEOUT_MS,
    childAuthPath,
    refreshHoldingLock,
    runAuth0Child,
    TEST_AUTH0_CONFIG,
    writeAuthFile,
} from "../../../test_support/auth0_child.ts";
import { fakeFetch, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { getValidAccessToken, loadAuth, type StoredAuth } from "../auth.ts";

const HOUR_MS = 3_600_000;

afterEach(() => rmSync(env.authPath, { force: true }));

function stored(refreshToken: string, expiresInMs: number): StoredAuth {
    return { accessToken: "AT-old", refreshToken, idToken: "IT", expiresAt: new Date(Date.now() + expiresInMs).toISOString() };
}

const storedSchema = z.object({ accessToken: z.string(), refreshToken: z.string(), idToken: z.string(), expiresAt: z.string() });

function readAuthFile(path: string = env.authPath): z.infer<typeof storedSchema> {
    return JSON.parseResult(readFileSync(path, "utf8"), storedSchema)._unsafeUnwrap();
}

/** A fake Auth0 token endpoint: it answers each request with the next body of `answers`, and keeps the refresh token that each request sent. */
function auth0(answers: readonly (() => Response)[]): { sent: (string | null)[]; urls: string[] } {
    const sent: (string | null)[] = [];
    const urls: string[] = [];
    replaceProperty(
        globalThis,
        "fetch",
        fakeFetch((input, init) => {
            urls.push(fetchInputUrl(input));
            const form = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
            expect(form.get("grant_type")).toBe("refresh_token");
            sent.push(form.get("refresh_token"));
            const answer = answers[sent.length - 1];
            if (answer === undefined) return Promise.reject(new Error(`Auth0 got the unexpected request ${sent.length}`));
            return Promise.resolve(answer());
        }),
    );
    return { sent, urls };
}

function rotated(accessToken: string, refreshToken: string): () => Response {
    return () => Response.json({ access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 });
}

describe("refreshAccessToken keeps the rotated refresh token", () => {
    test("a refresh whose answer holds a new refresh_token writes it to auth.json, and the request sent the old token", async () => {
        writeAuthFile(env.authPath, stored("RT1", 30_000));
        const calls = auth0([rotated("AT2", "RT2")]);

        const next = await awaitOk(refreshHoldingLock(TEST_AUTH0_CONFIG, stored("RT1", 30_000)));

        expect(calls.urls).toEqual(["https://tenant.auth0.test/oauth/token"]);
        expect(calls.sent).toEqual(["RT1"]);
        expect(next.refreshToken).toBe("RT2");
        expect(readAuthFile()).toMatchObject({ accessToken: "AT2", refreshToken: "RT2", idToken: "IT" });
    });

    test("two refreshes in a row: the second sends the token that the first saved (RT1 to RT2 to RT3)", async () => {
        writeAuthFile(env.authPath, stored("RT1", 30_000));
        const calls = auth0([rotated("AT2", "RT2"), rotated("AT3", "RT3")]);

        await awaitOk(refreshHoldingLock(TEST_AUTH0_CONFIG, await awaitOk(loadAuth())));
        await awaitOk(refreshHoldingLock(TEST_AUTH0_CONFIG, await awaitOk(loadAuth())));

        expect(calls.sent).toEqual(["RT1", "RT2"]);
        expect(readAuthFile()).toMatchObject({ accessToken: "AT3", refreshToken: "RT3" });
    });

    test("a refresh answer with no refresh_token keeps the old refresh token in auth.json", async () => {
        writeAuthFile(env.authPath, stored("RT1", 30_000));
        const calls = auth0([() => Response.json({ access_token: "AT2", expires_in: 3600 })]);

        await awaitOk(refreshHoldingLock(TEST_AUTH0_CONFIG, await awaitOk(loadAuth())));

        expect(calls.sent).toEqual(["RT1"]);
        expect(readAuthFile()).toMatchObject({ accessToken: "AT2", refreshToken: "RT1", idToken: "IT" });
    });

    test("a refresh that Auth0 refuses (invalid_grant for a rotated token) leaves auth.json unchanged and gives refresh_rejected", async () => {
        writeAuthFile(env.authPath, stored("RT1", 30_000));
        const before = readFileSync(env.authPath, "utf8");
        auth0([() => Response.json({ error: "invalid_grant", error_description: "Unknown or invalid refresh token." }, { status: 400 })]);

        const error = (await refreshHoldingLock(TEST_AUTH0_CONFIG, await awaitOk(loadAuth())))._unsafeUnwrapErr();

        expect(error).toEqual({ type: "refresh_rejected", detail: "Unknown or invalid refresh token." });
        expect(readFileSync(env.authPath, "utf8")).toBe(before);
    });
});

describe("getValidAccessToken", () => {
    test("a fresh token that a different process wrote to auth.json is used, with no refresh request", async () => {
        writeAuthFile(env.authPath, { ...stored("RT2", HOUR_MS), accessToken: "AT-from-other-process" });
        const calls = auth0([]);

        expect(await awaitOk(getValidAccessToken())).toBe("AT-from-other-process");
        expect(calls.sent).toEqual([]);
    });

    test(
        "an expiring stored token refreshes and leaves the rotated token on disk, then the next call sends no refresh",
        async () => {
            // `getValidAccessToken` reads the Auth0 values from `bakedEnv`, which this test process cannot set, thus a
            // child process with the values in its environment makes the call (valid_token_child.ts).
            const home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-refresh-")));
            try {
                const authPath = childAuthPath(home);
                writeAuthFile(authPath, stored("RT1", 30_000));

                const first = await validTokenInChild(home);
                expect(first).toEqual({ outcome: { token: "AT-next" }, sent: ["RT1"] });
                expect(readAuthFile(authPath)).toMatchObject({ accessToken: "AT-next", refreshToken: "RT-next", idToken: "IT" });

                const second = await validTokenInChild(home);
                expect(second).toEqual({ outcome: { token: "AT-next" }, sent: [] });
                expect(readAuthFile(authPath).refreshToken).toBe("RT-next");
            } finally {
                rmSync(home, { recursive: true, force: true });
            }
        },
        AUTH0_CHILD_TEST_TIMEOUT_MS,
    );
});

const childSchema = z.object({
    outcome: z.union([z.object({ token: z.string() }), z.object({ error: z.string() })]),
    sent: z.array(z.string().nullable()),
});

async function validTokenInChild(home: string): Promise<z.infer<typeof childSchema>> {
    const stdout = await runAuth0Child(join(import.meta.dir, "valid_token_child.ts"), [], home);
    return JSON.parseResult(stdout, childSchema)._unsafeUnwrap();
}
