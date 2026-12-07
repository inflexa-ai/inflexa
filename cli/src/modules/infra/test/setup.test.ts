import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, type StatsFs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";

import type { SandboxExecutor } from "@inflexa-ai/harness";
import pkg from "../../../../package.json";
import { ok, err, type Result } from "neverthrow";
import { z } from "zod";
import {
    adoptedConnection,
    askProxy,
    classifyModelResolution,
    credentialHelperDetected,
    browserAdvice,
    dataRootNotes,
    DEFAULT_SESSION_FACTS_OPTS,
    DEFAULT_DATA_ROOT_PROBE_OPTS,
    detectCredentialHelperFrom,
    detectedAdoptable,
    collectDirectModel,
    detectedGatewayURL,
    directModelPrefill,
    DEFAULT_PROXY_READY_OPTS,
    ensureLiveCredential,
    ensureProxyReady,
    explicitPostgresFields,
    hasProviderCredential,
    inspectDataRoot,
    launchProgress,
    networkFilesystemInMountTable,
    networkFilesystemOfType,
    normalizeAdoptedBaseURL,
    offerLocalDataRoot,
    pingMessagesEndpoint,
    probeCredentialSource,
    describeLoginFailure,
    executorReadout,
    probeOnce,
    ProxyError,
    providerKindForSlug,
    readClaudeSettings,
    recordCliproxyProvider,
    retryWhileUnreachable,
    selectDefaultModel,
    selectEngine,
    engineExecutor,
    provisionPostgresStack,
    setup,
    warnStalePins,
    writeDirectConnection,
    type DirectModelDeps,
    type PostgresStackOpts,
    type ProbeAttempt,
} from "../setup.ts";
import { type PostgresConnection, type PostgresError } from "../postgres_types.ts";
import * as postgresModule from "../postgres.ts";
import { answerSpelling, type AnswerValueKey, type SetupAnswerFlags } from "../setup_answers.ts";
import * as compose from "../compose.ts";
import * as embeddingSetup from "../../embedding/setup.ts";
import * as transfersModule from "../../libs/transfers.ts";
import * as storeDownloadModule from "../../libs/store_download.ts";
import { detectedMachine, writeAgentModel, type ResolvedModelConnection } from "../../harness/config.ts";
import * as harnessConfig from "../../harness/config.ts";
import { __resetModelCacheForTest, type ModelAccess } from "../../proxy/models.ts";
import * as configModule from "../../../lib/config.ts";
import { readConfig, writeConfig } from "../../../lib/config.ts";
import type { BootPullProgress, BootStepId } from "../../../api/server.ts";
import * as container from "../../../lib/container.ts";
import * as cliPrompts from "../../../lib/cli.ts";
import { fakeFetch, respondWith, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";
import { requestedModel } from "../../../test_support/request_body.ts";
// Namespace import beside the named one purely so `detectProviderEnv` is spyable at the seam setup.ts
// calls it through; `env` itself is a value the assertions read, so it stays a named import.
import * as envModule from "../../../lib/env.ts";
import { recordOrEmpty, unknownRecordSchema } from "../../../lib/json_record.ts";
import { keysOf } from "../../../lib/types.ts";
import { EMBEDDING_API_KEY_VAR, env, type DataRoot, type ProviderEnvSnapshot } from "../../../lib/env.ts";
import { unsetEnvVar } from "../../../test_support/env_vars.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { runStackChild, srcPath } from "../../../test_support/stack_child.ts";
import { describeCause } from "../../../lib/cause.ts";

/** Build a provider-env snapshot for the adoption helpers; every field defaults to "absent". */
function snapshot(overrides: Partial<ProviderEnvSnapshot> = {}): ProviderEnvSnapshot {
    return { anthropicApiKeySet: false, anthropicBaseURL: undefined, openaiApiKeySet: false, openaiBaseURL: undefined, ...overrides };
}

/** Write `value` as the config file of the sandbox, with its folder, which a test that runs first may not have. */
function seedConfig(value: Record<string, unknown>): void {
    mkdirSync(dirname(env.configPath), { recursive: true });
    writeFileSync(env.configPath, JSON.stringify(value));
}

// generateApiKey + proxyConfig live in proxy_config.ts alongside writeProxyConfig; their unit tests
// live beside them in proxy_config.test.ts.

describe("normalizeAdoptedBaseURL", () => {
    test("a bare anthropic root gets /v1 appended (the wire layer needs the terminated form)", () => {
        expect(normalizeAdoptedBaseURL("anthropic", "https://api.anthropic.com")).toBe("https://api.anthropic.com/v1");
    });

    test("an already /v1-terminated URL is left unchanged (the openai convention)", () => {
        expect(normalizeAdoptedBaseURL("openai", "https://gw.corp/v1")).toBe("https://gw.corp/v1");
        expect(normalizeAdoptedBaseURL("anthropic", "https://api.anthropic.com/v1")).toBe("https://api.anthropic.com/v1");
    });

    test("any /vN version segment counts as terminated (not just v1)", () => {
        expect(normalizeAdoptedBaseURL("openai", "https://gw.corp/v2")).toBe("https://gw.corp/v2");
    });

    test("an ambiguous gateway root without a version segment gets /v1 appended (the confirmable best guess)", () => {
        expect(normalizeAdoptedBaseURL("anthropic", "https://gw.corp/anthropic")).toBe("https://gw.corp/anthropic/v1");
    });

    test("a version segment is a final `/v` and digits only, with one optional trailing slash", () => {
        expect(normalizeAdoptedBaseURL("openai", "https://gw.corp/api/v12/")).toBe("https://gw.corp/api/v12");
        expect(normalizeAdoptedBaseURL("openai", "https://gw.corp/v1/v2")).toBe("https://gw.corp/v1/v2");
        for (const root of [
            "https://gw.corp/v",
            "https://gw.corp/vv1",
            "https://gw.corp/v1x",
            "https://gw.corp/v\u0661",
            "https://v1.gw.corp",
            "https://gw.corp/x/v1/y",
        ]) {
            expect(normalizeAdoptedBaseURL("openai", root)).toBe(`${root}/v1`);
        }
    });

    test("a trailing slash never produces a doubled //v1", () => {
        expect(normalizeAdoptedBaseURL("anthropic", "https://api.anthropic.com/")).toBe("https://api.anthropic.com/v1");
    });

    test("an unset base URL defaults to the provider public root", () => {
        expect(normalizeAdoptedBaseURL("anthropic", undefined)).toBe("https://api.anthropic.com/v1");
        expect(normalizeAdoptedBaseURL("openai", undefined)).toBe("https://api.openai.com/v1");
        expect(normalizeAdoptedBaseURL("openai", "  ")).toBe("https://api.openai.com/v1");
    });
});

describe("ecosystem env adoption — detection → non-secret connection", () => {
    test("anthropic detection adopts the normalized connection (no key)", () => {
        const snap = snapshot({ anthropicApiKeySet: true, anthropicBaseURL: "https://api.anthropic.com" });
        expect(detectedAdoptable(snap)).toEqual(["anthropic"]);
        expect(adoptedConnection("anthropic", snap)).toEqual({
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            protocol: "anthropic",
        });
    });

    test("openai detection adopts its /v1-terminated gateway verbatim as openai-compatible", () => {
        const snap = snapshot({ openaiApiKeySet: true, openaiBaseURL: "https://gw.corp/v1" });
        expect(detectedAdoptable(snap)).toEqual(["openai"]);
        expect(adoptedConnection("openai", snap)).toEqual({
            provider: "openai",
            baseURL: "https://gw.corp/v1",
            protocol: "openai-compatible",
        });
    });

    test("openai detection at the OpenAI API adopts the Responses wire", () => {
        expect(adoptedConnection("openai", snapshot({ openaiApiKeySet: true }))).toEqual({
            provider: "openai",
            baseURL: "https://api.openai.com/v1",
            protocol: "openai",
        });
    });

    test("key present but base URL absent defaults to the provider root", () => {
        expect(adoptedConnection("anthropic", snapshot({ anthropicApiKeySet: true })).baseURL).toBe("https://api.anthropic.com/v1");
        expect(adoptedConnection("openai", snapshot({ openaiApiKeySet: true })).baseURL).toBe("https://api.openai.com/v1");
    });

    test("both ecosystems present tiebreak deterministically anthropic-before-openai", () => {
        expect(detectedAdoptable(snapshot({ anthropicApiKeySet: true, openaiApiKeySet: true }))).toEqual(["anthropic", "openai"]);
    });

    test("no provider env is detected as nothing adoptable", () => {
        expect(detectedAdoptable(snapshot())).toEqual([]);
    });

    test("an adopted connection carries only the non-secret fields (never a key)", () => {
        const conn = adoptedConnection("anthropic", snapshot({ anthropicApiKeySet: true, anthropicBaseURL: "https://api.anthropic.com" }));
        expect(Object.keys(conn).sort()).toEqual(["baseURL", "protocol", "provider"]);
    });
});

// The credential-helper detection is a pure shape over its raw signals, so the offer logic and the
// "managed helper is never executed without explicit confirmation" guarantee are testable without
// touching the filesystem or env.
describe("credential-helper detection", () => {
    test("a user-level apiKeyHelper is detected and carried as a pre-fillable command", () => {
        const d = detectCredentialHelperFrom("/opt/mint-token", null, false);
        expect(credentialHelperDetected(d)).toBe(true);
        expect(d.userHelperCommand).toBe("/opt/mint-token");
    });

    test("ANTHROPIC_AUTH_TOKEN alone is a detected signal (env-bearer offerable)", () => {
        const d = detectCredentialHelperFrom(null, null, true);
        expect(credentialHelperDetected(d)).toBe(true);
        expect(d.authTokenEnvSet).toBe(true);
    });

    test("an org-managed helper alone is detected, carried as its own explicit choice — never merged into the user path", () => {
        const d = detectCredentialHelperFrom(null, "company-code token", false);
        expect(credentialHelperDetected(d)).toBe(true);
        expect(d.managedHelperCommand).toBe("company-code token");
        // Kept apart from the user's own helper: the offer labels it as the organization's, and the
        // command is only ever run after the user selects it and confirms it in the editable prompt.
        expect(d.userHelperCommand).toBeNull();
    });

    test("no signals → nothing detected", () => {
        expect(credentialHelperDetected(detectCredentialHelperFrom(null, null, false))).toBe(false);
    });

    test("a settings env.ANTHROPIC_BASE_URL rides the detection beside the helper", () => {
        const d = detectCredentialHelperFrom(null, "company-code token", false, "https://gw.corp");
        expect(d.settingsBaseURL).toBe("https://gw.corp");
    });
});

// The gateway-endpoint offer is a pure decision over the detection + env snapshot, so the
// "no credential signal → no offer" guarantee and the settings-over-shell precedence are unit-testable.
describe("readClaudeSettings — a settings file of any shape reads, and never throws", () => {
    const dirs: string[] = [];
    afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    function settingsFile(text: string): string {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-claude-settings-"));
        dirs.push(dir);
        const path = join(dir, "settings.json");
        writeFileSync(path, text);
        return path;
    }

    const NONE = { helper: null, baseURL: null };

    test("reads the helper and the gateway URL, trimmed, and ignores a key beyond them", () => {
        const path = settingsFile(
            JSON.stringify({ apiKeyHelper: "  /opt/mint-token ", env: { ANTHROPIC_BASE_URL: " https://gw.corp/v1 ", OTHER: "x" }, theme: "dark" }),
        );

        expect(readClaudeSettings(path)).toEqual({ helper: "/opt/mint-token", baseURL: "https://gw.corp/v1" });
    });

    test.each([
        ["text that is not JSON", "{"],
        ["JSON null", "null"],
        ["an array", '["apiKeyHelper"]'],
        ["a string", '"/opt/mint-token"'],
    ])("a file that holds %s reads as no helper and no URL", (_name, text) => {
        expect(readClaudeSettings(settingsFile(text))).toEqual(NONE);
    });

    test("a file that is absent reads as no helper and no URL", () => {
        expect(readClaudeSettings(join(tmpdir(), "inflexa-no-such-claude-settings.json"))).toEqual(NONE);
    });

    test("a field of the wrong kind costs that field only", () => {
        expect(readClaudeSettings(settingsFile(JSON.stringify({ apiKeyHelper: 5, env: { ANTHROPIC_BASE_URL: "https://gw.corp/v1" } })))).toEqual({
            helper: null,
            baseURL: "https://gw.corp/v1",
        });
        expect(readClaudeSettings(settingsFile(JSON.stringify({ apiKeyHelper: "/opt/mint-token", env: ["ANTHROPIC_BASE_URL"] })))).toEqual({
            helper: "/opt/mint-token",
            baseURL: null,
        });
        expect(readClaudeSettings(settingsFile(JSON.stringify({ apiKeyHelper: "/opt/mint-token", env: { ANTHROPIC_BASE_URL: 7 } })))).toEqual({
            helper: "/opt/mint-token",
            baseURL: null,
        });
    });
});

describe("pingMessagesEndpoint — only a recognizable not-found body names the model", () => {
    const cred = { token: "t", scheme: "bearer" } as const;

    function ping(body: string): ReturnType<typeof pingMessagesEndpoint> {
        return pingMessagesEndpoint("https://gw.corp/v1", "anthropic", cred, "m-1", respondWith(body, { status: 404 }));
    }

    test.each([
        ["the Anthropic shape that names the model", JSON.stringify({ error: { type: "not_found_error", message: "Model: m-1" } })],
        ["the OpenAI code", JSON.stringify({ error: { code: "model_not_found" } })],
    ])("%s reads as model_not_found", async (_name, body) => {
        expect(await ping(body)).toEqual({ kind: "model_not_found", excerpt: body });
    });

    test.each([
        ["text that is not JSON", "<html>404</html>"],
        ["JSON null", "null"],
        ["an array", '["error"]'],
        ["an error that is null", '{"error":null}'],
        ["an error that is an array", '{"error":["not_found_error"]}'],
        ["an error that is a string", '{"error":"model_not_found"}'],
        ["a bare not_found_error with no message", JSON.stringify({ error: { type: "not_found_error" } })],
        ["a not_found_error whose message does not name the model", JSON.stringify({ error: { type: "not_found_error", message: "no such route" } })],
    ])("%s stays ambiguous", async (_name, body) => {
        expect(await ping(body)).toEqual({ kind: "ambiguous", status: 404, excerpt: body });
    });
});

describe("detectedGatewayURL", () => {
    test("a settings URL beside a helper is offered", () => {
        const d = detectCredentialHelperFrom(null, "company-code token", false, "https://gw.corp");
        expect(detectedGatewayURL(d, snapshot())).toBe("https://gw.corp");
    });

    test("settings URL wins over a shell ANTHROPIC_BASE_URL", () => {
        const d = detectCredentialHelperFrom("/opt/mint-token", null, false, "https://gw.corp");
        expect(detectedGatewayURL(d, snapshot({ anthropicBaseURL: "https://other.example" }))).toBe("https://gw.corp");
    });

    test("a key-less shell ANTHROPIC_BASE_URL is offered when a credential signal exists", () => {
        const d = detectCredentialHelperFrom(null, null, true);
        expect(detectedGatewayURL(d, snapshot({ anthropicBaseURL: "https://gw.corp" }))).toBe("https://gw.corp");
    });

    test("no credential signal → no offer, even with URLs present (nothing could authenticate it)", () => {
        const d = detectCredentialHelperFrom(null, null, false, "https://gw.corp");
        expect(detectedGatewayURL(d, snapshot({ anthropicBaseURL: "https://gw.corp" }))).toBeNull();
    });

    test("credential signals without any URL → no offer", () => {
        const d = detectCredentialHelperFrom("/opt/mint-token", null, false);
        expect(detectedGatewayURL(d, snapshot())).toBeNull();
    });
});

// The setup validation probe: run the source once, then a cheap authenticated GET {baseURL}/models.
// A stubbed fetch drives the HTTP outcomes; the credential command is a real deterministic shell command.
describe("probeCredentialSource", () => {
    /** A recording fetch serving per-route responses; keys are URL path suffixes. Unmapped routes 404. */
    function routeFetch(routes: Record<string, () => Response>): {
        doFetch: (url: string, init: RequestInit) => Promise<Response>;
        calls: { url: string; method: string; headers: Headers; body: string | null }[];
    } {
        const calls: { url: string; method: string; headers: Headers; body: string | null }[] = [];
        return {
            calls,
            doFetch: (url, init) => {
                calls.push({ url, method: init.method ?? "GET", headers: new Headers(init.headers), body: typeof init.body === "string" ? init.body : null });
                const route = Object.keys(routes).find((suffix) => url.endsWith(suffix));
                return Promise.resolve(route !== undefined ? present(routes[route])() : new Response(null, { status: 404 }));
            },
        };
    }

    test("a 2xx /models carries the release time of each listed id, and a bad date costs that id's date only", async () => {
        const { doFetch } = routeFetch({
            "/models": () =>
                Response.json({
                    data: [
                        { id: "claude-opus-5-5", created_at: "2026-09-21T00:00:00Z" },
                        { id: "gpt-5", created: 1_700_000_000 },
                        { id: "claude-3-haiku-20240307", created_at: "1970-01-01T00:00:00Z" },
                        { id: "claude-bad-date", created_at: { nested: true } },
                    ],
                }),
        });
        const result = await probeCredentialSource(
            "https://api.anthropic.com/v1",
            "anthropic",
            { kind: "command", command: "printf tok-123", scheme: "x-api-key" },
            "claude-sonnet-5",
            doFetch,
        );
        const value = result._unsafeUnwrap();
        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") {
            expect(value.listedModels).toEqual([
                { id: "claude-opus-5-5", created: Date.parse("2026-09-21T00:00:00Z") / 1000 },
                { id: "gpt-5", created: 1_700_000_000 },
                { id: "claude-3-haiku-20240307" },
                { id: "claude-bad-date" },
            ]);
        }
    });

    test("a 2xx /models validates, sends the scheme + version headers, and returns the listed ids", async () => {
        const { doFetch, calls } = routeFetch({ "/models": () => Response.json({ data: [{ id: "claude-sonnet-5" }, { id: "claude-haiku-4-5" }] }) });
        const result = await probeCredentialSource(
            "https://api.anthropic.com/v1",
            "anthropic",
            { kind: "command", command: "printf tok-123", scheme: "x-api-key" },
            "claude-sonnet-5",
            doFetch,
        );
        const value = result._unsafeUnwrap();
        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") {
            expect(value.listedModels).toEqual([{ id: "claude-sonnet-5" }, { id: "claude-haiku-4-5" }]);
            expect(value.validatedModel).toBeNull(); // rung 1 validated the credential, not a model
        }
        expect(calls).toHaveLength(1);
        expect(present(calls[0]).url).toBe("https://api.anthropic.com/v1/models");
        expect(present(calls[0]).headers.get("x-api-key")).toBe("tok-123");
        expect(present(calls[0]).headers.get("anthropic-version")).toBe("2023-06-01");
    });

    test("a 401 on /models fails the probe with a message naming the scheme (the bad-config gate)", async () => {
        const { doFetch } = routeFetch({ "/models": () => new Response(null, { status: 401 }) });
        const result = await probeCredentialSource(
            "https://gw.corp/v1",
            "openai-compatible",
            { kind: "command", command: "printf gw-tok", scheme: "bearer" },
            "gpt-5",
            doFetch,
        );
        expect(result._unsafeUnwrapErr().message).toContain("bearer");
    });

    test("a 404 /models escalates to the messages ping; a 200 ping passes with the model validated (the enterprise-gateway shape)", async () => {
        const { doFetch, calls } = routeFetch({
            "/models": () => new Response(null, { status: 404 }),
            "/messages": () => Response.json({ type: "message" }),
        });
        const result = await probeCredentialSource(
            "https://gw.corp/v1",
            "anthropic",
            { kind: "command", command: "printf gw-tok", scheme: "bearer" },
            "claude-sonnet-5",
            doFetch,
        );
        const value = result._unsafeUnwrap();
        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") expect(value.validatedModel).toBe("claude-sonnet-5");
        // The ping is protocol-shaped: POST {baseURL}/messages, bearer + version headers, max_tokens 1.
        expect(present(calls[1]).url).toBe("https://gw.corp/v1/messages");
        expect(present(calls[1]).method).toBe("POST");
        expect(present(calls[1]).headers.get("authorization")).toBe("Bearer gw-tok");
        expect(present(calls[1]).headers.get("x-api-key")).toBeNull();
        expect(present(calls[1]).headers.get("anthropic-version")).toBe("2023-06-01");
        expect(parsedJson(present(present(calls[1]).body), z.json())).toEqual({
            model: "claude-sonnet-5",
            max_tokens: 1,
            messages: [{ role: "user", content: "ping" }],
        });
    });

    test("an openai-compatible ping targets /chat/completions", async () => {
        const { doFetch, calls } = routeFetch({
            "/models": () => new Response(null, { status: 404 }),
            "/chat/completions": () => Response.json({ choices: [] }),
        });
        const result = await probeCredentialSource(
            "https://gw.corp/v1",
            "openai-compatible",
            { kind: "command", command: "printf gw-tok", scheme: "bearer" },
            "gpt-5",
            doFetch,
        );
        expect(result._unsafeUnwrap().outcome).toBe("pass");
        expect(present(calls[1]).url).toBe("https://gw.corp/v1/chat/completions");
        expect(present(calls[1]).headers.get("anthropic-version")).toBeNull();
    });

    test("a definite model-not-found on the ping still passes the CREDENTIAL probe (auth + routing proven)", async () => {
        const { doFetch } = routeFetch({
            "/models": () => new Response(null, { status: 404 }),
            "/messages": () => Response.json({ error: { type: "not_found_error", message: "model: nope-1" } }, { status: 404 }),
        });
        const result = await probeCredentialSource(
            "https://gw.corp/v1",
            "anthropic",
            { kind: "command", command: "printf gw-tok", scheme: "bearer" },
            "nope-1",
            doFetch,
        );
        const value = result._unsafeUnwrap();
        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") expect(value.validatedModel).toBeNull(); // the model itself was NOT validated
    });

    test("a 401 on the ping fails; a non-standard rejection (500 invalid token) is AMBIGUOUS with the excerpt", async () => {
        const auth = { kind: "command", command: "printf gw-tok", scheme: "bearer" } as const;
        const unauthorized = routeFetch({ "/models": () => new Response(null, { status: 404 }), "/messages": () => new Response(null, { status: 401 }) });
        expect((await probeCredentialSource("https://gw.corp/v1", "anthropic", auth, "m", unauthorized.doFetch))._unsafeUnwrapErr().message).toContain(
            "bearer",
        );
        const weird = routeFetch({
            "/models": () => new Response(null, { status: 404 }),
            "/messages": () => new Response("invalid token", { status: 500 }),
        });
        const value = (await probeCredentialSource("https://gw.corp/v1", "anthropic", auth, "m", weird.doFetch))._unsafeUnwrap();
        expect(value.outcome).toBe("ambiguous");
        if (value.outcome === "ambiguous") {
            expect(value.status).toBe(500);
            expect(value.excerpt).toBe("invalid token");
        }
    });

    test("a credential that produces no token fails BEFORE any fetch (the command/env cause)", async () => {
        const { doFetch, calls } = routeFetch({ "/models": () => new Response(null, { status: 200 }) });
        // `true` exits 0 with empty stdout → command_empty_output, so the endpoint is never contacted.
        const result = await probeCredentialSource(
            "https://api.anthropic.com/v1",
            "anthropic",
            { kind: "command", command: "true", scheme: "x-api-key" },
            "claude-sonnet-5",
            doFetch,
        );
        expect(result.isErr()).toBe(true);
        expect(calls).toHaveLength(0);
    });
});

describe("directModelPrefill", () => {
    test("the ranked listing wins over the conventional default, which wins over the empty free-text prompt", () => {
        // gpt ranks below claude in the family preference, so the claude id is the top-ranked pre-fill.
        expect(directModelPrefill([{ id: "gpt-5" }, { id: "claude-sonnet-5" }], "anthropic")).toBe("claude-sonnet-5");
        expect(directModelPrefill(null, "anthropic")).toBe("claude-sonnet-5");
        expect(directModelPrefill([], "google")).toBe("gemini-2.5-pro");
        // No listing and no convention for the slug: no guess at all.
        expect(directModelPrefill(null, "my-corp-gateway")).toBe("");
    });

    test("the direct setup pre-fills the newest listed model", () => {
        const listed = [
            { id: "claude-3-haiku-20240307", created: Date.parse("2024-03-07T00:00:00Z") / 1000 },
            { id: "claude-opus-5-5", created: Date.parse("2026-09-21T00:00:00Z") / 1000 },
        ];
        expect(directModelPrefill(listed, "anthropic")).toBe("claude-opus-5-5");
        expect(directModelPrefill([...listed].reverse(), "anthropic")).toBe("claude-opus-5-5");
    });
});

describe("collectDirectModel", () => {
    /** Deps whose collaborators record; overrides shape each case. */
    function harness(overrides: Partial<DirectModelDeps> = {}): { deps: DirectModelDeps; written: string[]; prompts: (string | null)[] } {
        const written: string[] = [];
        const prompts: (string | null)[] = [];
        const deps: DirectModelDeps = {
            prefill: "claude-sonnet-5",
            validatedModel: null,
            promptModel: (prefill, retryDetail) => {
                prompts.push(retryDetail);
                return Promise.resolve(prefill);
            },
            validate: () => Promise.resolve({ kind: "pass" }),
            confirmSave: () => Promise.resolve(false),
            writeBoth: (model) => {
                written.push(model);
                return ok(undefined);
            },
            warn: () => {},
            success: () => {},
            ...overrides,
        };
        return { deps, written, prompts };
    }

    test("a validated pick persists to both agents via the injected write", async () => {
        const { deps, written } = harness();
        await collectDirectModel(deps);
        expect(written).toEqual(["claude-sonnet-5"]);
    });

    test("a pick matching the probe-validated model skips re-validation", async () => {
        let validations = 0;
        const { deps, written } = harness({
            validatedModel: "claude-sonnet-5",
            validate: () => {
                validations += 1;
                return Promise.resolve({ kind: "pass" });
            },
        });
        await collectDirectModel(deps);
        expect(validations).toBe(0);
        expect(written).toEqual(["claude-sonnet-5"]);
    });

    test("no validation capability persists the pick unvalidated", async () => {
        const { deps, written } = harness({ validate: null });
        await collectDirectModel(deps);
        expect(written).toEqual(["claude-sonnet-5"]);
    });

    test("a definite model-not-found re-prompts with the endpoint's rejection, then the corrected pick persists", async () => {
        const entries = ["nope-1", "claude-sonnet-5"];
        const { deps, written, prompts } = harness({
            promptModel: (_prefill, retryDetail) => {
                prompts.push(retryDetail);
                return Promise.resolve(present(entries.shift()));
            },
            validate: (model) =>
                Promise.resolve(model === "nope-1" ? { kind: "model_not_found", excerpt: `{"error":{"message":"model: nope-1"}}` } : { kind: "pass" }),
        });
        await collectDirectModel(deps);
        expect(written).toEqual(["claude-sonnet-5"]);
        expect(prompts).toEqual([null, `{"error":{"message":"model: nope-1"}}`]); // the rejection rides into the re-prompt
    });

    test("an ambiguous validation persists on save-anyway and re-prompts on decline", async () => {
        const accepted = harness({
            validate: () => Promise.resolve({ kind: "ambiguous", status: 500, excerpt: "invalid token" }),
            confirmSave: () => Promise.resolve(true),
        });
        await collectDirectModel(accepted.deps);
        expect(accepted.written).toEqual(["claude-sonnet-5"]);

        let declines = 1;
        const declined = harness({
            validate: () => Promise.resolve({ kind: "ambiguous", status: 500, excerpt: "invalid token" }),
            confirmSave: () => Promise.resolve(declines-- <= 0), // decline once, accept the retry
        });
        await collectDirectModel(declined.deps);
        expect(declined.prompts).toHaveLength(2);
        expect(declined.written).toEqual(["claude-sonnet-5"]);
    });
});

// The config-writing tests round-trip through the real readConfig()/writeConfig() surface against the
// sandboxed env.configPath (set by the test preload). Guard first, in the hooks: at the monorepo root
// that path is the developer's REAL config.json (data-loss guard — test_support/sandbox.ts).
describe("connection config writes", () => {
    beforeEach(() => {
        assertTestSandbox(env.configPath);
    });

    afterEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    // `readConfig().models` is `unknown` (validated downstream); read it as a record to inspect what
    // the setup writers persisted.
    function readModels(): Record<string, unknown> {
        return recordOrEmpty(readConfig().models);
    }

    test("recordCliproxyProvider maps the account kind to its provider slug", () => {
        // _unsafeUnwrap throws on an Err (a test file may — an unexpected write failure IS the failure).
        recordCliproxyProvider("claude")._unsafeUnwrap();
        expect(readModels().connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
    });

    test("every account kind maps to the documented slug", () => {
        recordCliproxyProvider("openai")._unsafeUnwrap();
        expect(readModels().connection).toEqual({ mode: "cliproxy", provider: "openai" });
    });

    test("re-authenticating a different account kind rewrites the provider slug", () => {
        recordCliproxyProvider("claude")._unsafeUnwrap();
        expect(readModels().connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
        recordCliproxyProvider("openai")._unsafeUnwrap();
        expect(readModels().connection).toEqual({ mode: "cliproxy", provider: "openai" });
    });

    test("recording is spread-preserving — other config keys and other models keys survive", () => {
        // A pre-existing sibling inside the models block (the `agents` block, opaque to the connection
        // writer) and an unrelated top-level key must both survive the connection rewrite.
        seedConfig({ telemetry: true, models: { agents: { chat: "x" }, connection: { mode: "cliproxy", provider: "openai" } } });
        recordCliproxyProvider("claude")._unsafeUnwrap();
        expect(readConfig().telemetry).toBe(true);
        expect(readModels().agents).toEqual({ chat: "x" });
        expect(readModels().connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
    });

    test("writeDirectConnection persists mode/provider/baseURL and omits protocol when unset", () => {
        writeDirectConnection({ provider: "openai", baseURL: "https://api.openai.com/v1" })._unsafeUnwrap();
        expect(readModels().connection).toEqual({ mode: "direct", provider: "openai", baseURL: "https://api.openai.com/v1" });
    });

    test("writeDirectConnection persists an explicit protocol override", () => {
        writeDirectConnection({ provider: "anthropic", baseURL: "https://gw.example/v1", protocol: "openai-compatible" })._unsafeUnwrap();
        expect(readModels().connection).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://gw.example/v1",
            protocol: "openai-compatible",
        });
    });

    test("an adopted ecosystem connection persists to config with no key material", () => {
        // Adopt an anthropic env, write it, and assert config.json carries the three non-secret fields and
        // no key: the whole config text must not contain any key-shaped material.
        const conn = adoptedConnection("anthropic", snapshot({ anthropicApiKeySet: true, anthropicBaseURL: "https://api.anthropic.com" }));
        writeDirectConnection(conn)._unsafeUnwrap();
        expect(readModels().connection).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            protocol: "anthropic",
        });
        const configText = JSON.stringify(readConfig());
        expect(configText.toLowerCase()).not.toContain("apikey");
        expect(configText).not.toContain("ANTHROPIC_API_KEY");
    });

    test("writeDirectConnection writes only endpoint facts (no secret key) and preserves models siblings", () => {
        seedConfig({ telemetry: false, models: { agents: { chat: "y" } } });
        writeDirectConnection({ provider: "deepseek", baseURL: "https://api.deepseek.com/v1" })._unsafeUnwrap();
        expect(readModels().agents).toEqual({ chat: "y" });
        // The written connection carries exactly mode/provider/baseURL — no apiKey/token field. The
        // direct-mode secret lives only in INFLEXA_MODEL_API_KEY, never in config.
        expect(Object.keys(recordOrEmpty(readModels().connection)).sort()).toEqual(["baseURL", "mode", "provider"]);
    });

    test.each([
        ["a string", "text"],
        ["an array", ["a", "b"]],
        ["null", null],
    ])("a `models` block that is %s starts clean, and the connection lands beside no stray keys", (_name, models) => {
        seedConfig({ telemetry: false, models });
        writeDirectConnection({ provider: "deepseek", baseURL: "https://api.deepseek.com/v1" })._unsafeUnwrap();
        expect(Object.keys(readModels())).toEqual(["connection"]);

        seedConfig({ telemetry: false, models });
        recordCliproxyProvider("claude")._unsafeUnwrap();
        expect(readModels()).toEqual({ connection: { mode: "cliproxy", provider: "anthropic" } });
    });

    test("writeDirectConnection persists a command credential source ({command, scheme}) and no token", () => {
        writeDirectConnection({
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            protocol: "anthropic",
            auth: { kind: "command", command: "/opt/mint-token", scheme: "x-api-key" },
        })._unsafeUnwrap();
        expect(readModels().connection).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            protocol: "anthropic",
            auth: { kind: "command", command: "/opt/mint-token", scheme: "x-api-key" },
        });
        // The whole config text carries the command + scheme but never a token value.
        const configText = JSON.stringify(readConfig());
        expect(configText).toContain("/opt/mint-token");
        expect(configText.toLowerCase()).not.toContain('token":"sk-');
    });

    test("writeDirectConnection persists an env-bearer credential source with no token", () => {
        writeDirectConnection({
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            auth: { kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" },
        })._unsafeUnwrap();
        const connection = recordOrEmpty(readModels().connection);
        expect(connection.auth).toEqual({ kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" });
        // Only the variable NAME is stored — never a resolved token value.
        expect(JSON.stringify(connection)).not.toContain("sk-ant");
    });
});

// The persist-only-explicit rule for the Postgres prompt: config.json is shared by both build channels,
// so only a value that DIFFERS from its default is persisted, and the block is rebuilt fresh each run — an
// accepted default writes nothing, and a re-accept heals a default an earlier run froze. The port test is
// reserved-ness (8432 AND 8434), not "equals this channel's default", so setup on either channel drops
// either channel's default. Tested via the pure helper (the prompt itself is a clack TTY flow).
describe("explicitPostgresFields — persist-only-explicit", () => {
    // The all-defaults connection for a given default port — what a fully-accepted prompt yields.
    function defaults(port: number): PostgresConnection {
        return { host: "localhost", port, database: "inflexa", user: "inflexa", password: "inflexa" };
    }

    test("all defaults persist nothing — an empty block the caller drops entirely", () => {
        expect(explicitPostgresFields(defaults(env.postgresPort))).toEqual({});
    });

    test("a single custom field persists alone; accepted defaults (including the port) do not", () => {
        const conn = { ...defaults(env.postgresPort), password: "s3cret" };
        expect(explicitPostgresFields(conn)).toEqual({ password: "s3cret" });
    });

    test("a custom user, host, and non-default port each persist", () => {
        const conn: PostgresConnection = { host: "db.internal", port: 6000, database: "inflexa", user: "alice", password: "inflexa" };
        expect(explicitPostgresFields(conn)).toEqual({ host: "db.internal", port: 6000, user: "alice" });
    });

    test("this channel's default port drops (healing a frozen pin); a genuinely custom port persists", () => {
        // Re-accepting the prompt when a stale pin equalled the default rebuilds an empty port field.
        expect(explicitPostgresFields(defaults(env.postgresPort)).port).toBeUndefined();
        // A value that is not a channel default is a real choice, kept.
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 6000 }).port).toBe(6000);
    });

    test("the OTHER channel's default port also drops — a reserved value is never persisted from either channel", () => {
        // 8432 (prod default) and 8434 (dev default) are BOTH reserved. Persisting either from any channel
        // would pin one channel's default into the shared config.json and override the other's — the freeze
        // this filter prevents. So each is dropped regardless of which channel's process runs the filter.
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 8432 }).port).toBeUndefined();
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 8434 }).port).toBeUndefined();
    });
});

// A port that `INFLEXA_POSTGRES_PORT` names is an explicit choice of the shell, not of the config file, so setup must not
// copy it into `config.json`. `env` freezes the variable at import, thus a child process runs the helper with it set.
describe("explicitPostgresFields — the port of INFLEXA_POSTGRES_PORT", () => {
    const portsSchema = z.record(z.string(), z.number().nullable());

    /** The `port` that `explicitPostgresFields` keeps for each tried port, as `null` when it drops it, with `vars` set in the child. */
    async function keptPorts(vars: Record<string, string>, tried: readonly number[]): Promise<Record<string, number | null>> {
        const script = `
            const { explicitPostgresFields } = await import(${JSON.stringify(srcPath("modules/infra/setup.ts"))});
            const kept = {};
            for (const port of ${JSON.stringify(tried)}) {
                const explicit = explicitPostgresFields({ host: "localhost", port, database: "inflexa", user: "inflexa", password: "inflexa" });
                kept[port] = explicit.port ?? null;
            }
            console.log(JSON.stringify(kept));
        `;
        const run = await runStackChild(script, { vars });
        expect(run.stderr).toBe("");
        expect(run.exitCode).toBe(0);
        return parsedJson(run.stdout, portsSchema);
    }

    test("a port equal to the variable is dropped, and a different non-reserved port is persisted (scenario: Setup does not persist the port of the variable)", async () => {
        const kept = await keptPorts({ INFLEXA_POSTGRES_PORT: "9534" }, [9534, 9600, 5433]);
        expect(kept).toEqual({ "9534": null, "9600": 9600, "5433": 5433 });
    });

    test("the reserved ports are dropped with the variable set too", async () => {
        const kept = await keptPorts({ INFLEXA_POSTGRES_PORT: "9534" }, [8432, 8434]);
        expect(kept).toEqual({ "8432": null, "8434": null });
    });

    test("without the variable, the same port is a real choice and persists", async () => {
        const kept = await keptPorts({}, [9534, 9600]);
        expect(kept).toEqual({ "9534": 9534, "9600": 9600 });
    });

    test("an empty variable counts as not set, so its port persists", async () => {
        const kept = await keptPorts({ INFLEXA_POSTGRES_PORT: "" }, [9534]);
        expect(kept).toEqual({ "9534": 9534 });
    });

    test("another port variable does not drop a port: only the Postgres variable names the Postgres port", async () => {
        const kept = await keptPorts({ INFLEXA_CLIPROXY_PORT: "9418", INFLEXA_SEARXNG_PORT: "29538", INFLEXA_SERVER_PORT: "9536" }, [9418, 29538, 9536]);
        expect(kept).toEqual({ "9418": 9418, "29538": 29538, "9536": 9536 });
    });
});

// hasProviderCredential takes the dir as a parameter, so these run against plain temp dirs — no env
// sandbox involvement, no shared state.
describe("hasProviderCredential", () => {
    let dir: string;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "inflexa-cred-"));
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("a missing dir is unauthenticated (the ordinary never-logged-in state)", async () => {
        expect(await hasProviderCredential(join(dir, "absent"))).toBe(false);
    });

    test("a logs-only dir is unauthenticated — the vendor writes logs/ beside credentials", async () => {
        mkdirSync(join(dir, "logs"));
        expect(await hasProviderCredential(dir)).toBe(false);
    });

    test("an operator-disabled credential is unauthenticated", async () => {
        writeFileSync(join(dir, "claude-user@example.com.json"), JSON.stringify({ disabled: true, expired: "2099-01-01T00:00:00Z" }));
        expect(await hasProviderCredential(dir)).toBe(false);
    });

    test("a PAST expired timestamp does not fail the static check — the proxy refreshes access tokens", async () => {
        writeFileSync(join(dir, "claude-user@example.com.json"), JSON.stringify({ disabled: false, expired: "2020-01-01T00:00:00Z" }));
        expect(await hasProviderCredential(dir)).toBe(true);
    });

    test("an unparseable credential counts as present — the live probe adjudicates validity, not the parser", async () => {
        writeFileSync(join(dir, "claude-user@example.com.json"), "{not json");
        expect(await hasProviderCredential(dir)).toBe(true);
    });

    test("dotfiles and non-json entries never count", async () => {
        mkdirSync(join(dir, "logs"));
        writeFileSync(join(dir, ".hidden.json"), "{}");
        writeFileSync(join(dir, "readme.txt"), "hi");
        expect(await hasProviderCredential(dir)).toBe(false);
    });
});

describe("providerKindForSlug", () => {
    test("maps recorded slugs back to their account kind and everything else to undefined", () => {
        expect(providerKindForSlug("anthropic")).toBe("claude");
        expect(providerKindForSlug("openai")).toBe("openai");
        expect(providerKindForSlug("deepseek")).toBeUndefined();
        expect(providerKindForSlug(undefined)).toBeUndefined();
    });
});

// The launch-gate policy matrix, driven through injected seams — no terminal, container runtime, or
// clack involved. `probes` is consumed in order so each call observes the scripted next outcome. The
// re-login is now a confirmable prompt (confirmRelogin), recorded as "confirm" so accept/decline are
// pinned; the four non-verdict outcomes (unobservable, cooling_down, client_key_drift, empty_at_deadline)
// must all warn-and-proceed and NEVER reach "relogin".
describe("ensureLiveCredential", () => {
    type Probe = Awaited<ReturnType<Parameters<typeof ensureLiveCredential>[0]["probe"]>>;

    // `confirmResult` decides accept (true) vs decline (false) while ALWAYS recording the "confirm" step,
    // so the decline path is scripted without overriding the seam (a bare override would drop the record).
    function scripted(probes: Probe[], over: Partial<Parameters<typeof ensureLiveCredential>[0]> = {}, confirmResult = true) {
        const calls: string[] = [];
        const deps: Parameters<typeof ensureLiveCredential>[0] = {
            probe: () => {
                calls.push("probe");
                return Promise.resolve(probes.shift() ?? { kind: "ok" });
            },
            confirmRelogin: () => {
                calls.push("confirm");
                return Promise.resolve(confirmResult);
            },
            relogin: () => {
                calls.push("relogin");
                return Promise.resolve(true);
            },
            restartProxy: () => {
                calls.push("restart");
                return Promise.resolve(ok<undefined, { message: string }>(undefined));
            },
            isInteractive: () => true,
            // Not recorded: announcing is narration, not a policy step, and asserting it would pin the
            // wording of every re-login message into the matrix below.
            announce: () => {},
            warn: () => {
                calls.push("warn");
            },
            ...over,
        };
        return { deps, calls };
    }

    test("a healthy probe proceeds without touching the login", async () => {
        const { deps, calls } = scripted([{ kind: "ok" }]);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe"]);
    });

    test("an unobservable probe (outage, timeout, cold container) warns and proceeds — never blocks launch", async () => {
        const { deps, calls } = scripted([{ kind: "unobservable", detail: "HTTP 503" }]);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe", "warn"]);
    });

    test("a cooldown warns and proceeds without ever offering a login (a healthy credential must not be churned)", async () => {
        const { deps, calls } = scripted([{ kind: "cooling_down" }]);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe", "warn"]);
    });

    test("an empty-at-deadline (ambiguous) warns naming both causes and proceeds — never a login", async () => {
        const { deps, calls } = scripted([{ kind: "empty_at_deadline" }]);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe", "warn"]);
    });

    test("a client-key drift warns naming inflexa setup and proceeds — a re-login cannot fix it", async () => {
        const warnings: string[] = [];
        const { deps, calls } = scripted([{ kind: "client_key_drift" }], { warn: (m) => warnings.push(m) });
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe"]); // warn is redirected to `warnings`, so it is absent from calls
        expect(warnings[0]).toContain("inflexa setup");
    });

    test("a 401 on a non-TTY fails as a sign-in error that names `inflexa up`, the command that signs in", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }], { isInteractive: () => false });
        const error = (await ensureLiveCredential(deps))._unsafeUnwrapErr();
        expect(error.message).toContain("Run `inflexa up` in a terminal");
        expect(error.signInRequired).toBe(true);
        expect(calls).toEqual(["probe"]);
    });

    test("a 401 on a TTY OFFERS the login, and accepting drives re-login → restart → re-probe, then proceeds", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }, { kind: "ok" }]);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe", "confirm", "relogin", "restart", "probe"]);
    });

    test("declining the offered re-login warns and proceeds — no login, no restart, no re-probe", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }], {}, false);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe", "confirm", "warn"]);
    });

    test("an incomplete re-login fails without restarting or re-probing", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }], { relogin: () => Promise.resolve(false) });
        const result = await ensureLiveCredential(deps);
        expect(result.isErr() ? result.error.message : "").toContain("didn't complete");
        expect(calls).toEqual(["probe", "confirm"]);
    });

    test("a failed proxy restart fails rather than re-probing a proxy that never saw the fresh login", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }], {
            restartProxy: () => Promise.resolve(err({ message: "compose exploded" })),
        });
        const result = await ensureLiveCredential(deps);
        expect(result.isErr() ? result.error.message : "").toContain("restart");
        expect(calls).toEqual(["probe", "confirm", "relogin"]);
    });

    test("a second 401 after re-login fails hard naming both remaining causes", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }, { kind: "unauthorized" }]);
        const result = await ensureLiveCredential(deps);
        expect(result.isErr() ? result.error.message : "").toContain("Still unauthorized");
        expect(calls).toEqual(["probe", "confirm", "relogin", "restart", "probe"]);
    });

    test("an unobservable re-probe after re-login warns and proceeds", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }, { kind: "unobservable", detail: "HTTP 502" }]);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe", "confirm", "relogin", "restart", "probe", "warn"]);
    });

    test("an ambiguous re-probe after re-login warns and proceeds — the post-bounce empty window is never a hard fail", async () => {
        const { deps, calls } = scripted([{ kind: "unauthorized" }, { kind: "empty_at_deadline" }]);
        expect((await ensureLiveCredential(deps)).isOk()).toBe(true);
        expect(calls).toEqual(["probe", "confirm", "relogin", "restart", "probe", "warn"]);
    });
});

// How a raw attempt becomes a verdict the policy above can act on. These are the seams where a misread
// used to turn the launch gate into a spurious re-login: an answering-but-cold-boot empty list read as a
// dead credential, and a client-key-middleware 401 read as a provider rejection.
describe("launchProgress", () => {
    test("with no TTY on the output, a launch step prints plain lines and no animation frames", async () => {
        const chunks: string[] = [];
        const output = new Writable({
            write(chunk: Buffer | string, _encoding, done): void {
                chunks.push(String(chunk));
                done();
            },
        });
        const progress = launchProgress(output);
        progress.start("Verifying provider login");
        await Promise.sleep(300);
        progress.stop("Provider login verified");

        expect(chunks.join("")).toBe("Verifying provider login...\nProvider login verified\n");
    });
});

describe("classifyModelResolution", () => {
    test("an empty model list is NOT a verdict — it is `not_ready`, waited out for the auth-registration window", () => {
        expect(classifyModelResolution({ type: "no_models" })).toEqual({ kind: "not_ready" });
    });

    test("a 401 from /models is a client-key drift (middleware-only), never a provider-credential verdict", () => {
        expect(classifyModelResolution({ type: "proxy_unreachable", detail: "HTTP 401" })).toEqual({ kind: "client_key_drift" });
    });

    test("a cooldown from model resolution stays a cooldown, not an outage", () => {
        expect(classifyModelResolution({ type: "cooling_down" })).toEqual({ kind: "cooling_down" });
    });

    test("a served status that is not 401 is unobservable — a fault, but not one about the credential", () => {
        expect(classifyModelResolution({ type: "proxy_unreachable", detail: "HTTP 503" })).toEqual({
            kind: "unobservable",
            detail: "proxy_unreachable: HTTP 503",
        });
    });

    test("silence is unreachable, NOT unobservable — it is the retryable one", () => {
        // The shape resolveModelId reports for a refused connection (see its own tests).
        expect(classifyModelResolution({ type: "proxy_unreachable", detail: "socket hang up" })).toEqual({
            kind: "unreachable",
            detail: "socket hang up",
        });
    });

    test("a missing client key is unobservable — nothing was asked, so nothing was learned", () => {
        expect(classifyModelResolution({ type: "proxy_key_missing" })).toEqual({ kind: "unobservable", detail: "proxy_key_missing" });
    });
});

// The readiness wait the probe has instead of a health endpoint. Budget/pause are injected so these
// run in milliseconds rather than the production 10s.
describe("retryWhileUnreachable", () => {
    test("retries silence until the proxy answers, then returns that verdict", async () => {
        const outcomes: ProbeAttempt[] = [{ kind: "unreachable", detail: "ECONNREFUSED" }, { kind: "unreachable", detail: "ECONNREFUSED" }, { kind: "ok" }];
        let tries = 0;
        const result = await retryWhileUnreachable(
            () => {
                tries++;
                return Promise.resolve(outcomes.shift() ?? { kind: "ok" });
            },
            1_000,
            1,
        );
        expect(result).toEqual({ kind: "ok" });
        expect(tries).toBe(3);
    });

    test("a 401 behind a cold container is still caught — the wait does not swallow the verdict it exists to reach", async () => {
        const outcomes: ProbeAttempt[] = [{ kind: "unreachable", detail: "ECONNREFUSED" }, { kind: "unauthorized" }];
        const result = await retryWhileUnreachable(() => Promise.resolve(outcomes.shift() ?? { kind: "ok" }), 1_000, 1);
        expect(result).toEqual({ kind: "unauthorized" });
    });

    test("a proxy silent past the budget degrades to unobservable — warn and proceed, never block", async () => {
        const result = await retryWhileUnreachable(() => Promise.resolve({ kind: "unreachable", detail: "ECONNREFUSED" }), 5, 1);
        expect(result).toEqual({ kind: "unobservable", detail: "ECONNREFUSED" });
    });

    test("an answering proxy is never paced — one try, no wait", async () => {
        let tries = 0;
        const result = await retryWhileUnreachable(() => {
            tries++;
            return Promise.resolve({ kind: "unauthorized" });
        });
        expect(result).toEqual({ kind: "unauthorized" });
        expect(tries).toBe(1);
    });

    test("a not_ready (answering, auth not yet registered) is retried like silence until the list populates, then returns that verdict", async () => {
        // The cold-boot window: an empty list, then the registered proxy's real verdict. Interleave an
        // unreachable try to prove both "keep waiting" kinds retry under the one budget.
        const outcomes: ProbeAttempt[] = [
            { kind: "not_ready" },
            { kind: "unreachable", detail: "ECONNREFUSED" },
            { kind: "not_ready" },
            { kind: "unauthorized" },
        ];
        let tries = 0;
        const result = await retryWhileUnreachable(
            () => {
                tries++;
                return Promise.resolve(outcomes.shift() ?? { kind: "ok" });
            },
            1_000,
            1,
        );
        expect(result).toEqual({ kind: "unauthorized" });
        expect(tries).toBe(4);
    });

    test("a list still empty at the deadline is the ambiguous empty_at_deadline — never a login, and distinct from an outage's unobservable", async () => {
        const result = await retryWhileUnreachable(() => Promise.resolve({ kind: "not_ready" }), 5, 1);
        expect(result).toEqual({ kind: "empty_at_deadline" });
    });
});

// askProxy's 503 discrimination: a served 503 carrying the proxy's `auth_unavailable` cooldown body is a
// distinct `cooling_down` outcome (never a login), while any other 503 (or an unparseable body) stays on
// the generic unobservable path. Global-fetch stub — askProxy issues a real /messages POST.
describe("askProxy — 503 cooldown discrimination", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    function stubStatus(status: number, body: string): void {
        globalThis.fetch = fakeFetch(respondWith(body, { status }));
    }

    test("a 503 carrying the proxy's auth_unavailable marker is `cooling_down`", async () => {
        stubStatus(
            503,
            JSON.stringify({
                type: "error",
                error: { type: "api_error", message: "auth_unavailable: no auth available (providers=claude, model=claude-x); check credentials" },
            }),
        );
        expect(await askProxy("sk-x", "claude-x")).toEqual({ kind: "cooling_down" });
    });

    test("a 503 whose body carries no recognized marker stays unobservable — the generic warn-and-proceed path", async () => {
        stubStatus(503, JSON.stringify({ type: "error", error: { type: "api_error", message: "upstream temporarily unavailable" } }));
        expect(await askProxy("sk-x", "claude-x")).toEqual({ kind: "unobservable", detail: "HTTP 503" });
    });

    test("a 503 with a non-JSON body degrades to unobservable, never a throw", async () => {
        stubStatus(503, "Service Unavailable");
        expect(await askProxy("sk-x", "claude-x")).toEqual({ kind: "unobservable", detail: "HTTP 503" });
    });

    test("a 200 completion is ok; a 401 is the definite unauthorized verdict", async () => {
        stubStatus(200, "{}");
        expect(await askProxy("sk-x", "claude-x")).toEqual({ kind: "ok" });
        stubStatus(401, "nope");
        expect(await askProxy("sk-x", "claude-x")).toEqual({ kind: "unauthorized" });
    });
});

// Drives the `setup()` command through the repo's spyOn seam pattern (mirroring compose.test.ts's
// "entry-point wiring" block): the runtime gate and the embedding step are stubbed, so no real
// container runtime is spawned and no real model is acquired. These assert that an ANSWERED
// embedding mode is configured AHEAD of the runtime gate (so an air-gapped host with no ready runtime
// still configures embeddings), and the in-flow embedding step does not run a second time.
/** The executor of an engine in a VM: the stub of the engine probe for each setup run that reaches it. */
const VM_EXECUTOR: container.DetectedExecutor = { executor: { kind: "vm", bindOwnership: "masked" }, ociRuntime: undefined, podmanVersion: undefined };

describe("setup() — an answered embedding mode runs ahead of the runtime gate", () => {
    const spies: { mockRestore: () => void }[] = [];

    beforeEach(() => {
        assertTestSandbox(env.configPath);
    });
    afterEach(() => {
        for (const s of spies.splice(0)) s.mockRestore();
        // setup() sets process.exitCode as a global side effect; reset so it never leaks to sibling tests.
        process.exitCode = 0;
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    test("an answered --embeddings mode is configured even when NO container runtime is ready", async () => {
        // mockImplementation (not mockResolvedValue) so the returned Result is consumed, per the neverthrow
        // must-use-result rule (same reasoning as compose.test.ts's wiring block).
        const embedSpy = spyOn(embeddingSetup, "runEmbeddingSetup").mockImplementation(() => Promise.resolve(ok(undefined)));
        const runtimeSpy = spyOn(container, "firstReadyRuntime").mockImplementation(() =>
            Promise.resolve(err(new container.ContainerRuntimeError("no usable runtime"))),
        );
        spies.push(embedSpy, runtimeSpy);

        await setup({ auth: false, start: false, force: false, postgres: true, yes: true, flags: { embeddings: "local" } });

        // The embedding step ran (hoisted ahead of the gate) with the answered mode — configured despite
        // the dead runtime — and it receives the whole answer block, values included.
        expect(embedSpy).toHaveBeenCalledTimes(1);
        const [interactive, answers] = present(embedSpy.mock.calls[0]);
        expect(interactive).toBe(false); // `--yes` withdraws the terminal, so the step may not prompt
        expect(answers?.mode).toBe("local");
        expect(answers?.validate).toBe(true);
        // ...and setup still reports the missing runtime and takes the failure exit (the remainder genuinely
        // needs a runtime).
        expect(runtimeSpy).toHaveBeenCalledTimes(1);
        expect(process.exitCode).toBe(1);
    });

    test("a config-file embedding mode (no flag) fires the same pre-gate", async () => {
        // The reorder is keyed on the RESOLVED answer, so the file front-end reaches it identically — the
        // regression this pins is a pre-gate that only ever looked at `--embeddings`.
        const dir = mkdtempSync(join(tmpdir(), "inflexa-answers-"));
        const answersPath = join(dir, "fleet.yml");
        writeFileSync(answersPath, "embedding:\n  mode: local\n");

        const embedSpy = spyOn(embeddingSetup, "runEmbeddingSetup").mockImplementation(() => Promise.resolve(ok(undefined)));
        const runtimeSpy = spyOn(container, "firstReadyRuntime").mockImplementation(() =>
            Promise.resolve(err(new container.ContainerRuntimeError("no usable runtime"))),
        );
        spies.push(embedSpy, runtimeSpy);

        await setup({ auth: false, start: false, force: false, postgres: true, yes: true, flags: { config: answersPath } });
        rmSync(dir, { recursive: true, force: true });

        expect(embedSpy).toHaveBeenCalledTimes(1);
        expect(present(embedSpy.mock.calls[0])[1]?.mode).toBe("local");
        expect(process.exitCode).toBe(1);
    });

    test("with a ready runtime and an answered mode, the embedding step runs exactly once", async () => {
        const embedSpy = spyOn(embeddingSetup, "runEmbeddingSetup").mockImplementation(() => Promise.resolve(ok(undefined)));
        spies.push(embedSpy);
        spies.push(spyOn(container, "firstReadyRuntime").mockImplementation(() => Promise.resolve(ok(container.runtimes.docker))));
        spies.push(spyOn(container, "resolveSandboxExecutor").mockImplementation(() => Promise.resolve(ok(VM_EXECUTOR))));

        // postgres:false skips the compose/engine block (which would spawn a real runtime); the flow still
        // runs past the in-flow embedding site so its guard is exercised.
        await setup({ auth: false, start: false, force: false, postgres: false, yes: true, flags: { embeddings: "local" } });

        // Called exactly once — the answered step ahead of the gate; the in-flow site is guarded and skipped.
        expect(embedSpy).toHaveBeenCalledTimes(1);
        expect(present(embedSpy.mock.calls[0])[1]?.mode).toBe("local");
    });
});

/** Write a setup-shaped proxy config carrying `key`, so `readApiKey` (which reads a REAL file) resolves. */
function writeProxyKey(key: string): void {
    assertTestSandbox(env.cliproxyConfigPath);
    mkdirSync(dirname(env.cliproxyConfigPath), { recursive: true });
    writeFileSync(env.cliproxyConfigPath, ["api-keys:", `  - "${key}"`, "port: 8317", ""].join("\n"));
}

// The election lives INSIDE resolveModelId, so the launch probe inherits it with no adaptation: a
// top-ranked candidate the credential cannot serve is walked past BEFORE the completion probe runs, so
// the probe verifies a model the credential can actually use. Global-fetch pattern (from models.test.ts)
// because the real /models → count_tokens → /messages path is under test.
describe("probeOnce — the election feeds the probe a servable model", () => {
    const realFetch = globalThis.fetch;

    beforeEach(() => {
        __resetModelCacheForTest();
        writeProxyKey("sk-probe");
    });
    afterEach(() => {
        globalThis.fetch = realFetch;
        __resetModelCacheForTest();
        assertTestSandbox(env.cliproxyConfigPath);
        rmSync(env.cliproxyConfigPath, { force: true });
    });

    test("an inaccessible top candidate is walked past, so the completion probe reads ok — not 'not verifiable'", async () => {
        // /models advertises two claude ids (newest ranks first by recency); the newest 404s the
        // count_tokens check, so the election walks to the older served one and the /messages completion 200s.
        globalThis.fetch = fakeFetch((url, init) =>
            Promise.try(() => {
                const target = fetchInputUrl(url);
                if (target.endsWith("/messages/count_tokens")) {
                    const model = requestedModel(init);
                    return model === "claude-new"
                        ? new Response(JSON.stringify({ error: { type: "not_found_error" } }), { status: 404 })
                        : new Response("{}", { status: 200 });
                }
                if (target.endsWith("/messages")) return new Response("{}", { status: 200 });
                return new Response(
                    JSON.stringify({
                        data: [
                            { id: "claude-new", created: 200 },
                            { id: "claude-old", created: 100 },
                        ],
                    }),
                );
            }),
        );

        expect(await probeOnce()).toEqual({ kind: "ok" });
    });
});

// The launch gate's stale-pin warning: warn — NEVER block — when an explicitly-pinned model no longer
// serves. Driven through injected seams (no proxy, container, or real config). `warnStalePins` returns
// void, so it structurally cannot gate the launch it runs after; the assertions below only pin which
// pins are checked and which warn.
describe("warnStalePins", () => {
    function cliproxy(agents: ResolvedModelConnection["agents"] = {}, provider = "anthropic"): ResolvedModelConnection {
        return { mode: "cliproxy", provider, agents };
    }

    function run(connection: ResolvedModelConnection, modelPin: string | null, verdict: (id: string) => ModelAccess) {
        const checked: string[] = [];
        const warnings: string[] = [];
        const done = warnStalePins({
            connection,
            modelPin,
            check: (id) =>
                Promise.try(() => {
                    checked.push(id);
                    return verdict(id);
                }),
            warn: (m) => warnings.push(m),
        });
        return { checked, warnings, done };
    }

    test("a not_found pin warns, naming the model and the agent that resolves to it", async () => {
        const r = run(cliproxy({ conversation: "claude-stale" }), null, () => "not_found");
        await r.done;
        expect(r.checked).toEqual(["claude-stale"]);
        expect(r.warnings).toHaveLength(1);
        expect(r.warnings[0]).toContain("claude-stale");
        expect(r.warnings[0]).toContain("conversation");
    });

    test("a served pin is silent", async () => {
        const r = run(cliproxy({ conversation: "claude-ok" }), null, () => "served");
        await r.done;
        expect(r.checked).toEqual(["claude-ok"]);
        expect(r.warnings).toEqual([]);
    });

    test("an inconclusive check is silent — only a definite verdict interrupts launch output", async () => {
        const r = run(cliproxy({ conversation: "claude-maybe" }), null, () => "inconclusive");
        await r.done;
        expect(r.checked).toEqual(["claude-maybe"]);
        expect(r.warnings).toEqual([]);
    });

    test("no pins → nothing is checked (auto-resolved sessions are untouched — election already validated)", async () => {
        const r = run(cliproxy({}), null, () => "not_found");
        await r.done;
        expect(r.checked).toEqual([]);
        expect(r.warnings).toEqual([]);
    });

    test("a non-anthropic connection is never checked (count_tokens is anthropic-protocol only)", async () => {
        const r = run(cliproxy({ conversation: "gpt-4o" }, "openai"), null, () => "not_found");
        await r.done;
        expect(r.checked).toEqual([]);
    });

    test("direct mode is never checked (a user's own endpoint is not ours to spend on validation)", async () => {
        const conn: ResolvedModelConnection = {
            mode: "direct",
            provider: "anthropic",
            baseURL: "http://localhost:1",
            protocol: "anthropic",
            agents: { conversation: "claude-x" },
        };
        const r = run(conn, null, () => "not_found");
        await r.done;
        expect(r.checked).toEqual([]);
    });

    test("a harness.model pin covers BOTH agents in one check and one warning", async () => {
        const r = run(cliproxy({}), "claude-both", () => "not_found");
        await r.done;
        expect(r.checked).toEqual(["claude-both"]); // one distinct id, checked once
        expect(r.warnings).toHaveLength(1);
        // The warning names every agent that resolves to the shared pin (not a hardcoded count word).
        expect(r.warnings[0]).toContain("conversation");
        expect(r.warnings[0]).toContain("sandbox");
    });

    test("an agent override redirects one agent, splitting harness.model into two distinct pins", async () => {
        // conversation → its override (claude-conv); sandbox → the harness.model fallback (claude-both).
        const r = run(cliproxy({ conversation: "claude-conv" }), "claude-both", () => "not_found");
        await r.done;
        expect(new Set(r.checked)).toEqual(new Set(["claude-conv", "claude-both"]));
        expect(r.warnings).toHaveLength(2);
    });
});

// The interactive setup default-model step, driven through injected seams (no clack, proxy, or TTY).
// Writes land in the sandboxed config; each test starts and ends from a clean config.
describe("selectDefaultModel", () => {
    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });
    afterEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    const writeBoth = (id: string) =>
        writeAgentModel("conversation", id)
            .andThen(() => writeAgentModel("sandbox", id))
            .andThen(() => writeAgentModel("utility", id));

    function deps(over: Partial<Parameters<typeof selectDefaultModel>[0]>): Parameters<typeof selectDefaultModel>[0] {
        return {
            isInteractive: () => true,
            candidates: () => Promise.resolve(["claude-a"]),
            check: () => Promise.resolve("served"),
            prompt: () => Promise.resolve({ auto: true }),
            promptManual: () => Promise.resolve(null),
            writeBoth,
            warn: () => {},
            ...over,
        };
    }

    /** Read back the persisted per-agent overrides; `models` is `unknown` in lib/config.ts (validated elsewhere). */
    function persistedAgents(): unknown {
        return recordOrEmpty(readConfig().models).agents;
    }

    test("accepting Auto writes nothing — the default stays adaptive", async () => {
        await selectDefaultModel(deps({ prompt: () => Promise.resolve({ auto: true }) }));
        expect(readConfig().models).toBeUndefined();
    });

    test("an explicit pick pins every model role to the chosen id", async () => {
        await selectDefaultModel(
            deps({ candidates: () => Promise.resolve(["claude-pick"]), prompt: () => Promise.resolve({ auto: false, modelId: "claude-pick" }) }),
        );
        expect(persistedAgents()).toEqual({ conversation: "claude-pick", sandbox: "claude-pick", utility: "claude-pick" });
    });

    test("the offered list hides a not_found model but keeps an inconclusive one", async () => {
        let offered: string[] = [];
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve(["claude-404", "claude-maybe"]),
                check: (id) => Promise.resolve(id === "claude-404" ? "not_found" : "inconclusive"),
                prompt: (_elected, models) => {
                    offered = models;
                    return Promise.resolve({ auto: true });
                },
            }),
        );
        expect(offered).toEqual(["claude-maybe"]);
    });

    test("the Auto recommendation is the first accessible candidate in rank order, past a not_found", async () => {
        let recommended = "";
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve(["claude-404", "claude-newest", "claude-older"]),
                check: (id) => Promise.resolve(id === "claude-404" ? "not_found" : "served"),
                prompt: (electedId) => {
                    recommended = electedId;
                    return Promise.resolve({ auto: true });
                },
            }),
        );
        expect(recommended).toBe("claude-newest");
    });

    test("a non-TTY skips the step entirely — no listing, no prompt, no write", async () => {
        let listed = false;
        let prompted = false;
        await selectDefaultModel(
            deps({
                isInteractive: () => false,
                candidates: () => {
                    listed = true;
                    return Promise.resolve(["claude-x"]);
                },
                prompt: () => {
                    prompted = true;
                    return Promise.resolve({ auto: true });
                },
            }),
        );
        expect(listed).toBe(false);
        expect(prompted).toBe(false);
        expect(readConfig().models).toBeUndefined();
    });

    test("no offerable list → manual entry: a served typed id pins every model role", async () => {
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve(["claude-404"]),
                promptManual: () => Promise.resolve("claude-x"),
                check: (id) => Promise.resolve(id === "claude-x" ? "served" : "not_found"),
            }),
        );
        expect(persistedAgents()).toEqual({ conversation: "claude-x", sandbox: "claude-x", utility: "claude-x" });
    });

    test("no offerable list → manual entry declined keeps Auto — nothing persisted", async () => {
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve([]),
                promptManual: () => Promise.resolve(null),
            }),
        );
        expect(readConfig().models).toBeUndefined();
    });

    test("nothing servable → a manually typed not_found id is rejected — warns, keeps Auto", async () => {
        const warnings: string[] = [];
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve(["claude-404"]),
                promptManual: () => Promise.resolve("bad"),
                check: () => Promise.resolve("not_found"),
                warn: (m) => warnings.push(m),
            }),
        );
        expect(readConfig().models).toBeUndefined();
        expect(warnings.length).toBe(1);
    });

    // An unanswered listing means the same round-trip would only time out again on the typed id, and its
    // `inconclusive` verdict persists anyway — so the id is trusted rather than bought with a silent wait.
    test("an unavailable listing trusts the typed id — no second check, still pins every model role", async () => {
        const checked: string[] = [];
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve([]),
                promptManual: () => Promise.resolve("claude-unlisted"),
                check: (id) => {
                    checked.push(id);
                    return Promise.resolve("not_found");
                },
            }),
        );
        expect(checked).toEqual([]);
        expect(persistedAgents()).toEqual({ conversation: "claude-unlisted", sandbox: "claude-unlisted", utility: "claude-unlisted" });
    });

    test("a sweep that rules out EVERY candidate also routes to manual entry", async () => {
        let manualCalled = false;
        let listPrompted = false;
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve(["claude-404a", "claude-404b"]),
                check: () => Promise.resolve("not_found"),
                prompt: () => {
                    listPrompted = true;
                    return Promise.resolve({ auto: true });
                },
                promptManual: () => {
                    manualCalled = true;
                    return Promise.resolve(null);
                },
            }),
        );
        expect(manualCalled).toBe(true);
        expect(listPrompted).toBe(false);
        expect(readConfig().models).toBeUndefined();
    });

    // The reason drives what setup TELLS the user before prompting (a proxy that never answered vs an
    // account that can serve nothing it lists), so the two causes must stay distinguishable at the seam.
    test("manual entry is told WHY there is no list — unanswered listing vs nothing servable", async () => {
        const reasons: string[] = [];
        const record = deps({
            promptManual: (reason) => {
                reasons.push(reason);
                return Promise.resolve(null);
            },
        });
        await selectDefaultModel({ ...record, candidates: () => Promise.resolve([]) });
        await selectDefaultModel({ ...record, candidates: () => Promise.resolve(["claude-404"]), check: () => Promise.resolve("not_found") });
        expect(reasons).toEqual(["listing-unavailable", "none-servable"]);
    });
});

// The batch orchestrator, end to end through `setup()`. Everything that would touch a container
// engine, the network, or a real model download is a seam: `firstReadyRuntime`/`ensureReady` (the
// runtime gate), `runEmbeddingSetup`, `sandboxPull`, the compose writer, and
// `globalThis.fetch` for the validation probes. What is deliberately NOT stubbed is the writing —
// every assertion below reads the REAL sandboxed `config.json` back, because "the answers changed
// where values come from, never where they go" is the property under test.
describe("setup() — batch orchestration", () => {
    const realFetch = globalThis.fetch;
    const spies: { mockRestore: () => void }[] = [];
    let firstReady: ReturnType<typeof spyOn<typeof container, "firstReadyRuntime">>;
    let embedStep: ReturnType<typeof spyOn<typeof embeddingSetup, "runEmbeddingSetup">>;
    let engine: ReturnType<typeof spyOn<typeof container, "engineCapacity">>;

    /** Serve per-route responses keyed by URL suffix; an unmapped route 404s (mirrors probeCredentialSource's own tests). */
    function routeFetch(routes: Record<string, () => Response>): void {
        globalThis.fetch = fakeFetch((url) => {
            const target = fetchInputUrl(url);
            const route = Object.keys(routes).find((suffix) => target.endsWith(suffix));
            return Promise.resolve(route !== undefined ? present(routes[route])() : new Response(null, { status: 404 }));
        });
    }

    /**
     * Run `setup()` with stdout captured and returned. clack writes every notice, log line, and note
     * through `process.stdout.write`, so this both quiets the suite and makes the batch-only notices
     * (the pre-staging line, the `--no-validate` escape) assertable.
     */
    async function runSetup(options: Parameters<typeof setup>[0]): Promise<string> {
        const chunks: string[] = [];
        const write = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
            chunks.push(describeCause(chunk));
            return true;
        });
        try {
            await setup(options);
        } finally {
            write.mockRestore();
        }
        return chunks.join("");
    }

    /**
     * `setup()` reports its pre-`intro()` refusals through `console.error` (it is refusing before the
     * clack session opens, or before the first mutation), so the stdout capture `runSetup` installs does
     * not see them. Collect that channel too, for the tests that assert the message as well as the exit
     * code.
     */
    async function runCapturingStderr(options: Parameters<typeof setup>[0]): Promise<string> {
        const errors: string[] = [];
        const consoleError = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
            errors.push(args.map(String).join(" "));
        });
        try {
            await runSetup(options);
        } finally {
            consoleError.mockRestore();
        }
        return errors.join("\n");
    }

    /** The batch invocation shape every test below shares: no containers started, no images pulled. */
    function batch(flags: NonNullable<Parameters<typeof setup>[0]["flags"]>, over: Partial<Parameters<typeof setup>[0]> = {}) {
        return { auth: true, start: false, force: false, postgres: false, yes: true, flags, ...over };
    }

    /**
     * Stub the prompt functions of an interactive run so a question that was reached shows up as a
     * recorded label rather than a hung suite. `promptText` accepts the pre-fill wherever there is
     * one (what "press Enter" does) and types `openai` where there is not — the only such prompt
     * these flows reach is the provider slug, and an openai-compatible connection keeps the
     * anthropic-only credential-helper offer (which reads the developer's REAL ~/.claude settings)
     * out of the run. `promptTextOptional` declines, `confirm` declines, and `select` takes
     * `answerFor`, by default each select's first option — its documented default ("infer",
     * "cliproxy").
     */
    function stubRecordedPrompts(
        prompts: string[],
        selects: string[],
        answerFor: (message: string, firstOptionValue: string) => string = (_message, firstOptionValue) => firstOptionValue,
    ): { mockRestore: () => void }[] {
        return [
            spyOn(cliPrompts, "promptText").mockImplementation((message: string, opts?: { defaultValue?: string }) => {
                prompts.push(message);
                return Promise.resolve(opts?.defaultValue ?? "openai");
            }),
            spyOn(cliPrompts, "promptTextOptional").mockImplementation((message: string) => {
                prompts.push(message);
                return Promise.resolve(null);
            }),
            spyOn(cliPrompts, "select").mockImplementation((message: string, options: { value: string; label: string }[]) =>
                Promise.try(() => {
                    selects.push(message);
                    return answerFor(message, present(options[0]).value);
                }),
            ),
            spyOn(cliPrompts, "confirm").mockImplementation((message: string) => {
                prompts.push(message);
                return Promise.resolve(false);
            }),
        ];
    }

    /** A direct connection answered end to end, plus a token-free credential source to validate. */
    const directFlags = {
        connection: "direct",
        baseUrl: "https://gw.corp/v1",
        provider: "anthropic",
        model: "m-1",
        // A real, deterministic command — the probe genuinely runs it, so nothing here mocks the mint.
        // The format string is deliberate: the MINTED token (`tok_123`) is nowhere in the command TEXT,
        // so "the token never reaches config" is assertable against the whole config document.
        authCommand: "printf tok%s _123",
        authScheme: "x-api-key",
    } as const;

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        assertTestSandbox(env.cliproxyConfigPath);
        assertTestSandbox(env.cliproxyAuthDir);
        assertTestSandbox(env.setupStatePath);
        rmSync(env.configPath, { force: true });
        rmSync(env.cliproxyConfigPath, { force: true });
        rmSync(env.cliproxyAuthDir, { recursive: true, force: true });
        // A failed run writes the checkpoint, and an interactive run that finds one asks to continue from it.
        rmSync(env.setupStatePath, { force: true });
        process.exitCode = 0;

        // The readout of the data root reads the real disk. A full disk on the machine of the test must not add the offer of a move.
        replaceProperty(DEFAULT_DATA_ROOT_PROBE_OPTS, "statfs", () => Promise.resolve(localStatfs(500 * 1024 ** 3)));
        replaceProperty(DEFAULT_DATA_ROOT_PROBE_OPTS, "localFolders", []);
        // A Linux CI runner has no display. The browser advice would then add a confirm to each interactive run.
        replaceProperty(DEFAULT_SESSION_FACTS_OPTS, "browser", () => ({ ...HEADLESS_SESSION, display: true }));

        firstReady = spyOn(container, "firstReadyRuntime").mockImplementation(() => Promise.resolve(ok(container.runtimes.docker)));
        spies.push(spyOn(container, "resolveSandboxExecutor").mockImplementation(() => Promise.resolve(ok(VM_EXECUTOR))));
        embedStep = spyOn(embeddingSetup, "runEmbeddingSetup").mockImplementation(() => Promise.resolve(ok(undefined)));
        // The real read runs `docker info`. No answer keeps the figures of the host, the same as an engine that does not answer.
        engine = spyOn(container, "engineCapacity").mockImplementation(() => Promise.resolve(undefined));
        spies.push(firstReady, embedStep, engine);
    });

    afterEach(() => {
        globalThis.fetch = realFetch;
        for (const s of spies.splice(0)) s.mockRestore();
        process.exitCode = 0;
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
        rmSync(env.cliproxyConfigPath, { force: true });
        rmSync(env.cliproxyAuthDir, { recursive: true, force: true });
        rmSync(env.setupStatePath, { force: true });
    });

    /** `readConfig().models` is `unknown` (validated downstream); read it as a record to inspect the writes. */
    function models(): Record<string, unknown> | undefined {
        const parsed = unknownRecordSchema.safeParse(readConfig().models);
        return parsed.success ? parsed.data : undefined;
    }

    /** The `budget` of the persisted `harness.resourceLimits`, or `undefined` for a config that holds none. */
    function persistedBudget(harness: unknown): unknown {
        const parsed = z.object({ resourceLimits: z.object({ budget: z.json().optional() }).optional() }).safeParse(harness);
        return parsed.success ? parsed.data.resourceLimits?.budget : undefined;
    }

    test("bare `--yes` takes every default: cliproxy, no model pin, no downloads, embeddings untouched, exit 0", async () => {
        const output = await runSetup(batch({}));

        expect(process.exitCode).toBe(0);
        // No model was answered, so nothing is pinned and the launch election stays adaptive (Auto).
        expect(models()).toBeUndefined();
        // The embedding step ran with NO mode answer, which leaves the configured backend unchanged.
        expect(present(embedStep.mock.calls[0])[1]?.mode).toBeUndefined();
        // The sandbox image is never pulled implicitly; the hint names the explicit command instead.
        expect(output).toContain("inflexa sandbox pull");
        // Pre-staging: no credential in the auth dir is a NOTICE plus a successful run —
        // the remaining steps still ran (embeddings above) and the exit code stays 0.
        expect(output).toContain("first `inflexa` launch");
    });

    /**
     * Run a batch setup that would write `config.json` (the runtime pin), run the answered embedding gate, and start the
     * three transfers, with `initial` at the compose path. Returns stderr, the text at the compose path after the run (`null`
     * for a directory), and the transfer starts that it recorded.
     */
    async function setupOverComposePath(
        initial: string | { directory: true },
    ): Promise<{ errors: string; after: string | null; imageKinds: string[]; catalogStarts: number }> {
        const imageStart = spyOn(transfersModule, "startImageTransfer").mockImplementation(() => ok({ type: "started" as const, pid: 4242 }));
        const catalogStart = spyOn(storeDownloadModule, "startCatalogTransfer").mockImplementation(() =>
            Promise.resolve(ok({ type: "started" as const, pid: 4243 })),
        );
        spies.push(imageStart, catalogStart);
        assertTestSandbox(env.composeFilePath);
        mkdirSync(dirname(env.composeFilePath), { recursive: true });
        if (typeof initial === "string") writeFileSync(env.composeFilePath, initial);
        else mkdirSync(env.composeFilePath);
        try {
            const errors = await runCapturingStderr(batch({ sandbox: true, embeddings: "local" }));
            const after = typeof initial === "string" ? readFileSync(env.composeFilePath, "utf8") : null;
            return { errors, after, imageKinds: imageStart.mock.calls.map((call) => call[0]), catalogStarts: catalogStart.mock.calls.length };
        } finally {
            rmSync(env.composeFilePath, { recursive: true, force: true });
        }
    }

    // The compose file of a data root names the stack that owns it. A second stack on the root would share its Postgres data
    // and its proxy credentials. The batch run below would pin the runtime in config.json and start the transfers before
    // the connection step, thus each of these observables fails if the guard sits below them.
    test("a compose file of another stack stops setup before its first write: exit 1, the message on stderr, no config.json, no embedding step, no transfer (scenario: Setup refuses before its first write)", async () => {
        const out = await setupOverComposePath('name: "inflexa-a"\nservices:\n');
        expect(process.exitCode).toBe(1);
        expect(out.errors).toContain(
            `The compose file ${JSON.stringify(env.composeFilePath)} belongs to the stack "inflexa-a", but this process runs the stack "${env.stackName}".`,
        );
        expect(out.errors).toContain("INFLEXA_STACK_NAME=inflexa-a inflexa down");
        expect(existsSync(env.configPath)).toBe(false);
        expect(embedStep).not.toHaveBeenCalled();
        expect(firstReady).not.toHaveBeenCalled();
        expect(out.imageKinds).toEqual([]);
        expect(out.catalogStarts).toBe(0);
        expect(existsSync(env.setupStatePath)).toBe(false);
    });

    test("a directory at the compose path stops setup before its first write, and the path stays as it was (scenario: An unreadable compose file is refused)", async () => {
        const out = await setupOverComposePath({ directory: true });
        expect(process.exitCode).toBe(1);
        expect(out.errors).toContain(
            `The compose file ${JSON.stringify(env.composeFilePath)} is not a file of the CLI (it is not a regular file), thus its stack is not known. Delete it.`,
        );
        expect(existsSync(env.configPath)).toBe(false);
        expect(embedStep).not.toHaveBeenCalled();
        expect(out.imageKinds).toEqual([]);
        expect(out.catalogStarts).toBe(0);
    });

    test("a compose file with no recognized name line stops setup before its first write, and the file stays as it was (scenario: A compose file with no recognized name line is refused)", async () => {
        const initial = `name:\t${env.stackName}\nservices:\n`;
        const out = await setupOverComposePath(initial);
        expect(process.exitCode).toBe(1);
        expect(out.errors).toContain(
            `The compose file ${JSON.stringify(env.composeFilePath)} has no top-level \`name: <stack>\` line, thus its stack is not known. Stop its containers, then delete the file.`,
        );
        expect(out.after).toBe(initial);
        expect(existsSync(env.configPath)).toBe(false);
        expect(embedStep).not.toHaveBeenCalled();
        expect(firstReady).not.toHaveBeenCalled();
        expect(out.imageKinds).toEqual([]);
        expect(out.catalogStarts).toBe(0);
        expect(existsSync(env.setupStatePath)).toBe(false);
    });

    test("the same batch run over a compose file of the same name pins the runtime and starts the transfers (control)", async () => {
        const out = await setupOverComposePath(`name: "${env.stackName}"\nservices:\n`);
        expect(process.exitCode).toBe(0);
        expect(out.errors).not.toContain("compose file");
        expect(readConfig().runtime).toBe("docker");
        expect(embedStep).toHaveBeenCalledTimes(1);
        expect(out.imageKinds).toEqual(["runtime_image", "provisioner_image"]);
        expect(out.catalogStarts).toBe(1);
    });

    describe("a step switched OFF consumes no answers", () => {
        test("--no-postgres refuses an answered postgres field rather than dropping it", async () => {
            const errors = await runCapturingStderr(batch({ postgresPort: "6000", postgresUser: "fleet" }, { postgres: false }));

            expect(process.exitCode).toBe(1);
            expect(errors).toContain("--no-postgres");
            expect(errors).toContain("`postgres.port`");
            expect(errors).toContain("`postgres.user`");
            // Refused BEFORE the runtime probe, so nothing about the machine was touched.
            expect(firstReady).not.toHaveBeenCalled();
        });

        test("--no-auth refuses an answered cliproxy provider rather than dropping it", async () => {
            // Interactive: batch cliproxy rejects a provider answer upfront (the sign-in needs a browser),
            // so the stranding this guards is only reachable on a run that COULD have signed in. The
            // answered mode means no prompt is reached before the refusal.
            replaceProperty(process.stdin, "isTTY", true);
            // The download consent is the first question of the wizard, thus
            // the test answers it — the refusal under test sits behind it.
            const errors = await runCapturingStderr({
                auth: false,
                start: false,
                force: false,
                postgres: false,
                flags: { connection: "cliproxy", provider: "claude", sandbox: false },
            });

            expect(process.exitCode).toBe(1);
            expect(errors).toContain("--no-auth");
            expect(errors).toContain("`--provider` / `connection.provider`");
        });

        test("--no-auth alone is untouched — it is only an answer that has nowhere to land that fails", async () => {
            const output = await runSetup(batch({}, { auth: false }));

            expect(process.exitCode).toBe(0);
            expect(output).toContain("Setup complete");
        });
    });

    test("batch direct persists the connection, the credential source, and the model from answers", async () => {
        routeFetch({
            "/models": () => Response.json({ data: [{ id: "m-1" }] }),
            "/messages": () => Response.json({ type: "message" }),
        });

        await runSetup(batch({ ...directFlags }));

        expect(process.exitCode).toBe(0);
        // Written by the same writer the wizard uses, from the extracted answers — and carrying no token.
        expect(models()?.connection).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://gw.corp/v1",
            auth: { kind: "command", command: "printf tok%s _123", scheme: "x-api-key" },
        });
        // A batch model answer pins every model role.
        expect(models()?.agents).toEqual({ conversation: "m-1", sandbox: "m-1", utility: "m-1" });
        // Token-free by construction: the source was RUN (the probe minted `tok_123` and sent it), and
        // only the command + scheme were written.
        expect(JSON.stringify(readConfig())).not.toContain("tok_123");
    });

    test("a resolver error fails BEFORE any mutation — no config, no proxy config, no step ran", async () => {
        // `--connection direct` under batch without baseURL/provider/model: three upfront errors.
        await runSetup(batch({ connection: "direct" }));

        expect(process.exitCode).toBe(1);
        expect(existsSync(env.configPath)).toBe(false);
        expect(existsSync(env.cliproxyConfigPath)).toBe(false);
        // The three earliest mutators are all downstream of the resolver, and none of them ran.
        expect(embedStep).not.toHaveBeenCalled();
        expect(firstReady).not.toHaveBeenCalled();
    });

    test("an ambiguous credential-source probe fails the run and persists nothing", async () => {
        // The enterprise-gateway shape: no listing route, and a non-standard 500 for the test message.
        routeFetch({
            "/models": () => new Response(null, { status: 404 }),
            "/messages": () => new Response("invalid token", { status: 500 }),
        });

        const output = await runSetup(batch({ ...directFlags }));

        expect(process.exitCode).toBe(1);
        // Batch has no save-anyway confirm, so an unclassifiable answer is as fatal as a rejection —
        // and the connection write happens only after this validation, so nothing landed.
        expect(models()).toBeUndefined();
        expect(output).toContain("--no-validate");
    });

    // The answered model's 1-token validation runs BEFORE `writeDirectConnection`, so a
    // rejected id costs the operator an error message and nothing else. The assertion is on the config
    // FILE's bytes rather than on the absence of `models.agents`, because the defect this replaces was
    // precisely a run that pinned no model and still left a `models.connection` behind — a client that
    // boots into `model_required`, the state the batch model requirement exists to prevent.
    describe("a rejected batch direct model leaves config.json untouched", () => {
        /**
         * Pin the runtime BEFORE the run so the runtime write (the one legitimate mutation that precedes
         * the direct path) is a no-op and the whole file becomes comparable. `readConfig()` supplies the
         * schema-shaped rest, so the seeded document is exactly what `writeConfig` would have produced.
         */
        function seedPinnedRuntime(): string {
            writeConfig({ ...readConfig(), runtime: "docker" })._unsafeUnwrap();
            return readFileSync(env.configPath, "utf8");
        }

        test("a definite model-not-found writes nothing — neither a connection nor a pin", async () => {
            // The credential itself validates (2xx listing); the model's own ping is definitively rejected.
            routeFetch({
                "/models": () => Response.json({ data: [{ id: "m-1" }] }),
                "/messages": () => Response.json({ error: { type: "not_found_error", message: "model m-1 not found" } }, { status: 404 }),
            });
            const before = seedPinnedRuntime();

            const output = await runSetup(batch({ ...directFlags }));

            expect(process.exitCode).toBe(1);
            expect(readFileSync(env.configPath, "utf8")).toBe(before);
            expect(models()).toBeUndefined();
            expect(output).toContain("m-1");
        });

        test("an unclassifiable model validation is equally fatal, and equally write-free", async () => {
            // Batch has no save-anyway confirm, so an outcome nobody can classify fails exactly like a
            // rejection — and at the same point: before anything is persisted.
            routeFetch({
                "/models": () => Response.json({ data: [{ id: "m-1" }] }),
                "/messages": () => new Response("gateway says no", { status: 500 }),
            });
            const before = seedPinnedRuntime();

            const output = await runSetup(batch({ ...directFlags }));

            expect(process.exitCode).toBe(1);
            expect(readFileSync(env.configPath, "utf8")).toBe(before);
            expect(output).toContain("--no-validate");
        });
    });

    test("`--no-validate` persists the same answers with no probe at all", async () => {
        // Any fetch here would be a bug: the escape skips the NETWORK probes, and there are no others
        // on this path (the offline GGUF verification lives in the embedding step).
        globalThis.fetch = fakeFetch((): Promise<Response> => {
            throw new Error("no network call should be made under --no-validate");
        });

        await runSetup(batch({ ...directFlags }, { validate: false }));

        expect(process.exitCode).toBe(0);
        expect(models()?.agents).toEqual({ conversation: "m-1", sandbox: "m-1", utility: "m-1" });
        const connection = models()?.connection;
        expect(connection).toBeDefined();
        expect(connection).toHaveProperty("auth", { kind: "command", command: "printf tok%s _123", scheme: "x-api-key" });
    });

    test("a second identical batch run converges to a byte-identical config", async () => {
        routeFetch({
            "/models": () => Response.json({ data: [{ id: "m-1" }] }),
            "/messages": () => Response.json({ type: "message" }),
        });

        await runSetup(batch({ ...directFlags }));
        const first = readFileSync(env.configPath, "utf8");
        await runSetup(batch({ ...directFlags }));
        const second = readFileSync(env.configPath, "utf8");

        expect(process.exitCode).toBe(0);
        expect(second).toBe(first);
        // Each run drives each step exactly once — the pre-gate/in-flow embedding guard holds across runs.
        expect(embedStep).toHaveBeenCalledTimes(2);
    });

    test("a POSTGRES-PROVISIONING run converges byte-identically, proxy config and minted key included", async () => {
        // The direct-mode idempotency case above exercises none of the writers a real fleet provision
        // uses. This one turns them all on: the rebuilt `postgres` block (persist-only-explicit), the
        // resource budget, and — cliproxy mode — the proxy config with its once-minted client key, which
        // a second run must find and leave alone rather than re-mint.
        //
        // The headline assertion is on BYTES from the very first run, which is what makes it a real
        // idempotency check: the second run starts from a document containing `harness` (created by the
        // first run's resource write) while the first started from one without it, so the two spreads
        // insert that key at different positions. `writeConfig` emits a canonical, schema-derived key
        // order precisely so that difference cannot reach the file.
        spies.push(spyOn(compose, "composeAvailable").mockImplementation(() => Promise.resolve(true)));
        spies.push(spyOn(compose, "writeComposeFile").mockImplementation(() => ok(undefined)));
        // Batch cliproxy with no model answer asks the proxy nothing, so any fetch here is a defect.
        globalThis.fetch = fakeFetch((): Promise<Response> => {
            throw new Error("a postgres-provisioning batch run should make no network call");
        });

        const flags = { postgresPassword: "s3cret", postgresPort: "6000", resourceShare: "40" } as const;
        await runSetup(batch(flags, { postgres: true }));
        const firstConfig = readFileSync(env.configPath, "utf8");
        const firstProxyConfig = readFileSync(env.cliproxyConfigPath, "utf8");

        await runSetup(batch(flags, { postgres: true }));

        expect(process.exitCode).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(firstConfig);
        // The minted client key is read back, never re-minted.
        expect(readFileSync(env.cliproxyConfigPath, "utf8")).toBe(firstProxyConfig);
        // Sanity on WHAT converged: an empty document would satisfy the comparisons just as well.
        expect(readConfig().postgres).toEqual({ password: "s3cret", port: 6000 });
        expect(persistedBudget(readConfig().harness)).toBeDefined();
    });

    test("a mode-carrying flag superseding the file's leaves prints the note naming each dropped key", async () => {
        // At the orchestration level, the resolver produces the advisory as DATA, and this is
        // the layer that has to RENDER it — an unrendered note turns the documented per-machine override
        // (`--config fleet.yml --embeddings off`) back into a silent drop.
        const dir = mkdtempSync(join(tmpdir(), "inflexa-answers-"));
        const answersPath = join(dir, "fleet.yml");
        writeFileSync(answersPath, "embedding:\n  mode: api-key\n  baseURL: https://embeds.internal/v1\n  model: text-embedding-3-large\n");

        const output = await runSetup(batch({ config: answersPath, embeddings: "off" }));
        rmSync(dir, { recursive: true, force: true });

        expect(process.exitCode).toBe(0);
        expect(output).toContain("--embeddings off");
        expect(output).toContain("embedding.baseURL");
        expect(output).toContain("embedding.model");
        // The flag won, and the file's now-moot leaves reached no writer.
        expect(present(embedStep.mock.calls[0])[1]?.mode).toBe("off");
        expect(present(embedStep.mock.calls[0])[1]?.baseURL).toBeUndefined();
        expect(present(embedStep.mock.calls[0])[1]?.model).toBeUndefined();
    });

    // The batch cliproxy model PIN, which is deliberately asymmetric to the direct-endpoint validation:
    // only a definite not-found fails, because a pre-staged proxy has no credential loaded and its check
    // is inconclusive by construction — failing on that would make pre-staging impossible.
    describe("the answered cliproxy model pin", () => {
        test("a definite not-found fails the run naming the model, and pins nothing", async () => {
            routeFetch({
                "/messages/count_tokens": () => Response.json({ error: { type: "not_found_error" } }, { status: 404 }),
            });

            const output = await runSetup(batch({ model: "claude-nope" }));

            expect(process.exitCode).toBe(1);
            expect(output).toContain("claude-nope");
            expect(models()?.agents).toBeUndefined();
        });

        test("an inconclusive check proceeds and pins every model role", async () => {
            // Every route 404s with an unparseable body — exactly what an unauthenticated pre-staged proxy
            // answers, and what `checkModelAccess` classifies as `inconclusive` rather than a verdict.
            routeFetch({});

            await runSetup(batch({ model: "claude-maybe" }));

            expect(process.exitCode).toBe(0);
            expect(models()?.agents).toEqual({ conversation: "claude-maybe", sandbox: "claude-maybe", utility: "claude-maybe" });
        });
    });

    test("`--yes --no-auth` provisions the stack without printing the sign-in notice", async () => {
        // The auth dir is empty (the beforeEach removes it), which is exactly the state that earns the
        // pre-staging notice on a normal batch run — so its absence here can only be the `--no-auth` gate.
        const output = await runSetup(batch({}, { auth: false }));

        expect(process.exitCode).toBe(0);
        expect(output).toContain("Setup complete");
        expect(output).not.toContain("Provider sign-in pending");
        expect(output).not.toContain("first `inflexa` launch");
        // The step being silent is not the step being skipped: the stack is still provisioned.
        expect(existsSync(env.cliproxyConfigPath)).toBe(true);
    });

    describe("a default data root with little free space", () => {
        let scratch: string;

        beforeEach(() => {
            scratch = mkdtempSync(join(tmpdir(), "inflexa-scratch-"));
            replaceProperty(DEFAULT_DATA_ROOT_PROBE_OPTS, "statfs", (path: string) =>
                Promise.resolve(localStatfs(path.startsWith(scratch) ? 500 * 1024 ** 3 : 1024 ** 3)),
            );
            replaceProperty(DEFAULT_DATA_ROOT_PROBE_OPTS, "localFolders", [scratch]);
        });

        afterEach(() => {
            rmSync(scratch, { recursive: true, force: true });
        });

        test("a run with no terminal only warns, and writes no `dataDir`", async () => {
            const output = await runSetup(batch({}));

            expect(process.exitCode).toBe(0);
            expect(output).toContain("The data root has 1.0 GiB free.");
            expect(readConfig().dataDir).toBeUndefined();
            expect(output).toContain("Setup complete");
        });

        test("an interactive yes writes `dataDir`, says to stop a running server, and ends the run", async () => {
            replaceProperty(process.stdin, "isTTY", true);
            const selects: string[] = [];
            spies.push(...stubRecordedPrompts([], selects));

            const output = await runSetup({ auth: false, start: false, force: false, postgres: false, flags: { connection: "cliproxy" } });

            expect(process.exitCode).toBe(0);
            expect(selects[0]).toBe("Move the data root to a local disk?");
            expect(readConfig().dataDir).toBe(join(scratch, "inflexa"));
            expect(output).toContain("inflexa server stop");
            expect(output).not.toContain("Setup complete");
            expect(embedStep).not.toHaveBeenCalled();
        });
    });

    describe("a session where no browser can open", () => {
        beforeEach(() => {
            replaceProperty(DEFAULT_SESSION_FACTS_OPTS, "browser", () => HEADLESS_SESSION);
        });

        test("a run with no terminal says it and suggests the setting, and writes nothing", async () => {
            const output = await runSetup(batch({}));

            expect(process.exitCode).toBe(0);
            expect(output).toContain("No browser can open in this session");
            expect(output).toContain("INFLEXA_BROWSER=never");
            expect(readConfig().browser).toBeUndefined();
        });

        test("an interactive yes writes the `browser` key", async () => {
            replaceProperty(process.stdin, "isTTY", true);
            spies.push(...stubRecordedPrompts([], []));
            const asked: string[] = [];
            const confirmSpy = spyOn(cliPrompts, "confirm").mockImplementation((question: string) => {
                asked.push(question);
                return Promise.resolve(question.includes('"browser"'));
            });
            spies.push(confirmSpy);
            globalThis.fetch = fakeFetch(respondWith(null, { status: 404 }));

            await runSetup({ auth: false, start: false, force: false, postgres: false, flags: { connection: "cliproxy" } });

            expect(process.exitCode).toBe(0);
            expect(asked).toContain(`Set "browser": "never" in ${env.configPath}?`);
            expect(readConfig().browser).toBe("never");
        });
    });

    test("a fully non-interactive run prints no prompt-shaped banner for a step that cannot prompt", async () => {
        const output = await runSetup(batch({ resourceShare: "40" }));

        expect(process.exitCode).toBe(0);
        // The allowance is still reported — as a statement about the machine, not an instruction to a
        // reader who is never going to be asked anything.
        expect(output).toContain("Analysis resource allowance");
        expect(output).not.toContain("Configure the analysis resource allowance");
    });

    test("an answered runtime is a hard gate: probed alone, never switched away from", async () => {
        // Podman is answered and dead while Docker is ready — the fallback must NOT rescue it, or one
        // fleet member would silently provision on a different engine than its siblings.
        spies.push(
            spyOn(container, "ensureReady").mockImplementation((rt) =>
                Promise.resolve(
                    rt.id === "docker" ? ok(undefined) : err(new container.EngineNotReadyError("Podman is installed but not ready.", "not_running")),
                ),
            ),
        );

        await runSetup(batch({ runtime: "podman" }));

        expect(process.exitCode).toBe(1);
        expect(firstReady).not.toHaveBeenCalled();
        expect(existsSync(env.configPath)).toBe(false);
    });

    test("rootless Docker is refused before setup writes anything, with the supported engines", async () => {
        spies.push(
            spyOn(container, "resolveSandboxExecutor").mockImplementation(() =>
                Promise.resolve(
                    err({
                        type: "unsupported_docker",
                        message: "Rootless Docker cannot run the sandbox.\n  Use rootful Docker, Docker Desktop, or Podman, then re-run.",
                    }),
                ),
            ),
        );

        const errors = await runCapturingStderr(batch({}));

        expect(process.exitCode).toBe(1);
        expect(errors).toContain("Use rootful Docker, Docker Desktop, or Podman");
        expect(existsSync(env.configPath)).toBe(false);
    });

    test("the same refusal: `--runtime docker` and the engine step refuse rootless Docker with the same message", async () => {
        const rootless = "Rootless Docker cannot run the sandbox.\n  Use rootful Docker, Docker Desktop, or Podman, then re-run.";
        spies.push(
            spyOn(container, "ensureReady").mockImplementation(() => Promise.resolve(ok(undefined))),
            spyOn(container, "resolveSandboxExecutor").mockImplementation(() => Promise.resolve(err({ type: "unsupported_docker", message: rootless }))),
        );

        const errors = await runCapturingStderr(batch({ runtime: "docker" }));
        const refused = (await selectEngine(container.runtimes.docker))._unsafeUnwrapErr();

        expect(process.exitCode).toBe(1);
        expect(refused).toEqual({ type: "engine_refused", reason: "sandbox_unsupported", message: rootless });
        expect(errors).toContain(rootless);
        expect(existsSync(env.configPath)).toBe(false);
    });

    test("setup shows the executor fact of the engine", async () => {
        spies.push(
            spyOn(container, "resolveSandboxExecutor").mockImplementation(() =>
                Promise.resolve(ok({ executor: { kind: "rootless-podman", selinux: false, keepId: "user" }, ociRuntime: "crun", podmanVersion: "4.9.3" })),
            ),
        );

        const output = await runSetup(batch({}));

        expect(process.exitCode).toBe(0);
        expect(output).toContain("Podman 4.9.3 is older than 5.1");
    });

    test("an engine whose info setup cannot read does not stop setup: the boot reports it", async () => {
        spies.push(
            spyOn(container, "resolveSandboxExecutor").mockImplementation(() =>
                Promise.resolve(err({ type: "engine_info_failed", message: "Could not read the Docker engine info." })),
            ),
        );

        await runSetup(batch({}));

        expect(process.exitCode).toBe(0);
    });

    test("an answered runtime that IS ready is persisted like a detected choice", async () => {
        spies.push(spyOn(container, "ensureReady").mockImplementation(() => Promise.resolve(ok(undefined))));

        await runSetup(batch({ runtime: "podman" }));

        expect(process.exitCode).toBe(0);
        expect(readConfig().runtime).toBe("podman");
        expect(firstReady).not.toHaveBeenCalled();
    });

    test("an answered `--sandbox` starts the three transfers without a confirmation", async () => {
        const imageStart = spyOn(transfersModule, "startImageTransfer").mockImplementation(() => ok({ type: "started" as const, pid: 4242 }));
        const catalogStart = spyOn(storeDownloadModule, "startCatalogTransfer").mockImplementation(() =>
            Promise.resolve(ok({ type: "started" as const, pid: 4243 })),
        );
        spies.push(imageStart, catalogStart);

        await runSetup(batch({ sandbox: true }));

        expect(process.exitCode).toBe(0);
        // The ANSWER is the one multi-GB consent for the three, so no confirm is reached.
        expect(imageStart.mock.calls.map((call) => call[0])).toEqual(["runtime_image", "provisioner_image"]);
        expect(catalogStart).toHaveBeenCalledTimes(1);
    });

    test("an answered resource share persists the machine-relative absolute budget", async () => {
        await runSetup(batch({ resourceShare: "50" }));

        const machine = detectedMachine();
        expect(persistedBudget(readConfig().harness)).toEqual({
            cpu: Math.max(1, Math.floor((machine.cpu * 50) / 100)),
            memoryGb: Math.max(1, Math.floor((machine.memoryGb * 50) / 100)),
        });
    });

    describe("the allowance of an engine VM", () => {
        beforeEach(() => {
            spies.push(spyOn(harnessConfig, "detectedMachine").mockImplementation(() => ({ cpu: 16, memoryGb: 64 })));
        });

        test("a share of an engine smaller than the host is a share of the engine, less the memory of the services", async () => {
            engine.mockImplementation(() => Promise.resolve({ cpu: 4, memoryGb: 8 }));

            const output = await runSetup(batch({ resourceShare: "50" }));

            expect(process.exitCode).toBe(0);
            expect(persistedBudget(readConfig().harness)).toEqual({ cpu: 2, memoryGb: 3 });
            expect(output).toContain("16 cores / 64 GB");
            expect(output).toContain("the Docker engine VM has 4 cores / 8 GB");
            expect(output).toContain("Docker Desktop");
            expect(output).toContain("OrbStack");
        });

        test("a Podman machine smaller than the host names `podman machine set`", async () => {
            firstReady.mockImplementation(() => Promise.resolve(ok(container.runtimes.podman)));
            engine.mockImplementation(() => Promise.resolve({ cpu: 4, memoryGb: 8 }));

            const output = await runSetup(batch({ resourceShare: "50" }));

            expect(process.exitCode).toBe(0);
            expect(output).toContain("the podman machine has 4 cores / 8 GB");
            expect(output).toContain("podman machine set");
        });

        test("an engine as large as the host names no VM, and keeps the memory of the services", async () => {
            engine.mockImplementation(() => Promise.resolve({ cpu: 16, memoryGb: 64 }));

            const output = await runSetup(batch({ resourceShare: "100" }));

            expect(process.exitCode).toBe(0);
            expect(persistedBudget(readConfig().harness)).toEqual({ cpu: 16, memoryGb: 62 });
            expect(output).not.toContain("engine VM");
        });

        test("the share that an interactive run offers fits the engine", async () => {
            replaceProperty(process.stdin, "isTTY", true);
            spies.push(...stubRecordedPrompts([], []));
            globalThis.fetch = fakeFetch(respondWith(null, { status: 404 }));
            engine.mockImplementation(() => Promise.resolve({ cpu: 4, memoryGb: 8 }));

            await runSetup({ auth: false, start: false, force: false, postgres: false, flags: { connection: "cliproxy" } });

            expect(process.exitCode).toBe(0);
            // The default budget is half the host, 8 cores. The engine has 4, so the offer is all of the engine.
            expect(persistedBudget(readConfig().harness)).toEqual({ cpu: 4, memoryGb: 6 });
        });

        test("Enter keeps a budget whose memory share is larger than its CPU share", async () => {
            replaceProperty(process.stdin, "isTTY", true);
            const prompts: string[] = [];
            spies.push(...stubRecordedPrompts(prompts, []));
            globalThis.fetch = fakeFetch(respondWith(null, { status: 404 }));
            engine.mockImplementation(() => Promise.resolve({ cpu: 16, memoryGb: 15 }));
            writeConfig({ ...readConfig(), harness: { resourceLimits: { budget: { cpu: 4, memoryGb: 13 } } } })._unsafeUnwrap();

            const output = await runSetup({ auth: false, start: false, force: false, postgres: false, flags: { connection: "cliproxy" } });

            expect(process.exitCode).toBe(0);
            expect(persistedBudget(readConfig().harness)).toEqual({ cpu: 4, memoryGb: 13 });
            expect(prompts).toContain("Max share of the VM analyses may use in total (%) — Enter keeps 4 cores / 13 GB");
            expect(output).not.toContain("does not fit");
        });

        test("Enter cuts each figure of a budget to the engine, and says so", async () => {
            replaceProperty(process.stdin, "isTTY", true);
            spies.push(...stubRecordedPrompts([], []));
            globalThis.fetch = fakeFetch(respondWith(null, { status: 404 }));
            engine.mockImplementation(() => Promise.resolve({ cpu: 8, memoryGb: 15 }));
            writeConfig({ ...readConfig(), harness: { resourceLimits: { budget: { cpu: 12, memoryGb: 4 } } } })._unsafeUnwrap();

            const output = await runSetup({ auth: false, start: false, force: false, postgres: false, flags: { connection: "cliproxy" } });

            expect(process.exitCode).toBe(0);
            expect(persistedBudget(readConfig().harness)).toEqual({ cpu: 8, memoryGb: 4 });
            expect(output).toContain("The allowance of 12 cores / 4 GB does not fit the VM. Enter keeps 8 cores / 4 GB.");
        });
    });

    test.each([
        ["a string", "text"],
        ["an array", ["a", "b"]],
        ["null", null],
    ])("a `harness` block that is %s starts clean, and the budget lands beside no stray keys", async (_name, harness) => {
        seedConfig({ telemetry: false, harness });

        await runSetup(batch({ resourceShare: "50" }));

        expect(process.exitCode).toBe(0);
        expect(Object.keys(recordOrEmpty(readConfig().harness))).toEqual(["resourceLimits"]);
        expect(Object.keys(recordOrEmpty(recordOrEmpty(readConfig().harness).resourceLimits))).toEqual(["budget"]);
    });

    test.each([
        ["a string", "text"],
        ["an array", ["a", "b"]],
        ["null", null],
    ])("a `harness.resourceLimits` block that is %s starts clean, and the harness siblings survive", async (_name, resourceLimits) => {
        seedConfig({ telemetry: false, harness: { model: "m", resourceLimits } });

        await runSetup(batch({ resourceShare: "50" }));

        expect(process.exitCode).toBe(0);
        const harness = recordOrEmpty(readConfig().harness);
        expect(harness.model).toBe("m");
        expect(Object.keys(recordOrEmpty(harness.resourceLimits))).toEqual(["budget"]);
    });

    test("answered Postgres fields persist through the persist-only-explicit filter; unanswered batch persists nothing", async () => {
        // The compose layer is a seam here: this test is about which ANSWERS land in config.json, and
        // `--no-start`/`--no-force` already keep every engine command out of the run.
        spies.push(spyOn(compose, "composeAvailable").mockImplementation(() => Promise.resolve(true)));
        spies.push(spyOn(compose, "writeComposeFile").mockImplementation(() => ok(undefined)));

        await runSetup(batch({ postgresPassword: "s3cret" }, { postgres: true }));
        // Only the field that DIFFERS from its default is written — the accepted defaults stay unfrozen.
        expect(readConfig().postgres).toEqual({ password: "s3cret" });

        rmSync(env.configPath, { force: true });
        await runSetup(batch({}, { postgres: true }));
        // Unanswered batch resolves the current configuration silently and writes no `postgres` block.
        expect(readConfig().postgres).toBeUndefined();
    });

    // The precedence rule's INTERACTIVE half: "a supplied answer SHALL skip its prompt even in an
    // interactive run, so a partially-filled config file composes with prompts for the remaining
    // questions." The batch cases above cannot see it — batch has no prompts to skip — so these flip the
    // TTY on and assert on which questions were actually asked. Every prompt seam is stubbed, so a
    // question that WAS reached shows up as a recorded label rather than a hung suite.
    describe("an answer skips exactly its own prompt on an interactive run", () => {
        let prompts: string[];
        let selects: string[];

        beforeEach(() => {
            replaceProperty(process.stdin, "isTTY", true);
            prompts = [];
            selects = [];
            spies.push(...stubRecordedPrompts(prompts, selects));
            // The interactive default-model step lists models off the proxy; every route 404s, so the
            // candidate list is empty and the optional manual-entry fallback is declined by the seam above.
            globalThis.fetch = fakeFetch(respondWith(null, { status: 404 }));
        });

        /** An interactive invocation: no `--yes`, and the TTY the surrounding `beforeEach` installed. */
        function interactive(flags: NonNullable<Parameters<typeof setup>[0]["flags"]>, over: Partial<Parameters<typeof setup>[0]> = {}) {
            return { auth: false, start: false, force: false, postgres: false, flags, ...over };
        }

        /** Whether any recorded prompt/select message contains `fragment` — the labels are the observable. */
        function asked(messages: readonly string[], fragment: string): boolean {
            return messages.some((message) => message.includes(fragment));
        }

        test("`--postgres-password` skips ONLY the password prompt — user and port are still asked", async () => {
            spies.push(spyOn(compose, "composeAvailable").mockImplementation(() => Promise.resolve(true)));
            spies.push(spyOn(compose, "writeComposeFile").mockImplementation(() => ok(undefined)));

            await runSetup(interactive({ connection: "cliproxy", postgresPassword: "s3cret" }, { postgres: true }));

            expect(process.exitCode).toBe(0);
            expect(asked(prompts, "Password")).toBe(false);
            expect(asked(prompts, "Username")).toBe(true);
            expect(asked(prompts, "Port")).toBe(true);
            // The answer still landed, through the same persist-only-explicit writer the prompt feeds.
            expect(readConfig().postgres).toEqual({ password: "s3cret" });
        });

        test("promptManualDirectConnection asks only for what is still open", async () => {
            await runSetup(
                interactive({ connection: "direct", baseUrl: "https://gw.corp/v1", protocol: "openai-compatible", model: "m-1" }, { validate: false }),
            );

            expect(process.exitCode).toBe(0);
            expect(asked(prompts, "Provider slug")).toBe(true);
            expect(asked(prompts, "Model endpoint URL")).toBe(false);
            // An answered model takes the persist path, not the wizard's collect-and-re-prompt loop.
            expect(asked(prompts, "Model id the endpoint serves")).toBe(false);
            // The connection mode and the wire protocol were both answered, so no select ran at all.
            expect(selects).toEqual([]);
            expect(models()?.connection).toEqual({ mode: "direct", provider: "openai", baseURL: "https://gw.corp/v1", protocol: "openai-compatible" });
            expect(models()?.agents).toEqual({ conversation: "m-1", sandbox: "m-1", utility: "m-1" });
        });

        test("an answered `--base-url` suppresses the ecosystem-adoption ladder entirely", async () => {
            // A machine set up for the Anthropic SDK: without an answer, setup would OFFER to adopt this
            // environment. With one, offering to replace the endpoint the operator just declared is how an
            // answer gets silently overwritten — so the detection must not even be consulted.
            const detect = spyOn(envModule, "detectProviderEnv").mockImplementation(() =>
                snapshot({ anthropicApiKeySet: true, anthropicBaseURL: "https://api.anthropic.com" }),
            );
            spies.push(detect);

            await runSetup(interactive({ connection: "direct", baseUrl: "https://gw.corp/v1", model: "m-1" }, { validate: false }));

            expect(process.exitCode).toBe(0);
            expect(detect).not.toHaveBeenCalled();
            // The only select left is the wire-protocol question, which nothing answered.
            expect(selects).toEqual(["Wire protocol"]);
            // The answered endpoint survived — not the adoptable https://api.anthropic.com/v1.
            const connection = models()?.connection;
            expect(connection).toBeDefined();
            expect(connection).toHaveProperty("baseURL", "https://gw.corp/v1");
        });
    });

    // THE INVARIANT: every answer this CLI accepts reaches a destination the run can be observed at.
    //
    // The defect class this pins is an answer that PARSES, VALIDATES, and is then never consumed by the
    // orchestrator — `setup` exits 0 having silently ignored what the operator asked for. It is invisible
    // to both existing layers of test: setup_answers.test.ts proves a flag turns into an ANSWER, and the
    // orchestration cases above spot-check the handful of answers whose wiring someone thought to assert.
    // Neither can catch the NEXT one, because nothing asserted the set was complete.
    //
    // So the table below is keyed on `AnswerKey` — `satisfies Record<AnswerKey, AnswerCase>` makes a
    // missing entry a compile error — AND the completeness test re-derives the key set from the source at
    // runtime, so an entry dropped alongside a `@ts-expect-error`-style silencing of that compile error
    // still fails. Each entry then RUNS `setup()` under batch with that answer supplied, and asserts the
    // observable effect: what landed in the real sandboxed config.json, or what the stubbed step was
    // handed. Both front-ends are exercised — a `file:` entry answers through a `--config` YAML document
    // instead of argv — because an answer can be dropped on one path while landing on the other.
    describe("every answer reaches its destination", () => {
        let answersDir: string;
        let imageStart: ReturnType<typeof spyOn<typeof transfersModule, "startImageTransfer">>;
        let catalogStart: ReturnType<typeof spyOn<typeof storeDownloadModule, "startCatalogTransfer">>;
        let composeWriter: ReturnType<typeof spyOn<typeof compose, "writeComposeFile">>;

        beforeEach(() => {
            answersDir = mkdtempSync(join(tmpdir(), "inflexa-answers-"));
            imageStart = spyOn(transfersModule, "startImageTransfer").mockImplementation(() => ok({ type: "started" as const, pid: 4242 }));
            catalogStart = spyOn(storeDownloadModule, "startCatalogTransfer").mockImplementation(() =>
                Promise.resolve(ok({ type: "started" as const, pid: 4243 })),
            );
            composeWriter = spyOn(compose, "writeComposeFile").mockImplementation(() => ok(undefined));
            spies.push(
                imageStart,
                catalogStart,
                composeWriter,
                spyOn(compose, "composeAvailable").mockImplementation(() => Promise.resolve(true)),
                spyOn(container, "ensureReady").mockImplementation(() => Promise.resolve(ok(undefined))),
            );
            // Every case here is hermetic BY CONSTRUCTION — batch cliproxy never lists models, and the
            // direct cases run under `--no-validate` — so a fetch reaching this stub is a defect in the
            // flow, not a missing route. Restored by the outer afterEach.
            globalThis.fetch = fakeFetch((): Promise<Response> => {
                throw new Error("an answer-coverage case must make no network call");
            });
        });

        afterEach(() => {
            rmSync(answersDir, { recursive: true, force: true });
        });

        /** Everything one `setup()` run exposes to an assertion: the REAL config on disk, plus each stubbed step's argument. */
        function observe() {
            const config = readConfig();
            // `models` and `harness` are `unknown` in lib/config.ts (each validated downstream by its
            // owning module), so both are read here as the record shapes the setup writers produce.
            const models = recordOrEmpty(config.models);
            const connection = unknownRecordSchema.safeParse(models.connection);
            return {
                config,
                connection: connection.success ? connection.data : undefined,
                agents: models.agents,
                budget: persistedBudget(config.harness),
                embedding: embedStep.mock.calls[0]?.[1],
                /** Which transfer children the sandbox answer started: the two image kinds, and whether the catalog start ran. */
                sandbox: { images: imageStart.mock.calls.map((call) => call[0]), catalog: catalogStart.mock.calls.length > 0 },
                /** The connection handed to the compose writer — the run's own resolution, whatever was persisted. */
                compose: composeWriter.mock.calls[0]?.[0],
            };
        }

        type SetupRun = ReturnType<typeof observe>;

        /** One answer key's coverage: how the answer is supplied, and the effect it must have produced by the time `setup()` returns. */
        type AnswerCase = {
            /** Commander-shaped option values, exactly as the registry hands them over. */
            readonly flags?: SetupAnswerFlags;
            /** A `--config` answers document — written into the temp dir and passed as `--config <path>`. */
            readonly file?: string;
            /** Execution modifiers, never answers: `postgres: true` to reach the compose writer, `validate: false` to stay offline. */
            readonly options?: Partial<Parameters<typeof setup>[0]>;
            /** Environment this case needs — the api-key embedding secret has no answer channel by design. */
            readonly env?: Readonly<Record<string, string>>;
            readonly effect: (run: SetupRun) => void;
        };

        /** The mode plus the three answers a batch DIRECT connection requires; each connection case overrides the one field it observes. */
        const direct = { connection: "direct", provider: "anthropic", baseUrl: "https://gw.corp/v1", model: "m-1" } as const satisfies SetupAnswerFlags;

        /**
         * `--no-validate` on every direct case. The probe ladder is not the property under test and is
         * pinned by its own cases above; skipping it keeps these runs offline WITHOUT changing where an
         * answer lands (the `--no-validate` case above pins exactly that equivalence).
         */
        const offline = { validate: false } as const;

        /** `postgres: true` is what makes the compose writer run, and its argument is the strongest observation of a postgres answer. */
        const provisioned = { postgres: true } as const;

        /**
         * The credential source is ONE question spelled as four flags, so its sub-keys share a case that
         * asserts the WHOLE persisted `auth` block. Two cases are needed rather than one because the
         * sources are mutually exclusive: a command (the only kind that may carry `format`) and a variable.
         */
        const authCommandCase: AnswerCase = {
            flags: { ...direct, authCommand: "/opt/mint-token", authScheme: "bearer", authFormat: "exec-credential" },
            options: offline,
            effect: (run) => {
                expect(run.connection?.auth).toEqual({ kind: "command", command: "/opt/mint-token", scheme: "bearer", format: "exec-credential" });
            },
        };

        const authEnvCase: AnswerCase = {
            flags: { ...direct, authEnv: "MY_GATEWAY_TOKEN", authScheme: "x-api-key" },
            options: offline,
            effect: (run) => {
                expect(run.connection?.auth).toEqual({ kind: "env", var: "MY_GATEWAY_TOKEN", scheme: "x-api-key" });
            },
        };

        const ANSWER_COVERAGE = {
            "connection.mode": {
                flags: direct,
                options: offline,
                // Reaching the direct writer at all is the effect: under batch an unconsumed mode answer
                // resolves to cliproxy, and the direct-only answers beside it then fail the resolver.
                effect: (run) => {
                    expect(run.connection?.mode).toBe("direct");
                },
            },
            "connection.provider": {
                flags: { ...direct, provider: "deepseek" },
                options: offline,
                effect: (run) => {
                    expect(run.connection?.provider).toBe("deepseek");
                },
            },
            "connection.baseURL": {
                flags: { ...direct, baseUrl: "https://endpoint.internal/v1" },
                options: offline,
                effect: (run) => {
                    expect(run.connection?.baseURL).toBe("https://endpoint.internal/v1");
                },
            },
            "connection.protocol": {
                // The provider stays `anthropic`, whose INFERRED protocol is `anthropic` — so a persisted
                // `openai-compatible` can only have come from the answer, never from the inference.
                flags: { ...direct, protocol: "openai-compatible" },
                options: offline,
                effect: (run) => {
                    expect(run.connection?.protocol).toBe("openai-compatible");
                },
            },
            "connection.model": {
                flags: { ...direct, model: "pinned-1" },
                options: offline,
                effect: (run) => {
                    expect(run.agents).toEqual({ conversation: "pinned-1", sandbox: "pinned-1", utility: "pinned-1" });
                },
            },
            "connection.auth": authCommandCase,
            "connection.auth.kind": authCommandCase,
            "connection.auth.command": authCommandCase,
            "connection.auth.scheme": authCommandCase,
            "connection.auth.format": authCommandCase,
            "connection.auth.var": authEnvCase,
            "connection.auth.ttlMs": {
                // The TTL has no flag, so the FILE front-end is the only way to answer it — which makes
                // this the case that also proves a whole `--config`-authored connection block lands.
                file: [
                    "connection:",
                    "  mode: direct",
                    "  provider: anthropic",
                    "  baseURL: https://gw.corp/v1",
                    "  model: m-1",
                    "  auth:",
                    "    kind: command",
                    "    command: /opt/mint-token",
                    "    scheme: bearer",
                    "    ttlMs: 90000",
                    "",
                ].join("\n"),
                options: offline,
                effect: (run) => {
                    expect(run.connection?.auth).toEqual({ kind: "command", command: "/opt/mint-token", scheme: "bearer", ttlMs: 90000 });
                },
            },
            "postgres.user": {
                flags: { postgresUser: "alice" },
                options: provisioned,
                effect: (run) => {
                    expect(run.config.postgres?.user).toBe("alice");
                    expect(run.compose?.user).toBe("alice");
                },
            },
            "postgres.password": {
                flags: { postgresPassword: "s3cret" },
                options: provisioned,
                effect: (run) => {
                    expect(run.config.postgres?.password).toBe("s3cret");
                    expect(run.compose?.password).toBe("s3cret");
                },
            },
            "postgres.port": {
                // 6000 is neither channel's reserved default, so persist-only-explicit keeps it (a value
                // equal to a default would persist nothing and prove nothing).
                flags: { postgresPort: "6000" },
                options: provisioned,
                effect: (run) => {
                    expect(run.config.postgres?.port).toBe(6000);
                    expect(run.compose?.port).toBe(6000);
                },
            },
            "postgres.database": {
                // Answered through the FILE so the pair of questions that were dropped in the orchestrator
                // is proven on BOTH front-ends: the database from a `--config` document, the host from argv.
                file: "postgres:\n  database: atlas\n",
                options: provisioned,
                effect: (run) => {
                    expect(run.config.postgres?.database).toBe("atlas");
                    expect(run.compose?.database).toBe("atlas");
                },
            },
            "postgres.host": {
                flags: { postgresHost: "db.internal" },
                options: provisioned,
                effect: (run) => {
                    expect(run.config.postgres?.host).toBe("db.internal");
                    expect(run.compose?.host).toBe("db.internal");
                },
            },
            "resources.sharePct": {
                // 37 is deliberately not the resolved default (half the machine): a dropped answer skips
                // the step entirely under batch, and a half-honored one would still read as 50.
                file: "resources:\n  sharePct: 37\n",
                effect: (run) => {
                    const machine = detectedMachine();
                    expect(run.budget).toEqual({
                        cpu: Math.max(1, Math.floor((machine.cpu * 37) / 100)),
                        memoryGb: Math.max(1, Math.floor((machine.memoryGb * 37) / 100)),
                    });
                },
            },
            "embedding.mode": {
                flags: { embeddings: "off" },
                effect: (run) => {
                    expect(run.embedding?.mode).toBe("off");
                },
            },
            "embedding.baseURL": {
                // An api-key backend, so the secret's presence gate must pass; the secret itself never
                // rides an answer, which is why this is the one case that needs an environment.
                flags: { embeddings: "api-key", embeddingsUrl: "https://embeds.internal/v1" },
                env: { [EMBEDDING_API_KEY_VAR]: "sk-embed" },
                effect: (run) => {
                    expect(run.embedding?.baseURL).toBe("https://embeds.internal/v1");
                },
            },
            "embedding.model": {
                flags: { embeddings: "api-key", embeddingsModel: "text-embedding-3-large" },
                env: { [EMBEDDING_API_KEY_VAR]: "sk-embed" },
                effect: (run) => {
                    expect(run.embedding?.model).toBe("text-embedding-3-large");
                },
            },
            "embedding.gguf": {
                flags: { embeddings: "local", embeddingsGguf: "/models/custom.gguf" },
                effect: (run) => {
                    expect(run.embedding?.gguf).toBe("/models/custom.gguf");
                },
            },
            sandbox: {
                flags: { sandbox: true },
                effect: (run) => {
                    // The ANSWER is the one multi-GB consent for the three transfers.
                    expect(run.sandbox).toEqual({ images: ["runtime_image", "provisioner_image"], catalog: true });
                },
            },
            runtime: {
                flags: { runtime: "podman" },
                effect: (run) => {
                    // Docker is what the (stubbed) detection would otherwise pin, so podman is the answer.
                    expect(run.config.runtime).toBe("podman");
                },
            },
        } satisfies Record<AnswerValueKey, AnswerCase>;

        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- Cuts the object literal of `ANSWER_QUESTIONS` out of the source text of setup_answers.ts; the lazy scan to the closing line is the one cut, and a string form would hard-code the same two marker lines in more code.
        const ANSWER_TABLE_SOURCE = /const ANSWER_QUESTIONS = \{\n([\s\S]*?)\n\} as const satisfies/;
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- Reads one entry line of that table (key, optional quotes, body); a string parse of the optional quotes and the key alphabet is longer and does not read more clearly than the pattern.
        const ANSWER_ENTRY_LINE = /^ {4}"?([A-Za-z][\w.]*)"?: \{(.*)\},$/gm;

        /**
         * The answer keys as the SOURCE declares them, read out of `ANSWER_QUESTIONS`'s object literal —
         * the ONE table setup_answers.ts derives its spellings, its merge, and its schema link from. That
         * table is module-private and exporting it would be a production change made for a test, so the
         * source text is the honest runtime enumeration. It is cross-checked against the LIVE table below
         * — `answerSpelling` throws on a key the table does not own — so a pattern that drifted from the
         * declaration fails loudly instead of quietly shrinking the guard.
         *
         * Block entries (`at: "block"`) are excluded: a block is spellable, so a block-shaped file error
         * names both spellings, but it holds answers rather than being one and so has no destination of
         * its own to reach. That is the same cut `AnswerValueKey` makes at the type level.
         */
        function declaredAnswerKeys(): string[] {
            const source = readFileSync(join(import.meta.dir, "..", "setup_answers.ts"), "utf8");
            const table = ANSWER_TABLE_SOURCE.exec(source)?.[1];
            expect(table).toBeDefined();
            // Both capture groups are mandatory in the pattern, so every match carries them.
            return [...(table ?? "").matchAll(ANSWER_ENTRY_LINE)]
                .filter((match) => !present(match[2]).includes('at: "block"'))
                .map((match) => present(match[1]));
        }

        test("the coverage table names every answerable question — a new answer cannot ship unproven", () => {
            const declared = declaredAnswerKeys();
            // The keys of the coverage table are typed as `AnswerValueKey` by its `satisfies`, and the
            // comparison below pins `declared` to them, so the pattern cannot drift from the live table.
            for (const key of keysOf(ANSWER_COVERAGE)) {
                expect(answerSpelling(key)).toContain(`\`${key}\``);
            }
            // Both directions in one comparison, which is also what catches a pattern that matched nothing.
            expect(declared.toSorted()).toEqual(Object.keys(ANSWER_COVERAGE).toSorted());
        });

        // Annotated because `satisfies` keeps each entry's own literal type, so a bare `Object.entries`
        // yields a 25-member union with no common property to read.
        const cases: readonly (readonly [string, AnswerCase])[] = Object.entries(ANSWER_COVERAGE);

        for (const [key, entry] of cases) {
            test(`${key} is consumed, not merely parsed`, async () => {
                const configPath = entry.file === undefined ? undefined : join(answersDir, "answers.yml");
                if (configPath !== undefined && entry.file !== undefined) writeFileSync(configPath, entry.file);
                const flags: SetupAnswerFlags = { ...entry.flags, config: configPath };

                // `Bun.env` rather than `process.env` — the same object (Bun aliases it), spelled the way
                // gen_docs.test.ts already does to stay clear of the `no-restricted-properties` ban on
                // reading the environment outside lib/env.ts. Only the api-key embedding cases need this:
                // that secret has no answer channel by design, so its presence gate reads the LIVE env.
                const restore = new Map<string, string | undefined>();
                for (const [name, value] of Object.entries(entry.env ?? {})) {
                    restore.set(name, Bun.env[name]);
                    Bun.env[name] = value;
                }
                try {
                    await runSetup(batch(flags, entry.options ?? {}));
                } finally {
                    for (const [name, prior] of restore) {
                        if (prior === undefined) unsetEnvVar(Bun.env, name);
                        else Bun.env[name] = prior;
                    }
                }

                // An honored answer must also leave the run successful: a silently-ignored answer and a
                // failed provision are both defects, and asserting only the effect would let the second by.
                expect(process.exitCode).toBe(0);
                entry.effect(observe());
            });
        }
    });

    describe("the checkpoint of a failed run", () => {
        beforeEach(() => {
            assertTestSandbox(env.setupStatePath);
            rmSync(env.setupStatePath, { force: true });
        });

        afterEach(() => {
            rmSync(env.setupStatePath, { force: true });
        });

        test("a complete run leaves no checkpoint, so the next run asks everything", async () => {
            await runSetup(batch({}));

            expect(process.exitCode).toBe(0);
            expect(existsSync(env.setupStatePath)).toBe(false);
        });

        test("a failed step records its own name and the version that wrote it", async () => {
            embedStep.mockImplementation(() => Promise.resolve(err({ type: "acquire_failed" as const, message: "the mirror refused" })));

            const output = await runSetup(batch({}));

            expect(process.exitCode).toBe(1);
            expect(parsedJson(readFileSync(env.setupStatePath, "utf8"), z.json())).toEqual({ step: "embeddings", version: pkg.version });
            // The step that failed is named back to the operator, because the record is only useful if
            // they know a re-run will act on it.
            expect(output).toContain('continue from the "embeddings" step');
        });

        test("a record from another binary version is ignored, and the completing run deletes it", async () => {
            mkdirSync(dirname(env.setupStatePath), { recursive: true });
            writeFileSync(env.setupStatePath, JSON.stringify({ step: "embeddings", version: "0.0.0-not-this-build" }));

            await runSetup(batch({}));

            // A foreign record names a position THIS build cannot honor, so the run proceeds normally —
            // and completing it clears the file rather than leaving the stale record for the next run.
            expect(process.exitCode).toBe(0);
            expect(existsSync(env.setupStatePath)).toBe(false);
        });

        test("a record that is not JSON is ignored, and the completing run deletes it", async () => {
            mkdirSync(dirname(env.setupStatePath), { recursive: true });
            writeFileSync(env.setupStatePath, "{ this is not json");

            await runSetup(batch({}));

            expect(process.exitCode).toBe(0);
            expect(existsSync(env.setupStatePath)).toBe(false);
        });
    });

    describe("a checkpoint continue silences only the steps before it", () => {
        let prompts: string[];
        let selects: string[];
        let continueChoice: "continue" | "restart";

        const CONTINUE_QUESTION = "Continue from there?";

        beforeEach(() => {
            assertTestSandbox(env.setupStatePath);
            rmSync(env.setupStatePath, { force: true });
            replaceProperty(process.stdin, "isTTY", true);
            prompts = [];
            selects = [];
            continueChoice = "continue";
            spies.push(
                // Only the continue offer is steered per test; every other select takes its
                // first option, which is each one's documented default.
                ...stubRecordedPrompts(prompts, selects, (message, firstOptionValue) =>
                    message.includes(CONTINUE_QUESTION) ? continueChoice : firstOptionValue,
                ),
                spyOn(transfersModule, "startImageTransfer").mockImplementation(() => ok({ type: "started" as const, pid: 4242 })),
                spyOn(storeDownloadModule, "startCatalogTransfer").mockImplementation(() => Promise.resolve(ok({ type: "started" as const, pid: 4243 }))),
                // The transfers consent is the one confirm on this path; the shared stubs decline
                // it, which keeps the checkpoint flow itself under test.
                spyOn(compose, "composeAvailable").mockImplementation(() => Promise.resolve(true)),
                spyOn(compose, "writeComposeFile").mockImplementation(() => ok(undefined)),
            );
            globalThis.fetch = fakeFetch(respondWith(null, { status: 404 }));
        });

        afterEach(() => {
            rmSync(env.setupStatePath, { force: true });
        });

        /** Write the checkpoint this build would honor, at `step`. */
        function checkpointAt(step: string): void {
            mkdirSync(dirname(env.setupStatePath), { recursive: true });
            writeFileSync(env.setupStatePath, JSON.stringify({ step, version: pkg.version }));
        }

        /** An interactive invocation with the Postgres step on, so its prompts are observable. */
        const interactiveRun = { auth: false, start: false, force: false, postgres: true, flags: {} } as const;

        function asked(messages: readonly string[], fragment: string): boolean {
            return messages.some((message) => message.includes(fragment));
        }

        test("an `embeddings` checkpoint resolves the earlier steps in silence and still asks the embeddings step", async () => {
            // Stand in for what the failed run persisted, so a silenced Postgres step has a value to resolve.
            writeConfig({ ...readConfig(), postgres: { user: "fleet" } })._unsafeUnwrap();
            checkpointAt("embeddings");

            await runSetup(interactiveRun);

            expect(process.exitCode).toBe(0);
            expect(asked(selects, CONTINUE_QUESTION)).toBe(true);
            // Every step before the checkpoint resolved without a question.
            expect(asked(selects, "How should inflexa reach models?")).toBe(false);
            expect(asked(prompts, "Username")).toBe(false);
            expect(asked(prompts, "Port")).toBe(false);
            expect(asked(prompts, "Download the sandbox images")).toBe(false);
            // The checkpoint step itself still asks — a continue starts AT the step that failed.
            expect(present(embedStep.mock.calls.at(-1))[0]).toBe(true);
            // A silenced step resolves what the failed run persisted, and writes nothing new.
            expect(readConfig().postgres).toEqual({ user: "fleet" });
            // The completed run cleared the record.
            expect(existsSync(env.setupStatePath)).toBe(false);
        });

        test("start again asks every question, and the record is gone either way", async () => {
            checkpointAt("embeddings");
            continueChoice = "restart";

            await runSetup(interactiveRun);

            expect(process.exitCode).toBe(0);
            expect(asked(selects, "How should inflexa reach models?")).toBe(true);
            expect(asked(prompts, "Username")).toBe(true);
            expect(asked(prompts, "Port")).toBe(true);
            expect(asked(prompts, "Download the sandbox images")).toBe(true);
            expect(existsSync(env.setupStatePath)).toBe(false);
        });
    });
});

describe("ensureProxyReady — the boot steps", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    /**
     * Stub the engine and the compose steps, and record the order in which the gate starts its steps. `postgres` is the
     * answer of `container inspect` for the Postgres container. No answer is no container.
     */
    function recordSteps(opts: { composeUpFails: boolean; postgres?: string }): BootStepId[] {
        const steps: BootStepId[] = [];
        spies.push(
            spyOn(configModule, "ensureRuntime").mockImplementation(() => Promise.resolve(ok(container.runtimes.docker))),
            spyOn(container, "capture").mockImplementation((_rt, args) =>
                Promise.resolve(
                    args[0] === "container" && args[1] === "inspect" && opts.postgres !== undefined
                        ? { code: 0, stdout: opts.postgres, stderr: "" }
                        : { code: 1, stdout: "", stderr: "stub: no such container" },
                ),
            ),
            spyOn(compose, "writeComposeFile").mockImplementation(() => ok(undefined)),
            spyOn(compose, "composePullIfMissing").mockImplementation(() => Promise.resolve(ok(undefined))),
            spyOn(compose, "composeProxyRunning").mockImplementation(() => Promise.resolve(ok(false))),
            spyOn(compose, "composeUp").mockImplementation(() =>
                Promise.resolve(
                    opts.composeUpFails ? err({ type: "container_start_failed", message: "stub: stop the gate after the containers step" }) : ok(undefined),
                ),
            ),
            spyOn(embeddingSetup, "ensureEmbedderReady").mockImplementation(() => Promise.resolve(ok(undefined))),
        );
        return steps;
    }

    test("direct mode starts the engine, the images, the containers, and the embedder", async () => {
        const steps = recordSteps({ composeUpFails: false });

        const ready = await ensureProxyReady("direct", { ...DEFAULT_PROXY_READY_OPTS, interactiveLogin: false, onStep: (id) => steps.push(id) });

        expect(ready.isOk()).toBe(true);
        expect(steps).toEqual(["container_engine", "images", "containers", "embedder"]);
    });

    test("cliproxy mode adds the proxy step before the images", async () => {
        const steps = recordSteps({ composeUpFails: true });
        // A staged credential passes the login check with no prompt. The gate writes the proxy config, thus a
        // config that the test created is removed with the credential.
        const credentialPath = join(env.cliproxyAuthDir, "steps-test.json");
        const configExisted = existsSync(env.cliproxyConfigPath);
        assertTestSandbox(credentialPath);
        assertTestSandbox(env.cliproxyConfigPath);
        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        writeFileSync(credentialPath, JSON.stringify({ type: "gemini" }));

        try {
            const ready = await ensureProxyReady("cliproxy", { ...DEFAULT_PROXY_READY_OPTS, interactiveLogin: false, onStep: (id) => steps.push(id) });
            expect(ready.isErr()).toBe(true);
        } finally {
            rmSync(credentialPath, { force: true });
            if (!configExisted) rmSync(env.cliproxyConfigPath, { force: true });
        }

        expect(steps).toEqual(["container_engine", "proxy", "images", "containers"]);
    });

    test("a running Postgres of a different data root stops the gate before the provider login", async () => {
        const mounts = JSON.stringify([{ Type: "bind", Source: "/old/inflexa/postgres-dev", Destination: "/var/lib/postgresql" }]);
        recordSteps({ composeUpFails: false, postgres: `true ${mounts}\n` });

        const ready = await ensureProxyReady("cliproxy", { ...DEFAULT_PROXY_READY_OPTS, interactiveLogin: false });

        const failure = ready._unsafeUnwrapErr();
        expect(failure.message).toStartWith(`The running ${compose.POSTGRES_CONTAINER_NAME} keeps its data in /old/inflexa/postgres-dev`);
    });

    test("the pull progress callback reaches the pull of the images", async () => {
        recordSteps({ composeUpFails: true });
        const onPullProgress = (): void => undefined;
        let given: unknown;
        spies.push(
            spyOn(compose, "composePullIfMissing").mockImplementation((_rt, _mode, callback) => {
                given = callback;
                return Promise.resolve(ok(undefined));
            }),
        );

        const ready = await ensureProxyReady("direct", { ...DEFAULT_PROXY_READY_OPTS, interactiveLogin: false, onPullProgress });

        const failure = ready._unsafeUnwrapErr();
        expect(failure).toBeInstanceOf(ProxyError);
        expect(failure.message).toContain("Failed to start containers");
        expect(given).toBe(onPullProgress);
    });
});

describe("describeLoginFailure", () => {
    test("a callback port that the engine could not publish is named, with the output of the engine", () => {
        const output = [
            "docker: Error response from daemon: driver failed programming external connectivity on endpoint x: Bind for 127.0.0.1:1455 failed: port is already allocated.",
        ];
        const message = describeLoginFailure("OpenAI (Codex/GPT)", 125, output, 1455);
        expect(message).toContain("OpenAI (Codex/GPT) login failed (exit code 125).");
        expect(message).toContain("The callback port 1455 is in use on this machine.");
        expect(message).toContain("port is already allocated");
    });

    test("each other failure prints the tail of the output, and names no port", () => {
        const output = Array.from({ length: 60 }, (_, i) => `line ${i}`);
        const message = describeLoginFailure("Claude (Anthropic)", 1, output, 54545);
        expect(message).not.toContain("is in use");
        expect(message).toContain("line 59");
        expect(message).not.toContain("line 19\n");
    });
});

describe("the data root", () => {
    const local = { freeBytes: 50 * 1024 ** 3, networkFilesystem: null, earlierData: false, timedOut: false };

    function root(overrides: Partial<DataRoot>): DataRoot {
        return { path: "/scratch/u/inflexa", source: "env", defaultPath: "/home/u/.local/share/inflexa", error: null, ...overrides };
    }

    test("a Linux statfs type names each network filesystem, and a local type names none", () => {
        expect(networkFilesystemOfType(0x6969)).toBe("NFS");
        expect(networkFilesystemOfType(0xfe534d42)).toBe("SMB");
        // A 32-bit kernel gives the CIFS magic as a negative signed long.
        expect(networkFilesystemOfType(0xff534d42 | 0)).toBe("SMB");
        expect(networkFilesystemOfType(0x0bd00bd0)).toBe("Lustre");
        expect(networkFilesystemOfType(0x47504653)).toBe("GPFS");
        expect(networkFilesystemOfType(0x00c36400)).toBe("CephFS");
        expect(networkFilesystemOfType(0x19830326)).toBe("BeeGFS");
        expect(networkFilesystemOfType(0x5346414f)).toBe("AFS");
        expect(networkFilesystemOfType(0x6b414653)).toBe("AFS");
        expect(networkFilesystemOfType(0x01021997)).toBe("9p");
        expect(networkFilesystemOfType(0x65735546)).toBe("FUSE");
        expect(networkFilesystemOfType(0xef53)).toBeNull();
    });

    test("the macOS mount table gives the type of the longest mount point that holds the path", () => {
        const table = [
            "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
            "server:/export/home on /Volumes/home (nfs, nodev, nosuid, mounted by u)",
            "//u@files/share on /Volumes/share (smbfs, nodev, nosuid, mounted by u)",
            "afp_server on /Volumes/afp (afpfs, nodev, nosuid, mounted by u)",
            "https://dav.example/ on /Volumes/dav (webdav, nodev, nosuid, mounted by u)",
            "/dev/disk5s1 on /Volumes/home/local (apfs, local, journaled)",
        ].join("\n");
        expect(networkFilesystemInMountTable(table, "/Volumes/home/u/inflexa")).toBe("NFS");
        expect(networkFilesystemInMountTable(table, "/Volumes/share")).toBe("SMB");
        expect(networkFilesystemInMountTable(table, "/Volumes/afp/inflexa")).toBe("AFP");
        expect(networkFilesystemInMountTable(table, "/Volumes/dav/inflexa")).toBe("WebDAV");
        expect(networkFilesystemInMountTable(table, "/Volumes/home/local/inflexa")).toBeNull();
        expect(networkFilesystemInMountTable(table, "/Volumes/homework")).toBeNull();
        expect(networkFilesystemInMountTable(table, "/Users/u/.local/share/inflexa")).toBeNull();
    });

    test("setup shows the root, its origin, and its free space", () => {
        expect(dataRootNotes(root({}), local)).toEqual([{ level: "info", text: "Data root: /scratch/u/inflexa (from INFLEXA_DATA_DIR, 50.0 GiB free)." }]);
        expect(dataRootNotes(root({ source: "config" }), { ...local, freeBytes: null })[0]?.text).toBe(
            `Data root: /scratch/u/inflexa (from "dataDir" in ${env.configPath}, free space unknown).`,
        );
    });

    test("a root on a network filesystem gets a warning that says how to move it", () => {
        const notes = dataRootNotes(root({}), { ...local, networkFilesystem: "NFS" });
        expect(notes[1]?.level).toBe("warn");
        expect(notes[1]?.text).toStartWith("The data root is on a network filesystem (NFS). SQLite is not safe there");
        expect(notes[1]?.text).toContain(`Set INFLEXA_DATA_DIR, or the "dataDir" key of ${env.configPath}, to a folder on a local disk`);
    });

    test("a filesystem that does not answer in time gives unknown facts and a warning, and setup continues", async () => {
        const hung = { timeoutMs: 20, statfs: (): Promise<never> => new Promise<never>(() => undefined), localFolders: [] };
        const facts = await inspectDataRoot(root({ path: tmpdir() }), hung);
        expect(facts).toEqual({ freeBytes: null, networkFilesystem: null, earlierData: false, timedOut: true });
        expect(dataRootNotes(root({}), facts, hung)[1]).toEqual({
            level: "warn",
            text: "The filesystem of the data root did not answer in 0.02 s. A network filesystem that hangs is a frequent cause: move the data root to a local disk.",
        });
    });

    test("data in the default root stays there, and setup says where it is", async () => {
        const home = mkdtempSync(join(tmpdir(), "inflexa-data-root-"));
        try {
            const defaultPath = join(home, "default");
            mkdirSync(defaultPath);
            const moved = root({ path: join(home, "scratch", "inflexa"), defaultPath });
            expect((await inspectDataRoot(moved)).earlierData).toBe(false);

            writeFileSync(join(defaultPath, "agent.db"), "");
            const facts = await inspectDataRoot(moved);
            expect(facts.earlierData).toBe(true);
            // The root does not exist yet, thus the free space comes from its nearest folder.
            expect(facts.freeBytes).toBeGreaterThan(0);
            expect(dataRootNotes(moved, facts).at(-1)?.text).toBe(
                `The default data root ${defaultPath} still holds data. Inflexa does not move data between roots: copy what you want to keep, or delete the old folder.`,
            );
            expect(existsSync(join(defaultPath, "agent.db"))).toBe(true);

            // The same folder in a different spelling is not a different root.
            expect((await inspectDataRoot(root({ path: `${defaultPath}/`, defaultPath, source: "env" }))).earlierData).toBe(false);
            expect((await inspectDataRoot(root({ path: join(home, ".", "default"), defaultPath, source: "env" }))).earlierData).toBe(false);
            symlinkSync(defaultPath, join(home, "link"));
            expect((await inspectDataRoot(root({ path: join(home, "link"), defaultPath, source: "env" }))).earlierData).toBe(false);
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});

/** A `statfs` answer with `freeBytes` free, of a local ext4 filesystem unless `type` names a different one. */
function localStatfs(freeBytes: number, type = 0xef53): StatsFs {
    return { type, bsize: 4096, frsize: 4096, blocks: 1e9, bfree: freeBytes / 4096, bavail: freeBytes / 4096, files: 1e6, ffree: 1e6 };
}

describe("the offer of a local data root", () => {
    const GiB = 1024 ** 3;
    let home: string;
    let selects: { message: string; labels: string[] }[];

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "inflexa-local-root-"));
        selects = [];
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
        rmSync(env.configPath, { force: true });
    });

    /** A default root in `home/default`, whose filesystem has `freeBytes` free. Each other folder has 500 GiB. */
    function lowDiskOpts(freeBytes: number, localFolders: readonly string[]) {
        const defaultPath = join(home, "default");
        mkdirSync(defaultPath);
        return {
            root: { path: defaultPath, source: "default" as const, defaultPath, error: null },
            opts: {
                ...DEFAULT_DATA_ROOT_PROBE_OPTS,
                localFolders,
                statfs: (path: string): Promise<StatsFs> => Promise.resolve(localStatfs(path === defaultPath ? freeBytes : 500 * GiB)),
            },
        };
    }

    function stubSelect(pick: (labels: { value: string; label: string }[]) => string) {
        const spy = spyOn(cliPrompts, "select").mockImplementation((message: string, options: { value: string; label: string }[]) => {
            selects.push({ message, labels: options.map((option) => option.label) });
            return Promise.resolve(pick(options));
        });
        onTestFinished(() => spy.mockRestore());
        return spy;
    }

    test("a default root with little free space offers a local folder, and a yes writes `dataDir`", async () => {
        const scratch = join(home, "scratch", "u");
        mkdirSync(scratch, { recursive: true });
        const { root, opts } = lowDiskOpts(2 * GiB, [scratch, join(home, "absent", "u")]);
        stubSelect((options) => present(options[0]).value);

        const facts = await inspectDataRoot(root, opts);
        const moved = await offerLocalDataRoot(root, facts, opts);

        expect(moved._unsafeUnwrap()).toBe(join(scratch, "inflexa"));
        expect(readConfig().dataDir).toBe(join(scratch, "inflexa"));
        expect(selects[0]?.labels).toEqual([`${join(scratch, "inflexa")} (500.0 GiB free)`, `Keep ${root.path}`, "Type a different folder"]);
        // Setup never moves data: the old root keeps each file.
        expect(existsSync(root.path)).toBe(true);
    });

    test("with no local folder found, the offer keeps the root by default, and a typed folder is written", async () => {
        const { root, opts } = lowDiskOpts(2 * GiB, [join(home, "absent", "u")]);
        stubSelect((options) => present(options.at(-1)).value);
        const typed = spyOn(cliPrompts, "promptText").mockImplementation(() => Promise.resolve("/mnt/local/u/inflexa"));
        onTestFinished(() => typed.mockRestore());

        const moved = await offerLocalDataRoot(root, await inspectDataRoot(root, opts), opts);

        expect(selects[0]?.labels[0]).toBe(`Keep ${root.path}`);
        expect(moved._unsafeUnwrap()).toBe("/mnt/local/u/inflexa");
        expect(readConfig().dataDir).toBe("/mnt/local/u/inflexa");
    });

    test("a keep writes nothing", async () => {
        const { root, opts } = lowDiskOpts(2 * GiB, []);
        stubSelect((options) => present(options[0]).value);

        const moved = await offerLocalDataRoot(root, await inspectDataRoot(root, opts), opts);

        expect(moved._unsafeUnwrap()).toBeNull();
        expect(existsSync(env.configPath)).toBe(false);
    });

    test("a root with enough space, or a root that a setting names, gets no offer", async () => {
        const { root, opts } = lowDiskOpts(100 * GiB, []);
        const spy = stubSelect(() => "unused");

        expect((await offerLocalDataRoot(root, await inspectDataRoot(root, opts), opts))._unsafeUnwrap()).toBeNull();
        const named = { ...root, source: "env" as const };
        const lowFacts = { freeBytes: 1 * GiB, networkFilesystem: "NFS", earlierData: false, timedOut: false };
        expect((await offerLocalDataRoot(named, lowFacts, opts))._unsafeUnwrap()).toBeNull();
        expect(spy).not.toHaveBeenCalled();
    });

    // The NFS magic of `statfs` names a network filesystem only on Linux. On macOS the mount table decides.
    test.if(process.platform === "linux")("a local folder on a network filesystem is no candidate", async () => {
        const scratch = join(home, "scratch", "u");
        mkdirSync(scratch, { recursive: true });
        const { root, opts } = lowDiskOpts(2 * GiB, [scratch]);
        stubSelect((options) => present(options[0]).value);
        const nfs = {
            ...opts,
            statfs: (path: string) => Promise.resolve(path === root.path ? localStatfs(2 * GiB) : localStatfs(500 * GiB, 0x6969)),
        };

        expect((await offerLocalDataRoot(root, await inspectDataRoot(root, nfs), nfs))._unsafeUnwrap()).toBeNull();
        expect(selects[0]?.labels[0]).toBe(`Keep ${root.path}`);
    });

    test("a root with little free space gets a warning that names the space that the sandbox needs", () => {
        const notes = dataRootNotes(
            { path: "/home/u/.local/share/inflexa", source: "default", defaultPath: "/home/u/.local/share/inflexa", error: null },
            { freeBytes: 2 * GiB, networkFilesystem: null, earlierData: false, timedOut: false },
        );
        expect(notes[1]).toEqual({
            level: "warn",
            text: `The data root has 2.0 GiB free. The sandbox images and the package store use about 20 GB. Set INFLEXA_DATA_DIR, or the "dataDir" key of ${env.configPath}, to a folder on a local disk with more space. Then run \`inflexa setup\` again.`,
        });
    });
});

/** A Linux session with no display, no SSH connection, and no browser setting: a `docker exec` or a VS Code Remote terminal. */
const HEADLESS_SESSION = {
    sshConnection: null,
    display: false,
    platform: "linux" as const,
    wsl: false,
    browserVarSet: false,
    configBrowser: undefined,
};

describe("browserAdvice", () => {
    test("a session with no display and no SSH connection gets the advice", () => {
        expect(browserAdvice(HEADLESS_SESSION)).toBe(
            "No browser can open in this session: it has no display, and no SSH connection that setup can see " +
                "(for example docker exec, kubectl exec, a reattached tmux, or VS Code Remote). A sign-in prints its URL, and you open it by hand. " +
                `To stop each browser launch, set INFLEXA_BROWSER=never, or "browser": "never" in ${env.configPath}.`,
        );
    });

    test.each([
        ["a display", { display: true }],
        ["an SSH connection, which the sign-in names by itself", { sshConnection: "10.0.0.1 5000 10.0.0.2 22" }],
        ["WSL, which opens through Windows", { wsl: true }],
        ["macOS", { platform: "darwin" as const }],
        ["INFLEXA_BROWSER set", { browserVarSet: true }],
        ["the `browser` key set", { configBrowser: "auto" as const }],
    ])("a session with %s gets none", (_name, over) => {
        expect(browserAdvice({ ...HEADLESS_SESSION, ...over })).toBeNull();
    });
});

describe("executorReadout", () => {
    const user = { uid: 1001, gid: 1001, groups: [1001, 2000] };

    function readout(executor: SandboxExecutor, extra: Partial<container.DetectedExecutor> = {}, rt = container.runtimes.podman) {
        return executorReadout(rt, { executor, ociRuntime: "crun", podmanVersion: "5.4.0", ...extra });
    }

    test("a VM that masks the owner needs nothing", () => {
        expect(readout({ kind: "vm", bindOwnership: "masked" }, {}, container.runtimes.docker)).toEqual([
            { level: "info", text: "Sandbox engine: Docker in a VM. Its file sharing lets the sandbox read and write your files." },
        ]);
    });

    test("a podman machine shows the true owner, thus the step tree opens to each user", () => {
        expect(readout({ kind: "vm", bindOwnership: "host-preserved" })).toEqual([
            {
                level: "info",
                text: "Sandbox engine: Podman in a VM that shows the true owner of each file. The sandbox runs as uid 1000, and its step tree is writable by each user.",
            },
        ]);
    });

    test("rootful Docker drops to the user, with the groups", () => {
        expect(readout({ kind: "rootful", user, selinux: false }, {}, container.runtimes.docker)).toEqual([
            { level: "info", text: "Sandbox engine: rootful Docker. The sandbox runs as your user (uid 1001, gid 1001) with your groups." },
        ]);
    });

    test("SELinux gets `label=disable`", () => {
        expect(readout({ kind: "rootful", user, selinux: true }, {}, container.runtimes.docker)[1]).toEqual({
            level: "info",
            text: "SELinux labels the containers. The sandbox container runs with label=disable, thus it can read your files. No file on this machine gets a new label.",
        });
    });

    test("root on a rootful engine runs the sandbox as uid 1000", () => {
        expect(readout({ kind: "rootful", user: { uid: 0, gid: 0, groups: [0] }, selinux: false }, {}, container.runtimes.docker)[1]).toEqual({
            level: "warn",
            text: "You run setup as root. The sandbox never runs as root, thus it runs as uid 1000, and its step tree is writable by each user. Run Inflexa as your own user.",
        });
    });

    test("rootless Podman 5.1 or later with crun needs nothing", () => {
        expect(readout({ kind: "rootless-podman", selinux: false, keepId: "user-and-groups" })).toEqual([
            { level: "info", text: "Sandbox engine: rootless Podman 5.4.0. The sandbox maps to your user, with your groups." },
        ]);
    });

    test("rootless Podman before 5.1 cannot read project-group data", () => {
        expect(readout({ kind: "rootless-podman", selinux: false, keepId: "user" }, { podmanVersion: "4.9.3" })[1]).toEqual({
            level: "warn",
            text: "Podman 4.9.3 is older than 5.1, thus the sandbox gets none of your supplementary groups, and it cannot read the data of a project group. Use Podman 5.1 or later, or rootful Docker.",
        });
    });

    test("Podman before 4.3 runs the sandbox as uid 1000 with a world-writable step tree", () => {
        expect(readout({ kind: "rootless-podman", selinux: false, keepId: "unsupported" }, { podmanVersion: "4.2.1" })[1]).toEqual({
            level: "warn",
            text: "Podman 4.2.1 is older than 4.3 and has no keep-id user mapping. The sandbox runs as uid 1000, its step tree is writable by each user, and it cannot read a file that only you can read. Use Podman 4.3 or later.",
        });
    });

    test("rootless Podman without crun gets no project groups", () => {
        expect(readout({ kind: "rootless-podman", selinux: false, keepId: "user-and-groups" }, { ociRuntime: "runc" })[1]).toEqual({
            level: "warn",
            text: 'The OCI runtime of rootless Podman is runc, not crun, thus the sandbox gets none of your supplementary groups, and it cannot read the data of a project group. Set runtime = "crun" in containers.conf.',
        });
    });
});

// The engine step and the Postgres steps that `inflexa setup` and the setup routes of the server share. The engine and
// the compose calls are the spy level of the batch orchestration above. The config is the real sandboxed file.
describe("the engine step that setup and the engine route share", () => {
    const spies: { mockRestore: () => void }[] = [];
    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
        rmSync(env.configPath, { force: true });
    });

    test("an engine that answers and can run the sandbox becomes the runtime of the config, and only that engine is probed", async () => {
        const probed: string[] = [];
        spies.push(
            spyOn(container, "ensureReady").mockImplementation((rt) => {
                probed.push(rt.id);
                return Promise.resolve(ok(undefined));
            }),
            spyOn(container, "resolveSandboxExecutor").mockImplementation(() => Promise.resolve(ok(VM_EXECUTOR))),
        );

        await awaitOk(selectEngine(container.runtimes.podman));

        expect(readConfig().runtime).toBe("podman");
        expect(probed).toEqual(["podman"]);
    });

    test.each([["not_installed"], ["not_running"], ["denied"]] as const)(
        "an engine that does not answer (%s) is refused with that reason and its message, with no fallback, and the config is not written",
        async (reason) => {
            spies.push(
                spyOn(container, "ensureReady").mockImplementation((rt) =>
                    Promise.resolve(rt.id === "podman" ? ok(undefined) : err(new container.EngineNotReadyError(`Docker: ${reason}.`, reason))),
                ),
            );

            expect((await selectEngine(container.runtimes.docker))._unsafeUnwrapErr()).toEqual({
                type: "engine_refused",
                reason,
                message: `Docker: ${reason}.`,
            });
            expect(existsSync(env.configPath)).toBe(false);
        },
    );

    test("an engine whose info does not read is selected: the boot reports that fault", async () => {
        spies.push(
            spyOn(container, "ensureReady").mockImplementation(() => Promise.resolve(ok(undefined))),
            spyOn(container, "resolveSandboxExecutor").mockImplementation(() =>
                Promise.resolve(err({ type: "engine_info_failed", message: "Could not read the Docker engine info." })),
            ),
        );

        await awaitOk(selectEngine(container.runtimes.docker));

        expect(readConfig().runtime).toBe("docker");
        expect(await awaitOk(engineExecutor(container.runtimes.docker))).toBeNull();
    });

    test("engineExecutor gives the sandbox fact of an engine that can run the sandbox", async () => {
        spies.push(spyOn(container, "resolveSandboxExecutor").mockImplementation(() => Promise.resolve(ok(VM_EXECUTOR))));
        expect(await awaitOk(engineExecutor(container.runtimes.docker))).toEqual(VM_EXECUTOR);
    });
});

describe("the Postgres steps that setup and the Postgres route share (provisionPostgresStack)", () => {
    const CONN: PostgresConnection = { host: "localhost", port: 6000, database: "inflexa", user: "inflexa", password: "inflexa" };
    const spies: { mockRestore: () => void }[] = [];
    /** Each engine call of the steps, in order. */
    let calls: string[];
    /** Each step that the steps started, in order. */
    let steps: string[];

    /** The compose and Postgres calls of the steps: each one records itself and succeeds unless `fail` names it. */
    function stack(fail: { readonly call: string; readonly message: string } | null = null, available = true): void {
        const answer = (call: string): Result<void, PostgresError> =>
            fail?.call === call ? err({ type: "container_start_failed", message: fail.message }) : ok(undefined);
        spies.push(
            spyOn(compose, "composeAvailable").mockImplementation(() => {
                calls.push("available");
                return Promise.resolve(available);
            }),
            spyOn(compose, "writeComposeFile").mockImplementation((conn, mode) => {
                calls.push(`write ${conn.port} ${mode}`);
                return answer("write");
            }),
            spyOn(compose, "composePull").mockImplementation(() => {
                calls.push("pull all");
                return Promise.resolve(answer("pull all"));
            }),
            spyOn(compose, "composePullIfMissing").mockImplementation((_rt, mode, onProgress) => {
                calls.push(`pull missing ${mode}`);
                onProgress({ doneBytes: 40, totalBytes: 120 });
                return Promise.resolve(answer("pull missing"));
            }),
            spyOn(compose, "composeUp").mockImplementation((_rt, mode) => {
                calls.push(`up ${mode}`);
                return Promise.resolve(answer("up"));
            }),
            spyOn(postgresModule, "provisionPostgres").mockImplementation((options) => {
                calls.push(`database start=${String(options.start)} force=${String(options.force)}`);
                return Promise.resolve(
                    fail?.call === "database"
                        ? err({ type: "vector_install_failed", message: fail.message })
                        : ok({ kind: "provisioned" as const, conn: CONN }),
                );
            }),
        );
    }

    function stackOpts(over: Partial<PostgresStackOpts> = {}): PostgresStackOpts & { progress: BootPullProgress[] } {
        const progress: BootPullProgress[] = [];
        return {
            force: false,
            start: true,
            onStep: (id) => steps.push(id),
            onPullProgress: (p) => progress.push(p),
            progress,
            ...over,
        };
    }

    beforeEach(() => {
        calls = [];
        steps = [];
    });
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    test("each step runs in order: the compose file, the missing images with their progress, the containers, and the database", async () => {
        stack();
        const opts = stackOpts();

        await awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, opts));

        expect(steps).toEqual(["compose_file", "images", "containers", "database"]);
        expect(calls).toEqual(["available", "write 6000 cliproxy", "pull missing cliproxy", "up cliproxy", "database start=true force=false"]);
        expect(opts.progress).toEqual([{ doneBytes: 40, totalBytes: 120 }]);
    });

    test("`force` pulls each image again, as `--force` does", async () => {
        stack();
        await awaitOk(provisionPostgresStack(container.runtimes.podman, "direct", CONN, stackOpts({ force: true })));
        expect(calls).toEqual(["available", "write 6000 direct", "pull all", "up direct", "database start=true force=true"]);
    });

    test("`start: false` with no `force` pulls nothing and stops after the compose file, as `--no-start` does", async () => {
        stack();
        await awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts({ start: false })));
        expect(steps).toEqual(["compose_file"]);
        expect(calls).toEqual(["available", "write 6000 cliproxy"]);
    });

    test("`force` with `start: false` pulls each image again, then stops before the containers, as `--force --no-start` does", async () => {
        stack();
        const opts = stackOpts({ force: true, start: false });
        await awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, opts));
        expect(steps).toEqual(["compose_file", "images"]);
        expect(calls).toEqual(["available", "write 6000 cliproxy", "pull all"]);
        expect(opts.progress).toEqual([]);
    });

    test("`force` with `start: false` whose pull fails gives the step `images` with its message", async () => {
        stack({ call: "pull all", message: "the registry refused the pull" });
        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts({ force: true, start: false })))._unsafeUnwrapErr();
        expect(fault).toEqual({ step: "images", message: "the registry refused the pull" });
        expect(calls).toEqual(["available", "write 6000 cliproxy", "pull all"]);
    });

    test("no compose command fails the step `compose_file` with the remedy, and writes no compose file", async () => {
        stack(null, false);
        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();
        expect(fault).toEqual({ step: "compose_file", message: compose.composeMissingMessage(container.runtimes.docker) });
        expect(calls).toEqual(["available"]);
    });

    test.each([
        ["write", "compose_file", ["compose_file"]],
        ["pull missing", "images", ["compose_file", "images"]],
        ["up", "containers", ["compose_file", "images", "containers"]],
        ["database", "database", ["compose_file", "images", "containers", "database"]],
    ] as const)("a fault of `%s` fails the step `%s` with its message, and runs no later step", async (call, step, started) => {
        stack({ call, message: `the ${call} broke` });
        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();
        expect(fault).toEqual({ step, message: `the ${call} broke` });
        expect(steps).toEqual([...started]);
    });
});
