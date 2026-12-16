import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { err, ok, type Result } from "neverthrow";

import "../../../extensions/index.ts"; // installs Response.prototype.jsonWith, which listConnectionModels uses
import type { ChatSetupError, ModelAccess } from "../../proxy/models.ts";
import { AGENT_EFFORTS, readConfig, writeConfig } from "../../../lib/config.ts";
import { createCredentialSource } from "../../../lib/credential.ts";
import { modelKeySourceOpts, modelKeyValue } from "../../customization/credentials.ts";
import type { ResolvedModelConnection } from "../config.ts";
import { COUNT_TOKENS_ERROR_MAX_BYTES } from "../../proxy/models.ts";
import {
    contextWarning,
    listConnectionModels,
    MAX_LISTED_MODELS,
    modelListOf,
    probeContextWindow,
    probedContextWindow,
    readContextWindow,
    validateModelSelection,
    type ContextWindowOpts,
    type ListModelsSeams,
    type ValidateSelectionSeams,
} from "../model_listing.ts";
import { present } from "../../../lib/present.ts";
import { env, type ModelApiKeyRefusal } from "../../../lib/env.ts";
import type { ListingRequest } from "../../../api/machine.ts";
import { respondWith } from "../../../test_support/fake_fetch.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";

// Drives `listConnectionModels` through injected seams so the per-mode request shaping (cliproxy vs.
// direct OpenAI-compatible vs. direct Anthropic) and the Result-channel degradations are exercised with
// no proxy config file, no `process.env`, and no network. Each test records the URL + headers the seam
// saw, pinning the exact request each connection mode issues.

/** The request of a listing of the owned proxy, with `status`. */
function proxyRequest(status: number | null): ListingRequest {
    return { method: "GET", path: new URL(`${env.cliproxyApiUrl}/models`).pathname, status };
}

/** A body that sends one chunk and never ends, and that records its cancel. */
function endlessBody(): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new TextEncoder().encode("{")),
        cancel: () => {
            cancelled = true;
        },
    });
    return { stream, cancelled: () => cancelled };
}

/** Build seams over a fixed connection, a recorded fetch, and configurable credential reads. */
function seamsFor(opts: {
    connection: ResolvedModelConnection;
    // A thunk (not a bare Result): the neverthrow must-use rule flags a Result passed as an argument, so
    // the test hands back a reader whose Result is in RETURN position.
    readProxyKey?: () => Promise<Result<string, ChatSetupError>>;
    modelApiKey?: string | undefined;
    modelApiKeyRefusal?: ModelApiKeyRefusal;
    resolveAuthCredential?: ListModelsSeams["resolveAuthCredential"];
    fetch: ListModelsSeams["fetch"];
}): ListModelsSeams {
    return {
        resolveConnection: () => opts.connection,
        readProxyKey: opts.readProxyKey ?? (() => Promise.resolve(ok("sk-proxy"))),
        readModelApiKey: () => (opts.modelApiKeyRefusal !== undefined ? err(opts.modelApiKeyRefusal) : ok(opts.modelApiKey)),
        resolveAuthCredential:
            opts.resolveAuthCredential ??
            (() => {
                throw new Error("resolveAuthCredential must not be called without an auth block");
            }),
        fetch: opts.fetch,
    };
}

function modelsResponse(ids: string[], init?: ResponseInit): Response {
    return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), init);
}

/** A models body whose entries carry a raw `capabilities` block, as Anthropic's GET /v1/models reports it. */
function capabilityResponse(models: { id: string; capabilities: unknown }[]): Response {
    return new Response(JSON.stringify({ data: models }));
}

/** A fetch that records its call and answers with `res`. */
function recordingFetch(res: () => Promise<Response>): { fetch: ListModelsSeams["fetch"]; calls: { url: string; headers: Record<string, string> }[] } {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    return {
        calls,
        fetch: (url, headers) => {
            calls.push({ url, headers });
            return res();
        },
    };
}

describe("listConnectionModels — per-mode request shape", () => {
    test("cliproxy hits the proxy /models with a bearer token and returns the id list", async () => {
        const rec = recordingFetch(() => Promise.resolve(modelsResponse(["claude-sonnet-4-5", "claude-opus-4-8"])));
        const result = await listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: rec.fetch }));

        // The proxy reports no capability and serves Claude only, thus each model gets the full ladder.
        // Neither model has a date, thus the ids break the tie.
        expect(result._unsafeUnwrap()).toEqual([
            { id: "claude-opus-4-8", efforts: AGENT_EFFORTS, releasedAt: null },
            { id: "claude-sonnet-4-5", efforts: AGENT_EFFORTS, releasedAt: null },
        ]);
        expect(rec.calls).toHaveLength(1);
        expect(rec.calls[0]?.url).toContain("/v1/models");
        expect(rec.calls[0]?.headers).toEqual({ Authorization: "Bearer sk-proxy" });
    });

    test("direct openai-compatible hits {baseURL}/models with a bearer token", async () => {
        const rec = recordingFetch(() => Promise.resolve(modelsResponse(["gpt-4o", "gpt-4o-mini"])));
        const result = await listConnectionModels(
            seamsFor({
                connection: { mode: "direct", provider: "openai", baseURL: "https://api.example.com/v1", protocol: "openai-compatible", agents: {} },
                modelApiKey: "sk-direct",
                fetch: rec.fetch,
            }),
        );

        // An OpenAI-compatible wire sends the effort name as it is, thus an unreported model gets no ladder.
        expect(result._unsafeUnwrap()).toEqual([
            { id: "gpt-4o", efforts: [], releasedAt: null },
            { id: "gpt-4o-mini", efforts: [], releasedAt: null },
        ]);
        expect(rec.calls[0]?.url).toBe("https://api.example.com/v1/models");
        expect(rec.calls[0]?.headers).toEqual({ Authorization: "Bearer sk-direct" });
    });

    test("direct anthropic appends /models to the same /v1-terminated baseURL the chat path uses", async () => {
        const rec = recordingFetch(() => Promise.resolve(modelsResponse(["claude-sonnet-4-5"])));
        const result = await listConnectionModels(
            seamsFor({
                // The `/v1`-terminated protocol root the chat path POSTs `{baseURL}/messages` to; the
                // listing appends `/models` to that SAME value, so one configured URL serves both paths.
                connection: { mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1", protocol: "anthropic", agents: {} },
                modelApiKey: "sk-ant",
                fetch: rec.fetch,
            }),
        );

        expect(result._unsafeUnwrap()).toEqual([{ id: "claude-sonnet-4-5", efforts: AGENT_EFFORTS, releasedAt: null }]);
        expect(rec.calls[0]?.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
        expect(rec.calls[0]?.headers).toEqual({ "x-api-key": "sk-ant", "anthropic-version": "2023-06-01" });
    });

    test("a configured bearer auth block authenticates the listing like the chat path — Authorization, never x-api-key", async () => {
        const rec = recordingFetch(() => Promise.resolve(modelsResponse(["claude-sonnet-5"])));
        const result = await listConnectionModels(
            seamsFor({
                connection: {
                    mode: "direct",
                    provider: "anthropic",
                    baseURL: "https://gw.corp/v1",
                    protocol: "anthropic",
                    auth: { kind: "command", command: "corp token", scheme: "bearer" },
                    agents: {},
                },
                // The env key is ALSO set: the auth block must supersede it (the chat path's precedence).
                modelApiKey: "sk-env-must-not-be-used",
                resolveAuthCredential: () => Promise.resolve(ok({ token: "gw-jwt", scheme: "bearer" })),
                fetch: rec.fetch,
            }),
        );
        expect(result._unsafeUnwrap()).toEqual([{ id: "claude-sonnet-5", efforts: AGENT_EFFORTS, releasedAt: null }]);
        expect(rec.calls[0]?.headers).toEqual({ Authorization: "Bearer gw-jwt", "anthropic-version": "2023-06-01" });
    });

    test("an unresolvable auth source degrades to key_missing (free-text picker), issuing no request", async () => {
        const rec = recordingFetch(() => Promise.reject(new Error("must not fetch")));
        const result = await listConnectionModels(
            seamsFor({
                connection: {
                    mode: "direct",
                    provider: "anthropic",
                    baseURL: "https://gw.corp/v1",
                    protocol: "anthropic",
                    auth: { kind: "command", command: "corp token", scheme: "bearer" },
                    agents: {},
                },
                resolveAuthCredential: () => Promise.resolve(err({ type: "command_exit_nonzero", command: "corp token", exitCode: 1, stderr: "idp down" })),
                fetch: rec.fetch,
            }),
        );
        expect(result._unsafeUnwrapErr()).toEqual({ type: "key_missing" });
        expect(rec.calls).toHaveLength(0);
    });
});

describe("listConnectionModels — the effort ladder of each model", () => {
    const direct: ResolvedModelConnection = {
        mode: "direct",
        provider: "anthropic",
        baseURL: "https://api.anthropic.com/v1",
        protocol: "anthropic",
        agents: {},
    };
    const yes = { supported: true };
    const no = { supported: false };

    async function effortsFor(capabilities: unknown, connection: ResolvedModelConnection = direct): Promise<readonly string[] | undefined> {
        const rec = recordingFetch(() => Promise.resolve(capabilityResponse([{ id: "claude-x", capabilities }])));
        const result = await listConnectionModels(seamsFor({ connection, modelApiKey: "sk-ant", fetch: rec.fetch }));
        return result._unsafeUnwrap()[0]?.efforts;
    }

    test("a reported capability gives each rung the model supports, in ladder order", async () => {
        expect(await effortsFor({ effort: { supported: true, low: yes, medium: no, high: yes, xhigh: no, max: no } })).toEqual(["low", "high"]);
    });

    test("a model with max but no xhigh gets xhigh, because the provider sends xhigh as max", async () => {
        expect(await effortsFor({ effort: { supported: true, low: yes, medium: yes, high: yes, xhigh: null, max: yes } })).toEqual(AGENT_EFFORTS);
        expect(await effortsFor({ effort: { supported: true, low: yes, medium: yes, high: yes, xhigh: yes, max: no } })).toEqual(AGENT_EFFORTS);
    });

    test("a model that reports effort as unsupported gets no ladder", async () => {
        expect(await effortsFor({ effort: { supported: false } })).toEqual([]);
    });

    test("no capability block falls back by wire: the full ladder for cliproxy and anthropic, none for openai-compatible", async () => {
        expect(await effortsFor(undefined, { mode: "cliproxy", provider: "anthropic", agents: {} })).toEqual(AGENT_EFFORTS);
        expect(await effortsFor({ effort: null })).toEqual(AGENT_EFFORTS);
        expect(
            await effortsFor(undefined, {
                mode: "direct",
                provider: "openai",
                baseURL: "https://api.example.com/v1",
                protocol: "openai-compatible",
                agents: {},
            }),
        ).toEqual([]);
    });

    test("a capability block of an unknown shape costs that model its report only, never the listing", async () => {
        expect(await effortsFor({ effort: { supported: "maybe" } })).toEqual(AGENT_EFFORTS);
    });
});

describe("listConnectionModels — expected failures degrade on the Result channel", () => {
    test("a malformed models block reports connection_invalid without touching the network", async () => {
        const rec = recordingFetch(() => Promise.reject(new Error("must not fetch")));
        const result = await listConnectionModels(
            seamsFor({
                connection: { mode: "cliproxy", provider: "anthropic", agents: {}, configError: { issues: "models.agents.sandbox: expected string" } },
                fetch: rec.fetch,
            }),
        );

        expect(result._unsafeUnwrapErr()).toEqual({ type: "connection_invalid", issues: "models.agents.sandbox: expected string" });
        expect(rec.calls).toHaveLength(0);
    });

    test("cliproxy with no proxy key is key_missing and issues no request", async () => {
        const rec = recordingFetch(() => Promise.reject(new Error("must not fetch")));
        const result = await listConnectionModels(
            seamsFor({
                connection: { mode: "cliproxy", provider: "anthropic", agents: {} },
                readProxyKey: () => Promise.resolve(err({ type: "proxy_key_missing" })),
                fetch: rec.fetch,
            }),
        );

        expect(result._unsafeUnwrapErr()).toEqual({ type: "key_missing" });
        expect(rec.calls).toHaveLength(0);
    });

    test("direct mode with INFLEXA_MODEL_API_KEY unset is key_missing and issues no request", async () => {
        const rec = recordingFetch(() => Promise.reject(new Error("must not fetch")));
        const result = await listConnectionModels(
            seamsFor({
                connection: { mode: "direct", provider: "openai", baseURL: "https://api.example.com/v1", protocol: "openai-compatible", agents: {} },
                modelApiKey: undefined,
                fetch: rec.fetch,
            }),
        );

        expect(result._unsafeUnwrapErr()).toEqual({ type: "key_missing" });
        expect(rec.calls).toHaveLength(0);
    });

    test("direct mode with an env key that a header cannot carry is key_unusable, names its variable, and issues no request", async () => {
        const rec = recordingFetch(() => Promise.reject(new Error("must not fetch")));
        const refusal: ModelApiKeyRefusal = { type: "model_api_key_not_header_safe", var: "OPENAI_API_KEY" };
        const result = await listConnectionModels(
            seamsFor({
                connection: { mode: "direct", provider: "openai", baseURL: "https://api.example.com/v1", protocol: "openai-compatible", agents: {} },
                modelApiKeyRefusal: refusal,
                fetch: rec.fetch,
            }),
        );

        expect(result._unsafeUnwrapErr()).toEqual({ type: "key_unusable", cause: refusal });
        const list = modelListOf(result);
        expect(list.models === null ? list.reason : null).toContain("the key in OPENAI_API_KEY holds a space");
        expect(rec.calls).toHaveLength(0);
    });

    test("a dead endpoint (fetch throws) is unreachable carrying the throw's message", async () => {
        const rec = recordingFetch(() => Promise.reject(new Error("connect ECONNREFUSED")));
        const result = await listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: rec.fetch }));

        expect(result._unsafeUnwrapErr()).toEqual({ type: "unreachable", detail: "connect ECONNREFUSED", request: proxyRequest(null) });
    });

    test("an endpoint that never answers is timed_out at the bound, not a request with no end", async () => {
        const hung: ListModelsSeams["fetch"] = (_url, _headers, signal) =>
            // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a real fetch rejects with `signal.reason`, which is typed `any`, so the double does the same
            new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        const listing = listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: hung }), 50);
        const outcome = await Promise.race([listing, Promise.sleep(1000).then(() => "no answer" as const)]);

        expect(outcome).not.toBe("no answer");
        if (outcome !== "no answer") expect(outcome._unsafeUnwrapErr()).toEqual({ type: "timed_out", afterMs: 50, request: proxyRequest(null) });
    });

    test("a non-ok response is unreachable naming the status", async () => {
        const rec = recordingFetch(respondWith("nope", { status: 503 }));
        const result = await listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: rec.fetch }));

        expect(result._unsafeUnwrapErr()).toEqual({ type: "unreachable", detail: "HTTP 503", request: proxyRequest(503) });
    });

    test("a non-ok response whose body does not end is cancelled, and the listing ends", async () => {
        const body = endlessBody();
        const rec = recordingFetch(() => Promise.resolve(new Response(body.stream, { status: 500 })));

        const result = await listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: rec.fetch }));

        expect(result._unsafeUnwrapErr()).toEqual({ type: "unreachable", detail: "HTTP 500", request: proxyRequest(500) });
        expect(body.cancelled()).toBe(true);
    });

    test("an empty list — or a body that fails the schema — is no_models", async () => {
        const empty = recordingFetch(() => Promise.resolve(modelsResponse([])));
        expect(
            (
                await listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: empty.fetch }))
            )._unsafeUnwrapErr(),
        ).toEqual({ type: "no_models", request: proxyRequest(200) });

        const garbage = recordingFetch(respondWith("not json at all"));
        expect(
            (
                await listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: garbage.fetch }))
            )._unsafeUnwrapErr(),
        ).toEqual({ type: "no_models", request: proxyRequest(200) });
    });

    test.each([
        ["gateway v1", "/models"],
        ["user:s3cret@llm-gateway.example.com/v1", "/models"],
        ["llm-gateway.example.com:8080/v1", "/models"],
        ["https://user:s3cret@llm-gateway.example.com/v1", "/v1/models"],
    ])("a saved baseURL that is not an http URL with no password (%s) is unreachable, names no text of it, and does not throw", async (baseURL, path) => {
        const connection: ResolvedModelConnection = { mode: "direct", provider: "deepseek", protocol: "openai", baseURL, agents: {} };
        const rec = recordingFetch(() => Promise.reject(new TypeError(`Unable to connect to ${baseURL}/models`)));

        const result = await listConnectionModels(seamsFor({ connection, modelApiKey: "sk-test", fetch: rec.fetch }));

        expect(result._unsafeUnwrapErr()).toEqual({
            type: "unreachable",
            detail: "the base URL is not an http URL with no user name and no password",
            request: { method: "GET", path, status: null },
        });
    });

    test("a body that breaks after its first chunk, with no timeout, is unreachable with the status of the answer", async () => {
        const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
                controller.enqueue(new TextEncoder().encode('{"data":['));
                controller.error(new Error("the client went away"));
            },
        });
        const rec = recordingFetch(() => Promise.resolve(new Response(body)));

        const result = await listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: rec.fetch }));

        expect(result._unsafeUnwrapErr()).toEqual({ type: "unreachable", detail: "the client went away", request: proxyRequest(200) });
    });
});

// The production options: the saved connection of the test sandbox, a helper command for its credential, and the real
// fetch. The endpoint redirects each request to a second local server that records each request that reaches it.
describe("scenario: a redirect of the endpoint of the saved connection is not followed", () => {
    let reached: string[] = [];
    let elsewhere: string[] = [];
    let target: ReturnType<typeof Bun.serve> | null = null;
    let endpoint: ReturnType<typeof Bun.serve> | null = null;

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
        reached = [];
        elsewhere = [];
        target = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                elsewhere.push(new URL(request.url).pathname);
                return Response.json({ data: [{ id: "claude-leaked" }] });
            },
        });
        const targetOrigin = `http://127.0.0.1:${String(target.port)}`;
        endpoint = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                const { pathname } = new URL(request.url);
                reached.push(pathname);
                return Response.redirect(`${targetOrigin}${pathname}`, 302);
            },
        });
        const connection = {
            mode: "direct",
            provider: "anthropic",
            protocol: "anthropic",
            baseURL: `http://127.0.0.1:${String(endpoint.port)}/v1`,
            auth: { kind: "command", command: "printf sk-ant-test-0123", scheme: "x-api-key" },
        } as const;
        writeConfig({ ...readConfig(), models: { connection } })._unsafeUnwrap();
    });
    afterEach(async () => {
        await present(endpoint).stop(true);
        await present(target).stop(true);
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    test("the listing of GET /api/v1/models fails with the status of the redirect", async () => {
        expect((await listConnectionModels())._unsafeUnwrapErr()).toEqual({
            type: "unreachable",
            detail: "HTTP 302",
            request: { method: "GET", path: "/v1/models", status: 302 },
        });
        expect(reached).toEqual(["/v1/models"]);
        expect(elsewhere).toEqual([]);
    });

    test("the model check of PUT /api/v1/agents/:role is inconclusive", async () => {
        expect(await validateModelSelection("claude-sonnet-5")).toBe("inconclusive");
        expect(reached).toEqual(["/v1/messages/count_tokens"]);
        expect(elsewhere).toEqual([]);
    });
});

// Drives `validateModelSelection` (the picker's commit-time accessibility check) through injected seams:
// the cliproxy verdict is DELEGATED to checkModelAccess (asserted, never reimplemented here), the
// direct-anthropic `count_tokens` request is shaped + mapped in-file, and every can't-decide branch
// resolves to `inconclusive` so a switch is never blocked by validation. No network, no proxy config.

/** Build validate seams; every effect that a given test does NOT expect throws, so an unwanted call fails loudly. */
function validateSeamsFor(opts: {
    connection: ResolvedModelConnection;
    readProxyKey?: () => Promise<Result<string, ChatSetupError>>;
    modelApiKey?: string | undefined;
    resolveAuthCredential?: ValidateSelectionSeams["resolveAuthCredential"];
    checkModelAccess?: (apiKey: string, modelId: string, signal?: AbortSignal) => Promise<ModelAccess>;
    fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): ValidateSelectionSeams {
    return {
        resolveConnection: () => opts.connection,
        readProxyKey: opts.readProxyKey ?? (() => Promise.resolve(ok("sk-proxy"))),
        readModelApiKey: () => ok(opts.modelApiKey),
        resolveAuthCredential:
            opts.resolveAuthCredential ??
            (() => {
                throw new Error("resolveAuthCredential must not be called without an auth block");
            }),
        checkModelAccess:
            opts.checkModelAccess ??
            (() => {
                throw new Error("checkModelAccess must not be called");
            }),
        fetch:
            opts.fetch ??
            (() => {
                throw new Error("fetch must not be called");
            }),
    };
}

/** The request of a listing of the direct Anthropic endpoint, with `status`. */
function anthropicRequest(status: number | null): ListingRequest {
    return { method: "GET", path: "/v1/models", status };
}

const DIRECT_ANTHROPIC: ResolvedModelConnection = {
    mode: "direct",
    provider: "anthropic",
    baseURL: "https://api.anthropic.com/v1",
    protocol: "anthropic",
    agents: {},
};

/** A models body whose entries carry the raw date fields of the sources, with the paging fields of Anthropic's route. */
function datedResponse(models: { id: string; created?: unknown; created_at?: unknown }[], paging: { has_more?: boolean; last_id?: string } = {}): Response {
    return new Response(JSON.stringify({ data: models, ...paging }));
}

describe("listConnectionModels — an id that a terminal cannot show as it is", () => {
    const direct: ResolvedModelConnection = {
        mode: "direct",
        provider: "openai",
        protocol: "openai-compatible",
        baseURL: "https://llm-gateway.example.com/v1",
        agents: {},
    };

    test("an id that is not printable ASCII is dropped, and a clean id is kept as it was listed (scenario: A listed model id that is not printable is dropped)", async () => {
        const rec = recordingFetch(() => Promise.resolve(modelsResponse(["gpt-\u001b[2Jx", "gpt-\u202eodd", "gpt-5"])));
        const listing = (await listConnectionModels(seamsFor({ connection: direct, modelApiKey: "sk", fetch: rec.fetch })))._unsafeUnwrap();
        expect(listing.map((m) => m.id)).toEqual(["gpt-5"]);
    });

    test("a first page with no printable id is no_models", async () => {
        const rec = recordingFetch(() => Promise.resolve(modelsResponse(["gpt-\u009b31m"])));
        expect((await listConnectionModels(seamsFor({ connection: direct, modelApiKey: "sk", fetch: rec.fetch })))._unsafeUnwrapErr()).toEqual({
            type: "no_models",
            request: { method: "GET", path: "/v1/models", status: 200 },
        });
    });
});

describe("listConnectionModels — the release date and the newest-first order", () => {
    const cliproxy: ResolvedModelConnection = { mode: "cliproxy", provider: "anthropic", agents: {} };
    const sept21 = "2026-09-21T00:00:00.000Z";

    async function listFor(models: { id: string; created?: unknown; created_at?: unknown }[], connection: ResolvedModelConnection = cliproxy) {
        const rec = recordingFetch(() => Promise.resolve(datedResponse(models)));
        return (await listConnectionModels(seamsFor({ connection, modelApiKey: "sk-ant", fetch: rec.fetch })))._unsafeUnwrap();
    }

    test("each model carries releasedAt as the ISO 8601 form of `created_at` or `created`", async () => {
        const listing = await listFor([
            { id: "claude-rfc", created_at: "2026-09-21T00:00:00Z" },
            { id: "claude-unix", created: 1_760_000_000 },
        ]);
        expect(listing.map((m) => [m.id, m.releasedAt])).toEqual([
            ["claude-rfc", sept21],
            ["claude-unix", "2025-10-09T08:53:20.000Z"],
        ]);
    });

    test("an epoch date, an earlier date, an invalid date, and a missing date give releasedAt null", async () => {
        const listing = await listFor([
            { id: "claude-epoch", created_at: "1970-01-01T00:00:00Z" },
            { id: "claude-before", created: -100 },
            { id: "claude-invalid", created_at: "not a date" },
            { id: "claude-none" },
        ]);
        expect(listing.map((m) => m.releasedAt)).toEqual([null, null, null, null]);
    });

    test("a finite date that a JavaScript Date cannot represent gives releasedAt null and never throws", async () => {
        const listing = await listFor([
            { id: "claude-far", created: 1e15 },
            { id: "claude-ok", created: 1_760_000_000 },
        ]);
        expect(listing.map((m) => [m.id, m.releasedAt])).toEqual([
            ["claude-ok", "2025-10-09T08:53:20.000Z"],
            ["claude-far", null],
        ]);
    });

    test("a date field of an unknown shape costs that date only, never the listing", async () => {
        const listing = await listFor([
            { id: "claude-odd", created: "soon", created_at: { when: "yesterday" } },
            { id: "claude-ok", created: 1_760_000_000 },
        ]);
        expect(listing.map((m) => [m.id, m.releasedAt])).toEqual([
            ["claude-ok", "2025-10-09T08:53:20.000Z"],
            ["claude-odd", null],
        ]);
    });

    test("the listing comes newest first, and an undated model comes last whatever the serving order", async () => {
        const listing = await listFor([
            { id: "claude-older", created: 1_700_000_000 },
            { id: "claude-undated" },
            { id: "claude-newer", created_at: "2026-09-21T00:00:00Z" },
        ]);
        expect(listing.map((m) => m.id)).toEqual(["claude-newer", "claude-older", "claude-undated"]);
    });

    test("the ids break a tie of dates, in ascending order", async () => {
        const listing = await listFor([
            { id: "claude-b", created: 1_700_000_000 },
            { id: "claude-a", created: 1_700_000_000 },
            { id: "claude-z" },
            { id: "claude-y" },
        ]);
        expect(listing.map((m) => m.id)).toEqual(["claude-a", "claude-b", "claude-y", "claude-z"]);
    });

    test("the OpenAI-compatible and the direct Anthropic wires sort the same way", async () => {
        const models = [{ id: "m-old", created: 1_600_000_000 }, { id: "m-none" }, { id: "m-new", created: 1_760_000_000 }];
        const openai = await listFor(models, {
            mode: "direct",
            provider: "openai",
            baseURL: "https://api.example.com/v1",
            protocol: "openai-compatible",
            agents: {},
        });
        const anthropic = await listFor(models, DIRECT_ANTHROPIC);
        expect(openai.map((m) => m.id)).toEqual(["m-new", "m-old", "m-none"]);
        expect(anthropic.map((m) => m.id)).toEqual(["m-new", "m-old", "m-none"]);
    });
});

describe("listConnectionModels — the pages of the direct Anthropic listing", () => {
    const withAuth: ResolvedModelConnection = { ...DIRECT_ANTHROPIC, auth: { kind: "command", command: "corp token", scheme: "bearer" } };

    /** A fetch that answers its n-th call with the n-th of `pages`, and rejects a call after the last page. */
    function pagedFetch(pages: Response[]): ReturnType<typeof recordingFetch> {
        let next = 0;
        return recordingFetch(() => {
            const page = pages[next++];
            return page === undefined ? Promise.reject(new Error("read a page that the test did not serve")) : Promise.resolve(page);
        });
    }

    const listWith = (connection: ResolvedModelConnection, rec: ReturnType<typeof recordingFetch>) =>
        listConnectionModels(
            seamsFor({
                connection,
                modelApiKey: "sk-ant",
                resolveAuthCredential: () => Promise.resolve(ok({ token: "gw-jwt", scheme: "bearer" })),
                fetch: rec.fetch,
            }),
        );

    test("a listing stops at the cap of models, also when the page says that more come", async () => {
        const ids = Array.from({ length: MAX_LISTED_MODELS + 1 }, (_, i) => `model-${String(i).padStart(5, "0")}`);
        const rec = pagedFetch([new Response(JSON.stringify({ data: ids.map((id) => ({ id })), has_more: true, last_id: ids.at(-1) }))]);

        const listing = (await listWith(DIRECT_ANTHROPIC, rec))._unsafeUnwrap();

        expect(listing).toHaveLength(MAX_LISTED_MODELS);
        expect(listing.map((m) => m.id)).not.toContain(ids.at(-1));
        expect(rec.calls).toHaveLength(1);
    });

    test("a page parses only the models that the listing can keep: an entry past the cap does not fail the page", async () => {
        const entries: unknown[] = Array.from({ length: MAX_LISTED_MODELS }, (_, i) => ({ id: `model-${String(i).padStart(5, "0")}` }));
        entries.push({ id: 5 });
        const rec = pagedFetch([new Response(JSON.stringify({ data: entries }))]);

        expect((await listWith(DIRECT_ANTHROPIC, rec))._unsafeUnwrap()).toHaveLength(MAX_LISTED_MODELS);
    });

    test.each([
        ["a lone surrogate", "\ud800"],
        ["a cursor longer than 1024 characters", "m".repeat(1025)],
    ])("a last_id with %s ends the listing with the models read so far, and does not throw", async (_, lastId) => {
        const rec = pagedFetch([datedResponse([{ id: "claude-a" }], { has_more: true, last_id: lastId })]);

        const listing = (await listWith(DIRECT_ANTHROPIC, rec))._unsafeUnwrap();

        expect(listing.map((m) => m.id)).toEqual(["claude-a"]);
        expect(rec.calls).toHaveLength(1);
    });

    test("the first request asks for 1000 models, and the next request carries the last_id of the page", async () => {
        const rec = pagedFetch([
            datedResponse([{ id: "claude-b", created: 200 }], { has_more: true, last_id: "claude-b" }),
            datedResponse([{ id: "claude-a", created: 100 }], { has_more: false, last_id: "claude-a" }),
        ]);
        const listing = (await listWith(DIRECT_ANTHROPIC, rec))._unsafeUnwrap();

        expect(rec.calls.map((c) => c.url)).toEqual([
            "https://api.anthropic.com/v1/models?limit=1000",
            "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-b",
        ]);
        expect(listing.map((m) => m.id)).toEqual(["claude-b", "claude-a"]);
    });

    test("the models of all pages are sorted together, not page by page", async () => {
        const rec = pagedFetch([
            datedResponse([{ id: "claude-old", created: 100 }], { has_more: true, last_id: "claude-old" }),
            datedResponse([{ id: "claude-new", created: 900 }], { has_more: false, last_id: "claude-new" }),
        ]);
        expect((await listWith(DIRECT_ANTHROPIC, rec))._unsafeUnwrap().map((m) => m.id)).toEqual(["claude-new", "claude-old"]);
    });

    test("a configured auth block pages the same way and sends the same headers on each page", async () => {
        const rec = pagedFetch([
            datedResponse([{ id: "claude-b" }], { has_more: true, last_id: "claude-b" }),
            datedResponse([{ id: "claude-a" }], { has_more: false, last_id: "claude-a" }),
        ]);
        const listing = (await listWith(withAuth, rec))._unsafeUnwrap();

        expect(listing.map((m) => m.id)).toEqual(["claude-a", "claude-b"]);
        expect(rec.calls.map((c) => c.url)).toEqual([
            "https://api.anthropic.com/v1/models?limit=1000",
            "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-b",
        ]);
        for (const call of rec.calls) expect(call.headers).toEqual({ Authorization: "Bearer gw-jwt", "anthropic-version": "2023-06-01" });
    });

    test("the read ends at has_more false, and it ends when has_more is absent", async () => {
        const stops = pagedFetch([datedResponse([{ id: "claude-a" }], { has_more: false, last_id: "claude-a" })]);
        await awaitOk(listWith(DIRECT_ANTHROPIC, stops));
        expect(stops.calls).toHaveLength(1);

        const absent = pagedFetch([datedResponse([{ id: "claude-a" }], { last_id: "claude-a" })]);
        await awaitOk(listWith(DIRECT_ANTHROPIC, absent));
        expect(absent.calls).toHaveLength(1);
    });

    test("a repeated last_id ends the read, keeps the models that were read, and lists a repeated id one time", async () => {
        const rec = pagedFetch([
            datedResponse([{ id: "claude-a", created: 100 }], { has_more: true, last_id: "claude-a" }),
            datedResponse(
                [
                    { id: "claude-a", created: 900 },
                    { id: "claude-b", created: 50 },
                ],
                { has_more: true, last_id: "claude-a" },
            ),
        ]);
        const listing = (await listWith(DIRECT_ANTHROPIC, rec))._unsafeUnwrap();

        expect(rec.calls).toHaveLength(2);
        expect(listing.map((m) => m.id)).toEqual(["claude-a", "claude-b"]);
        expect(present(listing[0]).releasedAt).toBe(new Date(100_000).toISOString());
    });

    test("a page with no last_id, and an empty later page, end the read", async () => {
        const noCursor = pagedFetch([datedResponse([{ id: "claude-a" }], { has_more: true })]);
        expect((await listWith(DIRECT_ANTHROPIC, noCursor))._unsafeUnwrap()).toHaveLength(1);
        expect(noCursor.calls).toHaveLength(1);

        const emptyLater = pagedFetch([
            datedResponse([{ id: "claude-a" }], { has_more: true, last_id: "claude-a" }),
            datedResponse([], { has_more: true, last_id: "claude-z" }),
        ]);
        expect((await listWith(DIRECT_ANTHROPIC, emptyLater))._unsafeUnwrap().map((m) => m.id)).toEqual(["claude-a"]);
        expect(emptyLater.calls).toHaveLength(2);
    });

    test("the read ends at the page cap of 10 pages, and the listing gives the models that it read", async () => {
        let served = 0;
        const rec = recordingFetch(() => {
            served++;
            return Promise.resolve(datedResponse([{ id: `claude-${String(served).padStart(2, "0")}` }], { has_more: true, last_id: `cursor-${served}` }));
        });
        const listing = (await listWith(DIRECT_ANTHROPIC, rec))._unsafeUnwrap();

        expect(rec.calls).toHaveLength(10);
        expect(listing).toHaveLength(10);
    });

    test("a failed later page fails the listing with the reason of a failed first page", async () => {
        const first = datedResponse([{ id: "claude-a" }], { has_more: true, last_id: "claude-a" });
        const status = pagedFetch([first, new Response("nope", { status: 500 })]);
        expect((await listWith(DIRECT_ANTHROPIC, status))._unsafeUnwrapErr()).toEqual({
            type: "unreachable",
            detail: "HTTP 500",
            request: anthropicRequest(500),
        });

        let pageNo = 0;
        const throwing = recordingFetch(() =>
            pageNo++ === 0 ? Promise.resolve(datedResponse([{ id: "claude-a" }], { has_more: true, last_id: "claude-a" })) : Promise.reject(new Error("reset")),
        );
        expect((await listWith(DIRECT_ANTHROPIC, throwing))._unsafeUnwrapErr()).toEqual({
            type: "unreachable",
            detail: "reset",
            request: anthropicRequest(null),
        });

        const garbage = pagedFetch([datedResponse([{ id: "claude-a" }], { has_more: true, last_id: "claude-a" }), new Response("not json at all")]);
        expect((await listWith(DIRECT_ANTHROPIC, garbage))._unsafeUnwrapErr()).toEqual({ type: "no_models", request: anthropicRequest(200) });
    });

    test("one timeout bounds all pages together", async () => {
        let pageNo = 0;
        const fetchPages: ListModelsSeams["fetch"] = (_url, _headers, signal) =>
            pageNo++ === 0
                ? Promise.resolve(datedResponse([{ id: "claude-a" }], { has_more: true, last_id: "claude-a" }))
                : // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a real fetch rejects with `signal.reason`, which is typed `any`, so the double does the same
                  new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        const outcome = await listConnectionModels(seamsFor({ connection: DIRECT_ANTHROPIC, modelApiKey: "sk-ant", fetch: fetchPages }), 50);
        expect(outcome._unsafeUnwrapErr()).toEqual({ type: "timed_out", afterMs: 50, request: anthropicRequest(null) });
    });

    test("the cliproxy mode and the OpenAI-compatible protocol send no limit and read one page", async () => {
        const proxy = recordingFetch(() => Promise.resolve(datedResponse([{ id: "claude-a" }], { has_more: true, last_id: "claude-a" })));
        await awaitOk(listConnectionModels(seamsFor({ connection: { mode: "cliproxy", provider: "anthropic", agents: {} }, fetch: proxy.fetch })));
        expect(proxy.calls).toHaveLength(1);
        expect(proxy.calls[0]?.url).not.toContain("limit");

        const openai = recordingFetch(() => Promise.resolve(datedResponse([{ id: "gpt-4o" }], { has_more: true, last_id: "gpt-4o" })));
        await awaitOk(
            listConnectionModels(
                seamsFor({
                    connection: { mode: "direct", provider: "openai", baseURL: "https://api.example.com/v1", protocol: "openai-compatible", agents: {} },
                    modelApiKey: "sk-direct",
                    fetch: openai.fetch,
                }),
            ),
        );
        expect(openai.calls.map((c) => c.url)).toEqual(["https://api.example.com/v1/models"]);
    });
});

describe("validateModelSelection — per-mode commit validation", () => {
    test("cliproxy delegates to checkModelAccess with the proxy key and returns its verdict", async () => {
        const seen: { apiKey: string; modelId: string }[] = [];
        const result = await validateModelSelection(
            "claude-opus-4-8",
            validateSeamsFor({
                connection: { mode: "cliproxy", provider: "anthropic", agents: {} },
                checkModelAccess: (apiKey, modelId) => {
                    seen.push({ apiKey, modelId });
                    return Promise.resolve("served");
                },
            }),
        );
        expect(result).toBe("served");
        expect(seen).toEqual([{ apiKey: "sk-proxy", modelId: "claude-opus-4-8" }]);
    });

    test("cliproxy with no proxy key is inconclusive and never delegates", async () => {
        let delegated = 0;
        const result = await validateModelSelection(
            "claude-opus-4-8",
            validateSeamsFor({
                connection: { mode: "cliproxy", provider: "anthropic", agents: {} },
                readProxyKey: () => Promise.resolve(err({ type: "proxy_key_missing" })),
                checkModelAccess: () => {
                    delegated++;
                    return Promise.resolve("served");
                },
            }),
        );
        expect(result).toBe("inconclusive");
        expect(delegated).toBe(0);
    });

    test("direct-anthropic 200 is served, POSTing count_tokens with the x-api-key + version headers", async () => {
        const calls: { url: string; init: RequestInit }[] = [];
        const result = await validateModelSelection(
            "claude-sonnet-4-5",
            validateSeamsFor({
                connection: DIRECT_ANTHROPIC,
                modelApiKey: "sk-ant",
                fetch: (url, init) => {
                    calls.push({ url, init });
                    return Promise.resolve(new Response("{}", { status: 200 }));
                },
            }),
        );
        expect(result).toBe("served");
        expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages/count_tokens");
        expect(calls[0]?.init.method).toBe("POST");
        expect(calls[0]?.init.headers).toMatchObject({ "x-api-key": "sk-ant", "anthropic-version": "2023-06-01" });
    });

    test("a configured bearer auth block authenticates count_tokens like the chat path, superseding the env key", async () => {
        const calls: { url: string; init: RequestInit }[] = [];
        const result = await validateModelSelection(
            "claude-sonnet-5",
            validateSeamsFor({
                connection: { ...DIRECT_ANTHROPIC, auth: { kind: "command", command: "corp token", scheme: "bearer" } },
                modelApiKey: "sk-env-must-not-be-used",
                resolveAuthCredential: () => Promise.resolve(ok({ token: "gw-jwt", scheme: "bearer" })),
                fetch: (url, init) => {
                    calls.push({ url, init });
                    return Promise.resolve(new Response("{}", { status: 200 }));
                },
            }),
        );
        expect(result).toBe("served");
        const headers = calls[0]?.init.headers;
        expect(headers).toMatchObject({ Authorization: "Bearer gw-jwt", "anthropic-version": "2023-06-01" });
        expect(headers).not.toHaveProperty("x-api-key");
    });

    test("an unresolvable auth source is inconclusive — the switch commits, no request is issued", async () => {
        let fetched = 0;
        const result = await validateModelSelection(
            "claude-sonnet-5",
            validateSeamsFor({
                connection: { ...DIRECT_ANTHROPIC, auth: { kind: "env", var: "CORP_TOKEN", scheme: "bearer" } },
                resolveAuthCredential: () => Promise.resolve(err({ type: "env_var_unset", var: "CORP_TOKEN" })),
                fetch: () => {
                    fetched++;
                    return Promise.resolve(new Response("{}", { status: 200 }));
                },
            }),
        );
        expect(result).toBe("inconclusive");
        expect(fetched).toBe(0);
    });

    test("direct-anthropic 404 with a not_found_error body is not_found", async () => {
        const result = await validateModelSelection(
            "claude-nope",
            validateSeamsFor({
                connection: DIRECT_ANTHROPIC,
                modelApiKey: "sk-ant",
                fetch: respondWith(JSON.stringify({ error: { type: "not_found_error" } }), { status: 404 }),
            }),
        );
        expect(result).toBe("not_found");
    });

    test.each([
        ["at the bound is not_found", COUNT_TOKENS_ERROR_MAX_BYTES, "not_found"],
        ["one byte past the bound is inconclusive", COUNT_TOKENS_ERROR_MAX_BYTES + 1, "inconclusive"],
    ] as const)("direct-anthropic 404 with a not_found_error body %s: the check reads a bounded body", async (_, size, verdict) => {
        // JSON permits white space after the value, thus each size is a valid body.
        const json = JSON.stringify({ error: { type: "not_found_error" } });
        const result = await validateModelSelection(
            "claude-nope",
            validateSeamsFor({
                connection: DIRECT_ANTHROPIC,
                modelApiKey: "sk-ant",
                fetch: respondWith(json.padEnd(size, " "), { status: 404 }),
            }),
        );
        expect(result).toBe(verdict);
    });

    test("direct-anthropic 404 WITHOUT a not_found_error body is inconclusive (matches checkModelAccess)", async () => {
        const result = await validateModelSelection(
            "claude-sonnet-4-5",
            validateSeamsFor({
                connection: DIRECT_ANTHROPIC,
                modelApiKey: "sk-ant",
                // A proxy/gateway that does not route count_tokens 404s everything — a bare 404 must NOT read
                // as inaccessible, only `not_found_error` does.
                fetch: respondWith("Not Found", { status: 404 }),
            }),
        );
        expect(result).toBe("inconclusive");
    });

    test.each([
        [200, "served"],
        [500, "inconclusive"],
    ] as const)("direct-anthropic %i with a body that does not end is %s, and the body is cancelled", async (status, verdict) => {
        const body = endlessBody();
        const result = await validateModelSelection(
            "claude-sonnet-4-5",
            validateSeamsFor({
                connection: DIRECT_ANTHROPIC,
                modelApiKey: "sk-ant",
                fetch: () => Promise.resolve(new Response(body.stream, { status })),
            }),
        );
        expect(result).toBe(verdict);
        expect(body.cancelled()).toBe(true);
    });

    test("direct-anthropic whose request throws (timeout/abort) is inconclusive", async () => {
        const result = await validateModelSelection(
            "claude-sonnet-4-5",
            validateSeamsFor({
                connection: DIRECT_ANTHROPIC,
                modelApiKey: "sk-ant",
                fetch: () => Promise.reject(new Error("The operation timed out")),
            }),
        );
        expect(result).toBe("inconclusive");
    });

    test("direct openai-compatible is inconclusive without issuing any request", async () => {
        let fetchCount = 0;
        const result = await validateModelSelection(
            "gpt-4o",
            validateSeamsFor({
                connection: { mode: "direct", provider: "openai", baseURL: "https://api.example.com/v1", protocol: "openai-compatible", agents: {} },
                modelApiKey: "sk-direct",
                fetch: () => {
                    fetchCount++;
                    return Promise.resolve(new Response("{}"));
                },
            }),
        );
        expect(result).toBe("inconclusive");
        expect(fetchCount).toBe(0);
    });

    test("an invalid connection config is inconclusive without touching any validation effect", async () => {
        let touched = 0;
        const result = await validateModelSelection(
            "claude-opus-4-8",
            validateSeamsFor({
                connection: { mode: "cliproxy", provider: "anthropic", agents: {}, configError: { issues: "models.agents.sandbox: expected string" } },
                checkModelAccess: () => {
                    touched++;
                    return Promise.resolve("served");
                },
                fetch: () => {
                    touched++;
                    return Promise.resolve(new Response("{}"));
                },
            }),
        );
        expect(result).toBe("inconclusive");
        expect(touched).toBe(0);
    });
});

describe("probeContextWindow — the window of the chat model", () => {
    const DIRECT_OLLAMA: ResolvedModelConnection = {
        mode: "direct",
        provider: "openai",
        baseURL: "http://gpu-box:11434/v1",
        protocol: "openai-compatible",
        agents: {},
    };

    function windowOptsFor(connection: ResolvedModelConnection, fetch: ContextWindowOpts["fetch"]): ContextWindowOpts {
        return {
            resolveConnection: () => connection,
            readModelApiKey: () => ok(undefined),
            resolveAuthCredential: () => {
                throw new Error("resolveAuthCredential must not be called without an auth block");
            },
            fetch,
        };
    }

    test("an Ollama endpoint reports the trained window through /api/show at the root without /v1", async () => {
        const calls: { url: string; init: RequestInit }[] = [];
        const window = await probeContextWindow(
            "qwen3:8b",
            windowOptsFor(DIRECT_OLLAMA, (url, init) => {
                calls.push({ url, init });
                return Promise.resolve(new Response(JSON.stringify({ model_info: { "general.architecture": "qwen3", "qwen3.context_length": 40960 } })));
            }),
        );
        expect(window).toEqual({ type: "known", tokens: 40960 });
        expect(calls[0]?.url).toBe("http://gpu-box:11434/api/show");
        expect(calls[0]?.init.body).toBe(JSON.stringify({ model: "qwen3:8b" }));
        // The provider build reads the probed window of the model.
        expect(probedContextWindow("qwen3:8b")).toBe(40960);
    });

    test("a configured window wins with no request, on each direct protocol", async () => {
        const fetch: ContextWindowOpts["fetch"] = () => {
            throw new Error("fetch must not be called");
        };
        expect(await probeContextWindow("qwen3:8b", windowOptsFor({ ...DIRECT_OLLAMA, contextWindow: 16_384 }, fetch))).toEqual({
            type: "known",
            tokens: 16_384,
        });
        expect(await probeContextWindow("claude-opus-5-5", windowOptsFor({ ...DIRECT_ANTHROPIC, contextWindow: 1_000_000 }, fetch))).toEqual({
            type: "known",
            tokens: 1_000_000,
        });
    });

    test("an endpoint without /api/show leaves the window unknown", async () => {
        const window = await probeContextWindow("gpt-5", windowOptsFor(DIRECT_OLLAMA, respondWith("not found", { status: 404 })));
        expect(window).toEqual({ type: "unknown" });
    });

    test("the cliproxy and the Anthropic wire are not probed", async () => {
        const fetch: ContextWindowOpts["fetch"] = () => {
            throw new Error("fetch must not be called");
        };
        expect(await probeContextWindow("claude-opus-5-5", windowOptsFor({ mode: "cliproxy", provider: "anthropic", agents: {} }, fetch))).toEqual({
            type: "not_probed",
        });
        expect(await probeContextWindow("claude-opus-5-5", windowOptsFor(DIRECT_ANTHROPIC, fetch))).toEqual({ type: "not_probed" });
    });

    /** The options of a connection with a stored key, whose store holds `value`, and the headers of each request. */
    function storedKeyWindowOpts(value: string): { opts: ContextWindowOpts; headers: Headers[] } {
        const headers: Headers[] = [];
        return {
            headers,
            opts: {
                resolveConnection: () => ({ ...DIRECT_OLLAMA, auth: { kind: "stored", scheme: "bearer" } }),
                readModelApiKey: () => ok(undefined),
                resolveAuthCredential: (auth, endpoint) =>
                    createCredentialSource(
                        auth,
                        modelKeySourceOpts(endpoint, () => Promise.resolve(value)),
                    ).get(),
                fetch: (_url, init) => {
                    headers.push(new Headers(init.headers));
                    return Promise.resolve(new Response(JSON.stringify({ model_info: { "qwen3.context_length": 40960 } })));
                },
            },
        };
    }

    test("a connection with a stored key sends the key that the store holds for the endpoint of the connection", async () => {
        const window = storedKeyWindowOpts(modelKeyValue({ provider: "openai", baseURL: "http://gpu-box:11434/v1", protocol: "openai-compatible" }, "gw-key"));

        expect(await probeContextWindow("qwen3:8b", window.opts)).toEqual({ type: "known", tokens: 40960 });
        expect(window.headers.map((headers) => headers.get("authorization"))).toEqual(["Bearer gw-key"]);
    });

    test("a stored key of a different endpoint does not resolve, and the probe sends no auth header", async () => {
        const window = storedKeyWindowOpts(modelKeyValue({ provider: "openai", baseURL: "https://api.openai.com/v1" }, "sk-openai"));

        expect(await probeContextWindow("qwen3:8b", window.opts)).toEqual({ type: "known", tokens: 40960 });
        expect(window.headers.map((headers) => headers.get("authorization"))).toEqual([null]);
    });
});

describe("readContextWindow — the root of the endpoint", () => {
    /** The URL that `readContextWindow` asks for `baseURL`. */
    async function requestedUrl(baseURL: string): Promise<string | undefined> {
        let url: string | undefined;
        await readContextWindow(baseURL, {}, "m", (requested) => {
            url = requested;
            return Promise.resolve(new Response("not found", { status: 404 }));
        });
        return url;
    }

    test("a trailing /v1 is cut, and so is a run of trailing slashes before and after it", async () => {
        expect(await requestedUrl("http://gpu-box:11434/v1")).toBe("http://gpu-box:11434/api/show");
        expect(await requestedUrl("http://gpu-box:11434/v1/")).toBe("http://gpu-box:11434/api/show");
        expect(await requestedUrl("http://gpu-box:11434/v1///")).toBe("http://gpu-box:11434/api/show");
        expect(await requestedUrl("http://gpu-box:11434///")).toBe("http://gpu-box:11434/api/show");
    });

    test("a base URL with no /v1 and no trailing slash is used as it is", async () => {
        expect(await requestedUrl("http://gpu-box:11434")).toBe("http://gpu-box:11434/api/show");
        expect(await requestedUrl("http://gpu-box/ollama")).toBe("http://gpu-box/ollama/api/show");
    });

    test("only one /v1 is cut, and only at the end", async () => {
        expect(await requestedUrl("http://gpu-box/v1/v1")).toBe("http://gpu-box/v1/api/show");
        expect(await requestedUrl("http://gpu-box/v1/ollama")).toBe("http://gpu-box/v1/ollama/api/show");
        expect(await requestedUrl("http://gpu-box/v10")).toBe("http://gpu-box/v10/api/show");
        expect(await requestedUrl("http://gpu-box/xv1")).toBe("http://gpu-box/xv1/api/show");
    });

    test("the empty base URL and a bare /v1 give the empty root", async () => {
        expect(await requestedUrl("")).toBe("/api/show");
        expect(await requestedUrl("/v1")).toBe("/api/show");
    });
});

describe("contextWarning", () => {
    test("a window below the minimum names the model and its window", () => {
        expect(contextWarning("qwen3:8b", { type: "known", tokens: 40960 })).toBe(
            "qwen3:8b has a 40,960-token context window. Inflexa needs at least 200,000 tokens and a model with good tool calling.",
        );
    });

    test("a window at the minimum, and a connection that was not probed, give no warning", () => {
        expect(contextWarning("m", { type: "known", tokens: 200_000 })).toBeNull();
        expect(contextWarning("m", { type: "not_probed" })).toBeNull();
    });

    test("an unknown window gives the minimum", () => {
        expect(contextWarning("m", { type: "unknown" })).toBe(
            "Inflexa needs a chat model with good tool calling and a context window of at least 200,000 tokens.",
        );
    });
});
