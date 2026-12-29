import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import "../../../extensions/index.ts"; // installs Response.prototype.jsonWith, which resolveModelId + checkModelAccess use
import { env } from "../../../lib/env.ts";
import { fakeFetch, respondWith, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { requestedModel } from "../../../test_support/request_body.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import {
    __resetModelCacheForTest,
    checkModelAccess,
    COUNT_TOKENS_ERROR_MAX_BYTES,
    byRecencyThenId,
    conventionalDefaultModel,
    listModelCandidates,
    modelMatchesProvider,
    rankModelCandidates,
    readApiKey,
    readTextOnlyModels,
    releaseTimeOf,
    resolveModelId,
    type ModelCandidate,
} from "../models.ts";
import { present } from "../../../lib/present.ts";

describe("modelMatchesProvider", () => {
    test("a resolved id whose family matches the configured provider agrees (provider→family, case-insensitive)", () => {
        expect(modelMatchesProvider("anthropic", "claude-sonnet-4-5")).toBe(true);
        expect(modelMatchesProvider("anthropic", "My-Claude-3.5")).toBe(true);
        expect(modelMatchesProvider("openai", "gpt-4o")).toBe(true);
        expect(modelMatchesProvider("google", "gemini-2.5-pro")).toBe(true);
        expect(modelMatchesProvider("qwen", "qwen-72b")).toBe(true);
    });

    test("a family from a different provider is a mismatch (the old Claude check degenerates from this)", () => {
        expect(modelMatchesProvider("anthropic", "gpt-4o")).toBe(false);
        expect(modelMatchesProvider("openai", "claude-sonnet-4-5")).toBe(false);
    });

    test("a provider absent from the table matches nothing — never derives an identity, just reports mismatch", () => {
        expect(modelMatchesProvider("deepseek", "some-alias-v2")).toBe(false);
        expect(modelMatchesProvider("deepseek", "deepseek-r1")).toBe(false);
    });
});

describe("conventionalDefaultModel", () => {
    test("known slugs resolve their pre-fill default; slugs without a convention resolve none", () => {
        expect(conventionalDefaultModel("anthropic")).toBe("claude-sonnet-5");
        expect(conventionalDefaultModel("openai")).toBe("gpt-5");
        expect(conventionalDefaultModel("google")).toBe("gemini-2.5-pro");
        // qwen is in the family table but carries no convention; unknown slugs get no guess at all.
        expect(conventionalDefaultModel("qwen")).toBeNull();
        expect(conventionalDefaultModel("deepseek")).toBeNull();
    });

    test("the direction ban is untouched: a default id never resolves a provider identity", () => {
        // The lookup is provider→model only; feeding a model id where a slug belongs matches nothing.
        expect(conventionalDefaultModel("claude-sonnet-5")).toBeNull();
    });
});

describe("rankModelCandidates", () => {
    test("family preference holds regardless of serving order: claude > gpt > gemini > qwen", () => {
        expect(rankModelCandidates([{ id: "gpt-4o" }, { id: "claude-sonnet" }, { id: "gemini-pro" }])[0]).toBe("claude-sonnet");
        expect(rankModelCandidates([{ id: "gemini-pro" }, { id: "gpt-4o" }])[0]).toBe("gpt-4o");
        expect(rankModelCandidates([{ id: "qwen-72b" }, { id: "gemini-pro" }])[0]).toBe("gemini-pro");
    });

    test("family match is case-insensitive and by substring", () => {
        expect(rankModelCandidates([{ id: "My-Claude-3.5" }])[0]).toBe("My-Claude-3.5");
    });

    test("recency outranks serving position within the matched family", () => {
        expect(
            rankModelCandidates([
                { id: "claude-old", created: 100 },
                { id: "claude-new", created: 200 },
            ]),
        ).toEqual(["claude-new", "claude-old"]);
    });

    test("the same set in any serving order yields the identical ranked sequence (total order)", () => {
        const set: ModelCandidate[] = [
            { id: "claude-a", created: 300 },
            { id: "claude-b", created: 200 },
            { id: "claude-c", created: 100 },
        ];
        const forward = rankModelCandidates(set);
        const shuffled = rankModelCandidates([present(set[2]), present(set[0]), present(set[1])]);
        expect(forward).toEqual(["claude-a", "claude-b", "claude-c"]);
        expect(shuffled).toEqual(forward);
    });

    test("a missing `created` sorts oldest — after every dated sibling", () => {
        expect(rankModelCandidates([{ id: "claude-dated", created: 100 }, { id: "claude-undated" }])).toEqual(["claude-dated", "claude-undated"]);
    });

    test("ties on `created` (or both missing) break by id ascending, never as the primary sort", () => {
        expect(
            rankModelCandidates([
                { id: "claude-b", created: 100 },
                { id: "claude-a", created: 100 },
            ]),
        ).toEqual(["claude-a", "claude-b"]);
        expect(rankModelCandidates([{ id: "claude-z" }, { id: "claude-a" }])).toEqual(["claude-a", "claude-z"]);
    });

    test("no family match → the whole list, recency-sorted (not raw serving order, not byte order)", () => {
        expect(
            rankModelCandidates([
                { id: "llama-3", created: 100 },
                { id: "mistral-7b", created: 200 },
            ]),
        ).toEqual(["mistral-7b", "llama-3"]);
    });

    test("does not mutate the caller's array", () => {
        const input: ModelCandidate[] = [
            { id: "llama-b", created: 100 },
            { id: "llama-a", created: 200 },
        ];
        rankModelCandidates(input);
        expect(input.map((m) => m.id)).toEqual(["llama-b", "llama-a"]);
    });
});

describe("releaseTimeOf", () => {
    const SEPT_21_2026 = Date.UTC(2026, 8, 21) / 1000;

    test("reads `created_at` as RFC 3339 and `created` as unix seconds", () => {
        expect(releaseTimeOf({ created_at: "2026-09-21T00:00:00Z" })).toBe(SEPT_21_2026);
        expect(releaseTimeOf({ created: 1_760_000_000 })).toBe(1_760_000_000);
    });

    test("`created_at` wins over `created`, and `created` is read when `created_at` gives no date", () => {
        expect(releaseTimeOf({ created_at: "2026-09-21T00:00:00Z", created: 1_760_000_000 })).toBe(SEPT_21_2026);
        expect(releaseTimeOf({ created_at: "1970-01-01T00:00:00Z", created: 1_760_000_000 })).toBe(1_760_000_000);
        expect(releaseTimeOf({ created_at: "not a date", created: 1_760_000_000 })).toBe(1_760_000_000);
    });

    test("the epoch and a time before it give no date", () => {
        expect(releaseTimeOf({ created_at: "1970-01-01T00:00:00Z" })).toBeUndefined();
        expect(releaseTimeOf({ created: 0 })).toBeUndefined();
        expect(releaseTimeOf({ created_at: "1969-12-31T23:59:59Z" })).toBeUndefined();
        expect(releaseTimeOf({ created: -5 })).toBeUndefined();
    });

    test("an invalid string, a value of another type, and an absent field give no date", () => {
        expect(releaseTimeOf({ created_at: "not a date" })).toBeUndefined();
        expect(releaseTimeOf({ created_at: "" })).toBeUndefined();
        expect(releaseTimeOf({ created: "1760000000" })).toBeUndefined();
        expect(releaseTimeOf({ created_at: 1_760_000_000 })).toBeUndefined();
        expect(releaseTimeOf({ created: null, created_at: null })).toBeUndefined();
        expect(releaseTimeOf({ created: Number.NaN })).toBeUndefined();
        expect(releaseTimeOf({ created: Number.POSITIVE_INFINITY })).toBeUndefined();
        expect(releaseTimeOf({})).toBeUndefined();
    });

    test("a created_at that is no RFC 3339 date-time with a valid calendar date gives no date, and `created` is read", () => {
        for (const created_at of ["0", "2026-02-30T00:00:00Z", "2025-02-29T00:00:00Z", "2026-09-21"]) {
            expect(releaseTimeOf({ created_at })).toBeUndefined();
            expect(releaseTimeOf({ created_at, created: 1_760_000_000 })).toBe(1_760_000_000);
        }
    });

    test("a created_at with a fraction and an offset gives a date", () => {
        expect(releaseTimeOf({ created_at: "2026-09-21T00:00:00.123+02:00" })).toBe(SEPT_21_2026 - 7200 + 0.123);
    });

    test("a finite time that a JavaScript Date cannot represent gives no date, so toISOString cannot throw", () => {
        expect(releaseTimeOf({ created: 1e15 })).toBeUndefined();
        expect(releaseTimeOf({ created: Number.MAX_VALUE })).toBeUndefined();
        expect(releaseTimeOf({ created_at: "+275760-09-13T00:00:00.001Z" })).toBeUndefined();
        expect(releaseTimeOf({ created: 8.64e12 })).toBe(8.64e12);
        expect(() => new Date(8.64e12 * 1000).toISOString()).not.toThrow();
    });
});

describe("byRecencyThenId", () => {
    test("orders newest first, an undated entry last, and breaks a tie by id ascending", () => {
        const sorted = [{ id: "b" }, { id: "a", created: 100 }, { id: "c", created: 200 }, { id: "d", created: 100 }].sort(byRecencyThenId);
        expect(sorted.map((m) => m.id)).toEqual(["c", "a", "d", "b"]);
    });
});

describe("listModelCandidates", () => {
    const realFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    test("reads `created_at` and `created` of the /models answer, and an entry with a date of an unknown shape costs that date only", async () => {
        globalThis.fetch = fakeFetch(
            respondWith(
                JSON.stringify({
                    data: [
                        { id: "claude-new", created_at: "2026-09-21T00:00:00Z" },
                        { id: "claude-mid", created: 1_760_000_000 },
                        { id: "claude-epoch", created_at: "1970-01-01T00:00:00Z" },
                        { id: "claude-odd", created_at: { when: "yesterday" }, created: "soon" },
                    ],
                }),
            ),
        );
        const candidates = (await listModelCandidates("sk-test"))._unsafeUnwrap();
        expect(candidates).toEqual([
            { id: "claude-new", created: Date.UTC(2026, 8, 21) / 1000 },
            { id: "claude-mid", created: 1_760_000_000 },
            { id: "claude-epoch", created: undefined },
            { id: "claude-odd", created: undefined },
        ]);
        expect(rankModelCandidates(candidates)).toEqual(["claude-new", "claude-mid", "claude-epoch", "claude-odd"]);
    });

    test("drops each id that is not printable ASCII, and keeps a clean id as it was listed (scenario: A listed model id that is not printable is dropped)", async () => {
        globalThis.fetch = fakeFetch(
            respondWith(
                JSON.stringify({
                    data: [{ id: "claude-\u001b[2Jnew" }, { id: "claude-\u202eodd" }, { id: "claude-caf\u00e9" }, { id: "claude-sonnet-4-5" }],
                }),
            ),
        );
        expect((await listModelCandidates("sk-test"))._unsafeUnwrap()).toEqual([{ id: "claude-sonnet-4-5", created: undefined }]);
    });

    test("a listing with no printable id is no_models", async () => {
        globalThis.fetch = fakeFetch(respondWith(JSON.stringify({ data: [{ id: "claude-\u009b31m" }] })));
        expect((await listModelCandidates("sk-test"))._unsafeUnwrapErr()).toEqual({ type: "no_models" });
    });
});

describe("readTextOnlyModels", () => {
    const realFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    test("names only a model whose stated input has no image, and asks the proxy with the client key", async () => {
        const asked: string[] = [];
        globalThis.fetch = fakeFetch((url, init) => {
            asked.push(`${new URL(fetchInputUrl(url)).pathname} ${new Headers(init?.headers).get("authorization") ?? "no key"}`);
            return Promise.resolve(
                Response.json({
                    models: [
                        { name: "models/gpt-6.2-sol", supportedInputModalities: ["text", "image"] },
                        { name: "models/text-model", supportedInputModalities: ["text"] },
                        { name: "models/model-of-unknown-input" },
                    ],
                }),
            );
        });

        expect([...(await readTextOnlyModels("sk-test"))]).toEqual(["text-model"]);
        expect(asked).toEqual(["/v1beta/models Bearer sk-test"]);
    });

    test("a proxy that gives no list names no model, thus each model gets the picture", async () => {
        globalThis.fetch = fakeFetch(() => Promise.reject(new Error("refused")));
        expect((await readTextOnlyModels("sk-test")).size).toBe(0);
        globalThis.fetch = fakeFetch(() => Promise.resolve(new Response("not found", { status: 404 })));
        expect((await readTextOnlyModels("sk-test")).size).toBe(0);
    });
});

// `checkModelAccess` bounds the credential check to the proxy's unbilled count_tokens route; its three
// verdicts are all EXPECTED outcomes, so the tests assert the returned union member, never a throw.
describe("checkModelAccess", () => {
    const realFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    function stubOnce(impl: (url: string, init?: RequestInit) => Promise<Response> | Response): void {
        globalThis.fetch = fakeFetch(async (url, init) => impl(fetchInputUrl(url), init));
    }

    function notFoundBody(modelId: string): Response {
        return new Response(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `model: ${modelId}` } }), { status: 404 });
    }

    test("a 200 → served", async () => {
        stubOnce(() => new Response("{}", { status: 200 }));
        expect(await checkModelAccess("sk-test", "claude-x")).toBe("served");
    });

    test("a 404 carrying not_found_error → not_found (the credential definitively cannot serve it)", async () => {
        stubOnce((_url, init) => notFoundBody(requestedModel(init)));
        expect(await checkModelAccess("sk-test", "claude-x")).toBe("not_found");
    });

    test("a 404 whose body is not the not_found_error shape → inconclusive (a fork that never routes count_tokens 404s everything)", async () => {
        stubOnce(() => new Response("Not Found", { status: 404 }));
        expect(await checkModelAccess("sk-test", "claude-x")).toBe("inconclusive");

        stubOnce(() => new Response(JSON.stringify({ error: { type: "overloaded_error" } }), { status: 404 }));
        expect(await checkModelAccess("sk-test", "claude-x")).toBe("inconclusive");
    });

    test.each([
        ["at the bound is not_found", COUNT_TOKENS_ERROR_MAX_BYTES, "not_found"],
        ["one byte past the bound is inconclusive", COUNT_TOKENS_ERROR_MAX_BYTES + 1, "inconclusive"],
    ] as const)("a 404 with a not_found_error body %s: the check reads a bounded body", async (_, size, verdict) => {
        // JSON permits white space after the value, thus each size is a valid body.
        const json = JSON.stringify({ error: { type: "not_found_error" } });
        stubOnce(() => new Response(json.padEnd(size, " "), { status: 404 }));
        expect(await checkModelAccess("sk-test", "claude-x")).toBe(verdict);
    });

    test("a long 404 body ends the read at the bound", async () => {
        let sent = 0;
        const chunk = new Uint8Array(16 * 1024).fill(0x20);
        // A finite stand-in for an endless body: an unbounded read takes each byte, and the bound stops far before.
        const total = 64 * COUNT_TOKENS_ERROR_MAX_BYTES;
        const long = new ReadableStream<Uint8Array>({
            pull(controller): void {
                if (sent >= total) return controller.close();
                sent += chunk.byteLength;
                controller.enqueue(chunk);
            },
        });
        stubOnce(() => new Response(long, { status: 404 }));

        expect(await checkModelAccess("sk-test", "claude-x")).toBe("inconclusive");
        expect(sent).toBeLessThanOrEqual(COUNT_TOKENS_ERROR_MAX_BYTES + 2 * chunk.byteLength);
    });

    test.each([200, 503])("the body of a %i is cancelled, not read", async (status) => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            cancel(): void {
                cancelled = true;
            },
        });
        stubOnce(() => new Response(body, { status }));

        await checkModelAccess("sk-test", "claude-x");
        expect(cancelled).toBe(true);
    });

    test("a 5xx → inconclusive (never a verdict on the model)", async () => {
        stubOnce(() => new Response("boom", { status: 503 }));
        expect(await checkModelAccess("sk-test", "claude-x")).toBe("inconclusive");
    });

    test("a fetch throw (timeout/network/abort) → inconclusive", async () => {
        stubOnce(() => Promise.reject(new Error("The operation was aborted")));
        expect(await checkModelAccess("sk-test", "claude-x")).toBe("inconclusive");
    });

    test("issues the count_tokens POST carrying the model in the body and a bearer token", async () => {
        // Collect into an array (not narrowable closure-assigned locals) so the property reads keep their
        // `string | null` type at the assertion sites rather than narrowing to the seed value.
        const seen: Array<{ url: string; auth: string | null; model: string }> = [];
        globalThis.fetch = fakeFetch((url, init) =>
            Promise.try(() => {
                seen.push({ url: fetchInputUrl(url), auth: new Headers(init?.headers).get("Authorization"), model: requestedModel(init) });
                return new Response("{}", { status: 200 });
            }),
        );

        await checkModelAccess("sk-test", "claude-x");
        expect(seen).toHaveLength(1);
        expect(present(seen[0]).url.endsWith("/messages/count_tokens")).toBe(true);
        expect(present(seen[0]).auth).toBe("Bearer sk-test");
        expect(present(seen[0]).model).toBe("claude-x");
    });
});

// `readApiKey` reads a REAL file at env.cliproxyConfigPath. Under the test preload that path is inside
// the sandbox, but the write is still guarded — a suite run without the preload would otherwise clobber
// the developer's actual proxy config (incident 2's shape exactly).
function writeProxyConfig(contents: string): void {
    assertTestSandbox(env.cliproxyConfigPath);
    mkdirSync(dirname(env.cliproxyConfigPath), { recursive: true });
    writeFileSync(env.cliproxyConfigPath, contents);
}

function removeProxyConfig(): void {
    assertTestSandbox(env.cliproxyConfigPath);
    rmSync(env.cliproxyConfigPath, { force: true });
}

describe("readApiKey", () => {
    afterEach(() => {
        removeProxyConfig();
    });

    test("extracts the first api key from the setup-generated config", async () => {
        writeProxyConfig(["api-keys:", '  - "sk-generated-at-setup"', "port: 8317", ""].join("\n"));
        const result = await readApiKey();
        expect(result._unsafeUnwrap()).toBe("sk-generated-at-setup");
    });

    test("a missing config file is `proxy_key_missing`, not a crash", async () => {
        removeProxyConfig(); // ensure absence — Bun.file().text() rejects, the impl swallows it to ""
        const result = await readApiKey();
        expect(result._unsafeUnwrapErr()).toEqual({ type: "proxy_key_missing" });
    });

    test("a config with no api-keys block is `proxy_key_missing`", async () => {
        writeProxyConfig("port: 8317\ndebug: false\n");
        expect((await readApiKey())._unsafeUnwrapErr()).toEqual({ type: "proxy_key_missing" });
    });

    test("an empty or unquoted api-keys list is `proxy_key_missing` — the key must be a quoted scalar", async () => {
        writeProxyConfig("api-keys: []\n");
        expect((await readApiKey())._unsafeUnwrapErr()).toEqual({ type: "proxy_key_missing" });

        writeProxyConfig("api-keys:\n  - sk-unquoted\n");
        expect((await readApiKey())._unsafeUnwrapErr()).toEqual({ type: "proxy_key_missing" });
    });
});

// `resolveModelId`'s failure modes are reachable only through the `/models` `fetch`, and its cache is
// process-wide by design. Swap the global rather than inject a seam: the function deliberately has no
// fetch parameter (the endpoint is env-owned, not user-overridable), and adding one for the test would
// widen a surface the design keeps closed. The election's second request shape — the `count_tokens` POST
// — is discriminated by URL in the same global stub.
describe("resolveModelId", () => {
    const realFetch = globalThis.fetch;

    beforeEach(() => {
        __resetModelCacheForTest();
    });

    afterEach(() => {
        globalThis.fetch = realFetch;
        __resetModelCacheForTest();
    });

    /**
     * Replace `fetch` and record how many times it was called. The double cast is unavoidable: the
     * stub answers only the one call shape the error paths make, while `typeof fetch` also carries
     * the unrelated `preconnect` static.
     */
    function stubFetch(impl: () => Promise<Response>): () => number {
        let calls = 0;
        globalThis.fetch = fakeFetch(async () => {
            calls += 1;
            return impl();
        });
        return () => calls;
    }

    function modelsResponse(ids: string[], init?: ResponseInit): Response {
        return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), init);
    }

    function served(): Response {
        return new Response("{}", { status: 200 });
    }

    function notFound(modelId: string): Response {
        return new Response(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `model: ${modelId}` } }), { status: 404 });
    }

    /**
     * Stub fetch discriminating the election's two request shapes by URL: the `/models` GET (answered
     * from `candidates`) and each `/messages/count_tokens` POST (answered by `access`, keyed by the model
     * id read from the POST body). Records both the total call count and the count_tokens subset so a test
     * can prove the walk did — or did not — validate.
     */
    function stubElection(
        candidates: ModelCandidate[],
        access: (modelId: string) => Promise<Response> | Response,
    ): { calls: () => number; validations: () => number } {
        let calls = 0;
        let validations = 0;
        globalThis.fetch = fakeFetch(async (url, init) => {
            calls += 1;
            if (fetchInputUrl(url).endsWith("/messages/count_tokens")) {
                validations += 1;
                return access(requestedModel(init));
            }
            return new Response(JSON.stringify({ data: candidates }));
        });
        return { calls: () => calls, validations: () => validations };
    }

    test("a dead endpoint (fetch throws) → proxy_unreachable carrying the throw's message", async () => {
        stubFetch(() => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:8317")));
        const result = await resolveModelId("sk-test");
        expect(result._unsafeUnwrapErr()).toEqual({ type: "proxy_unreachable", detail: "connect ECONNREFUSED 127.0.0.1:8317" });
    });

    test("a non-Error throw still yields a string detail", async () => {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the test drives the path for a rejection that is not an Error
        stubFetch(() => Promise.reject("socket hang up"));
        expect((await resolveModelId("sk-test"))._unsafeUnwrapErr()).toEqual({ type: "proxy_unreachable", detail: "socket hang up" });
    });

    test("a non-ok response → proxy_unreachable naming the status", async () => {
        stubFetch(respondWith("nope", { status: 401 }));
        expect((await resolveModelId("sk-test"))._unsafeUnwrapErr()).toEqual({ type: "proxy_unreachable", detail: "HTTP 401" });
    });

    test("a 503 carrying the proxy's auth_unavailable marker → cooling_down (a distinct condition, not a generic unreachable)", async () => {
        stubFetch(
            respondWith(JSON.stringify({ type: "error", error: { type: "api_error", message: "auth_unavailable: no auth available (providers=claude)" } }), {
                status: 503,
            }),
        );
        expect((await resolveModelId("sk-test"))._unsafeUnwrapErr()).toEqual({ type: "cooling_down" });
    });

    test("a 503 whose body carries no recognized marker stays proxy_unreachable (status quo)", async () => {
        stubFetch(respondWith("boom", { status: 503 }));
        expect((await resolveModelId("sk-test"))._unsafeUnwrapErr()).toEqual({ type: "proxy_unreachable", detail: "HTTP 503" });
    });

    test("an empty model list → no_models", async () => {
        stubFetch(() => Promise.resolve(modelsResponse([])));
        expect((await resolveModelId("sk-test"))._unsafeUnwrapErr()).toEqual({ type: "no_models" });
    });

    test("a body that fails the schema → no_models (jsonWith yields null, never a throw)", async () => {
        stubFetch(respondWith("not json at all"));
        expect((await resolveModelId("sk-test"))._unsafeUnwrapErr()).toEqual({ type: "no_models" });
    });

    test("the ok path elects the ranked claude id and sends the key as a bearer token on both requests", async () => {
        const seenAuth: Array<string | null> = [];
        globalThis.fetch = fakeFetch((url, init) =>
            Promise.try(() => {
                seenAuth.push(new Headers(init?.headers).get("Authorization"));
                return fetchInputUrl(url).endsWith("/messages/count_tokens") ? served() : modelsResponse(["gpt-4o", "claude-sonnet"]);
            }),
        );

        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-sonnet");
        expect(seenAuth).toEqual(["Bearer sk-test", "Bearer sk-test"]); // /models GET, then the count_tokens POST
    });

    test("the election walks past a not_found top candidate to the next served one", async () => {
        const stub = stubElection(
            [
                { id: "claude-old", created: 100 },
                { id: "claude-new", created: 200 },
            ],
            (id) => (id === "claude-new" ? notFound(id) : served()),
        );
        // Ranked newest-first: claude-new 404s, so the walk elects claude-old.
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-old");
        expect(stub.validations()).toBe(2);
    });

    test("a 5xx on the top candidate is inconclusive — it is elected, not walked past", async () => {
        const stub = stubElection(
            [
                { id: "claude-new", created: 200 },
                { id: "claude-old", created: 100 },
            ],
            (id) => (id === "claude-new" ? new Response("boom", { status: 503 }) : served()),
        );
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-new");
        expect(stub.validations()).toBe(1); // stopped at the top candidate
    });

    test("a count_tokens timeout/network throw is inconclusive — the top candidate is elected", async () => {
        stubElection(
            [
                { id: "claude-new", created: 200 },
                { id: "claude-old", created: 100 },
            ],
            () => Promise.reject(new Error("timed out")),
        );
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-new");
    });

    test("an all-404 list elects the top-ranked candidate unvalidated for downstream reporting", async () => {
        const stub = stubElection(
            [
                { id: "claude-old", created: 100 },
                { id: "claude-new", created: 200 },
            ],
            (id) => notFound(id),
        );
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-new"); // rank[0] = newest
        expect(stub.validations()).toBe(2); // both candidates walked
    });

    test("a non-claude list elects by rank alone — no count_tokens validation exists for it", async () => {
        const stub = stubElection(
            [
                { id: "gpt-4o", created: 100 },
                { id: "gpt-4o-mini", created: 200 },
            ],
            () => served(),
        );
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("gpt-4o-mini"); // recency wins
        expect(stub.validations()).toBe(0);
    });

    test("the elected winner is cached — a second resolve issues zero requests (probe and boot share one election)", async () => {
        const stub = stubElection([{ id: "claude-sonnet", created: 100 }], () => served());
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-sonnet");
        const afterFirst = stub.calls();
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-sonnet");
        expect(stub.calls()).toBe(afterFirst); // the cached path went out over the wire zero times
    });

    test("does NOT cache a failure — a transient outage must not poison the process", async () => {
        const failing = stubFetch(() => Promise.reject(new Error("down")));
        expect((await resolveModelId("sk-test")).isErr()).toBe(true);
        expect(failing()).toBe(1);

        // The error path left no cached value, so the retry really re-fetches /models and elects.
        const recovered = stubElection([{ id: "claude-sonnet", created: 100 }], () => served());
        expect((await resolveModelId("sk-test"))._unsafeUnwrap()).toBe("claude-sonnet");
        expect(recovered.calls()).toBeGreaterThan(0);
    });
});
