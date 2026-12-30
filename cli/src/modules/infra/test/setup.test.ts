import { afterEach, beforeEach, describe, expect, jest, onTestFinished, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, type StatsFs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { randomUUIDv7 } from "bun";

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
    readProviderCredentials,
    providerKindForSlug,
    listSetupModels,
    startStoppedProxy,
    readClaudeSettings,
    recordCliproxyProvider,
    retryWhileUnreachable,
    saveAutoChoices,
    type SetupListingOpts,
    selectDefaultModel,
    selectEngine,
    engineExecutor,
    postgresSetupFinished,
    provisionPostgresStack,
    setup,
    warnStalePins,
    writeDirectConnection,
    writeProbedDirectConnection,
    loginProvider,
    authenticate,
    MODEL_API_KEY_VAR,
    signInProvider,
    providerCallbackUrl,
    type ConnectionChangeCall,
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
import { agentsWithNoChoice, detectedMachine, resolveModelConnection, writeAgentModel, type ResolvedModelConnection } from "../../harness/config.ts";
import * as harnessConfig from "../../harness/config.ts";
import { __resetModelCacheForTest, type ModelAccess } from "../../proxy/models.ts";
import * as configModule from "../../../lib/config.ts";
import { readConfig, writeConfig } from "../../../lib/config.ts";
import type { ListedModel, ListModelsError } from "../../harness/model_listing.ts";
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
import { clearEnvVars, unsetEnvVar } from "../../../test_support/env_vars.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { resetDb } from "../../../test_support/db.ts";
import { databaseBytes, NEWEST_VERSION, placeDatabase } from "../../../test_support/schema_version.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { DEFAULT_STACK_VARS } from "../../../test_support/own_stack.ts";
import { runStackChild, srcPath } from "../../../test_support/stack_child.ts";
import { describeCause } from "../../../lib/cause.ts";
import { until, untilUnderFakeClock } from "../../../test_support/until.ts";
import { COUNTED_BODY_CHUNK, countedBody, faultyBody } from "../../../test_support/stream.ts";
import { endlessLoop } from "../../../test_support/endless_loop.ts";
import { HELPER_SECRET_PARTS, helperSecretFile } from "../../../test_support/helper_secret.ts";
import { MODEL_KEY_ACCOUNT, modelKeySourceOpts } from "../../customization/credentials.ts";
import { createCredentialSource } from "../../../lib/credential.ts";
import type { DirectConnectionBody } from "../../../api/setup.ts";
import type { SecretStore } from "../../customization/secret_store.ts";
import type { CaptureResult, ContainerRuntime } from "../../../lib/container.ts";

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
    const cred = { token: "sk-ping-0123456789abcdef", scheme: "bearer" } as const;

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

    const KEY = "sk-ant-secret-0123456789abcdef";

    /** The outcome of a ping with {@link KEY} that the endpoint answers with HTTP 500 and `body`. */
    function pingKey(body: string): ReturnType<typeof pingMessagesEndpoint> {
        return pingMessagesEndpoint("https://gw.corp/v1", "anthropic", { token: KEY, scheme: "x-api-key" }, "m-1", respondWith(body, { status: 500 }));
    }

    test("an error body that echoes the key across the cut of 300 characters gives an excerpt with no prefix of the key", async () => {
        const outcome = await pingKey(`${"x".repeat(280)}${KEY}`);

        expect(JSON.stringify(outcome)).not.toContain(KEY.slice(0, 20));
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: `${"x".repeat(280)}<the credential>` });
    });

    test("an error body that echoes the key inside the first 300 characters shows <the credential> at each copy", async () => {
        expect(await pingKey(`bad key ${KEY}, and again ${KEY}`)).toEqual({
            kind: "ambiguous",
            status: 500,
            excerpt: "bad key <the credential>, and again <the credential>",
        });
    });

    test("an escape sequence, a C1 control, and a bidi mark of an error body do not reach the excerpt (scenario: An escape sequence in an error body does not reach the terminal)", async () => {
        expect(await pingKey("bad\u001b[2J gateway\u009b31m \u202erorre\nend \u00fcber")).toEqual({
            kind: "ambiguous",
            status: 500,
            excerpt: "bad[2J gateway31m rorreend über",
        });
    });

    test("an echo of the key that a control character or a zero-width space divides shows <the credential> (scenario: A key that a control character divides is redacted)", async () => {
        const outcome = await pingKey(`bad key ${KEY.slice(0, 10)}\u0000${KEY.slice(10)} and ${KEY.slice(0, 5)}\u200b${KEY.slice(5)}`);

        expect(JSON.stringify(outcome)).not.toContain(KEY.slice(10));
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "bad key <the credential> and <the credential>" });
    });

    test("an echo of the key that a visible character outside ASCII divides shows <the credential>", async () => {
        const outcome = await pingKey(`bad key ${KEY.slice(0, 10)}\u00a0${KEY.slice(10)} and ${KEY.slice(0, 5)}é${KEY.slice(5)} end`);

        expect(JSON.stringify(outcome)).not.toContain(KEY.slice(10));
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "bad key <the credential> and <the credential> end" });
    });

    test.each([
        ["a space", `${KEY.slice(0, 10)} ${KEY.slice(10)}`],
        ["a line break and an indentation", `${KEY.slice(0, 10)}\n    ${KEY.slice(10)}`],
    ])("an echo of the key that %s divides shows <the credential>", async (_name, copy) => {
        const outcome = await pingKey(`bad key ${copy} end`);

        expect(JSON.stringify(outcome)).not.toContain(KEY.slice(10));
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "bad key <the credential> end" });
    });

    test.each([
        ["a letter outside ASCII", "sk-t\u00ebst-0123456789"],
        ["a space", "sk test 0123456789"],
    ])("a key with %s is not a header token, thus an echo of it gives no excerpt", async (_name, token) => {
        const outcome = await pingMessagesEndpoint(
            "https://gw.corp/v1",
            "anthropic",
            { token, scheme: "x-api-key" },
            "m-1",
            respondWith(`bad key ${token}`, { status: 500 }),
        );
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "" });
    });

    test("an empty key gives no excerpt, and the excerpt ends", async () => {
        const outcome = await pingMessagesEndpoint(
            "https://gw.corp/v1",
            "anthropic",
            { token: "", scheme: "x-api-key" },
            "m-1",
            respondWith("bad key", { status: 500 }),
        );
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "" });
    });

    test("a model-not-found body longer than the excerpt still names the model, and the excerpt is cut", async () => {
        const body = JSON.stringify({ error: { type: "not_found_error", message: `Model: m-1 ${"is not served here. ".repeat(20)}` } });
        expect(await ping(body)).toEqual({ kind: "model_not_found", excerpt: body.slice(0, 300) });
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

describe("probeCredentialSource", () => {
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
            { provider: "anthropic", baseURL: "https://api.anthropic.com/v1", protocol: "anthropic" },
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

    test("a listed id that is not printable ASCII is dropped, and the pre-fill reads only the clean ids (scenario: A listed model id that is not printable is dropped)", async () => {
        const { doFetch } = routeFetch({
            "/models": () =>
                Response.json({ data: [{ id: "claude-\u001b[2Jopus", created: 1_800_000_000 }, { id: "claude-\u202esonnet" }, { id: "claude-haiku-4-5" }] }),
        });
        const result = await probeCredentialSource(
            { provider: "anthropic", baseURL: "https://api.anthropic.com/v1", protocol: "anthropic" },
            { kind: "command", command: "printf tok-123", scheme: "x-api-key" },
            "claude-sonnet-5",
            doFetch,
        );
        const value = result._unsafeUnwrap();
        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") {
            expect(value.listedModels).toEqual([{ id: "claude-haiku-4-5" }]);
            expect(directModelPrefill(value.listedModels, "anthropic")).toBe("claude-haiku-4-5");
        }
    });

    test("a 2xx /models validates, sends the scheme + version headers, and returns the listed ids", async () => {
        const { doFetch, calls } = routeFetch({ "/models": () => Response.json({ data: [{ id: "claude-sonnet-5" }, { id: "claude-haiku-4-5" }] }) });
        const result = await probeCredentialSource(
            { provider: "anthropic", baseURL: "https://api.anthropic.com/v1", protocol: "anthropic" },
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
            { provider: "corp-gw", baseURL: "https://gw.corp/v1", protocol: "openai-compatible" },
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
            { provider: "anthropic", baseURL: "https://gw.corp/v1", protocol: "anthropic" },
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
            { provider: "corp-gw", baseURL: "https://gw.corp/v1", protocol: "openai-compatible" },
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
            { provider: "anthropic", baseURL: "https://gw.corp/v1", protocol: "anthropic" },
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
        expect(
            (
                await probeCredentialSource({ provider: "anthropic", baseURL: "https://gw.corp/v1", protocol: "anthropic" }, auth, "m", unauthorized.doFetch)
            )._unsafeUnwrapErr().message,
        ).toContain("bearer");
        const weird = routeFetch({
            "/models": () => new Response(null, { status: 404 }),
            "/messages": () => new Response("invalid token", { status: 500 }),
        });
        const value = (
            await probeCredentialSource({ provider: "anthropic", baseURL: "https://gw.corp/v1", protocol: "anthropic" }, auth, "m", weird.doFetch)
        )._unsafeUnwrap();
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
            { provider: "anthropic", baseURL: "https://api.anthropic.com/v1", protocol: "anthropic" },
            { kind: "command", command: "true", scheme: "x-api-key" },
            "claude-sonnet-5",
            doFetch,
        );
        expect(result._unsafeUnwrapErr()).toEqual({
            message: "The credential command did not produce a token: credential command produced no token (true).",
        });
        expect(calls).toHaveLength(0);
    });

    test("a token that a header cannot carry fails before any fetch, and the message holds no text of it", async () => {
        const { doFetch, calls } = routeFetch({ "/models": () => Response.json({ data: [] }) });
        const result = await probeCredentialSource(
            { provider: "anthropic", baseURL: "https://api.anthropic.com/v1" },
            { kind: "command", command: "printf 'warning: cache %s\\ntok-%s' miss 123", scheme: "x-api-key" },
            "claude-sonnet-5",
            doFetch,
        );
        expect(result._unsafeUnwrapErr()).toEqual({
            message:
                "The credential command did not produce a token: the token is empty, or holds a character that is not visible ASCII, for example a space or a line break inside it.",
        });
        expect(calls).toHaveLength(0);
    });

    test.each([
        ["anthropic", "https://gw.corp/v1/messages"],
        ["corp-gw", "https://gw.corp/v1/chat/completions"],
    ])("an endpoint with no protocol uses the protocol that its provider implies: %s pings %s", async (provider, ping) => {
        const { doFetch, calls } = routeFetch({
            "/models": () => new Response(null, { status: 404 }),
            [ping.slice("https://gw.corp/v1".length)]: () => Response.json({}),
        });
        const result = await probeCredentialSource(
            { provider, baseURL: "https://gw.corp/v1" },
            { kind: "command", command: "printf gw-tok", scheme: "bearer" },
            "gw-model",
            doFetch,
        );
        expect(result._unsafeUnwrap().outcome).toBe("pass");
        expect(calls.map((call) => call.url)).toEqual(["https://gw.corp/v1/models", ping]);
    });
});

/** The most of an error answer that a probe reads. */
const ERROR_BODY_BOUND = 64 * 1024;

/** The most of a `/models` listing that a probe reads. */
const LISTING_BOUND = 8 * 1024 * 1024;

/** A `/models` listing of `gw-model-1` whose description makes the body exactly `bytes` long. */
function listingOf(bytes: number): string {
    const shell = (description: string): string => `{"data":[{"id":"gw-model-1","description":"${description}"}]}`;
    return shell("x".repeat(bytes - shell("").length));
}

/**
 * A key of 8000 visible ASCII characters: the setup route takes a key of at most 8192 of them. Nine copies back to back
 * pass the bound of an error answer, and the bound cuts the ninth copy.
 */
const LONG_KEY = Array.from({ length: 8000 }, (_, i) => String.fromCharCode(0x21 + ((i * 37) % 94))).join("");

/** The first part of `key` with `length` characters that `text` holds, or `undefined`. */
function keyPartIn(text: string, key: string, length: number): string | undefined {
    for (let start = 0; start + length <= key.length; start++) {
        const part = key.slice(start, start + length);
        if (text.includes(part)) return part;
    }
    return undefined;
}

// The endpoint is the choice of the client, thus a probe reads each body up to a bound and cancels the rest. A stream in
// the test counts the bytes that a read pulls. A local server gives a body with no end over the real fetch.
describe("the bound of an endpoint body that a probe reads", () => {
    const KEY = "sk-ant-secret-0123456789abcdef";
    const KEY_CRED = { token: KEY, scheme: "x-api-key" } as const;
    const GATEWAY = { provider: "corp-gw", baseURL: "https://gw.corp/v1", protocol: "openai-compatible" } as const;
    const COMMAND_AUTH = { kind: "command", command: "printf gw-tok", scheme: "bearer" } as const;
    /** The excerpt of an answer that starts with `bad key <KEY> `, then `x` to its end. */
    const ECHO_EXCERPT = `bad key <the credential> ${"x".repeat(300)}`.slice(0, 300);

    /**
     * A local endpoint that answers each request with `status`, then `head`, then an `"endless"` filler. Each request
     * records its path and its body: `cancelled` of the body settles when the server sees the read cancelled.
     */
    function endlessEndpoint(status: number, head: string): { baseURL: string; requests: { path: string; body: ReturnType<typeof countedBody> }[] } {
        const requests: { path: string; body: ReturnType<typeof countedBody> }[] = [];
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                const body = countedBody([head], "endless");
                requests.push({ path: new URL(request.url).pathname, body });
                return new Response(body.stream, { status });
            },
        });
        onTestFinished(() => server.stop(true));
        return { baseURL: `http://127.0.0.1:${String(server.port)}/v1`, requests };
    }

    test("an error answer with no end gives the excerpt of its first bytes with the key replaced, and the endpoint sees the read cancelled", async () => {
        const endpoint = endlessEndpoint(500, `bad key ${KEY} `);

        const outcome = await pingMessagesEndpoint(endpoint.baseURL, "anthropic", KEY_CRED, "m-1", fetch);

        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: ECHO_EXCERPT });
        expect(endpoint.requests.map((request) => request.path)).toEqual(["/v1/messages"]);
        await present(endpoint.requests[0]).body.cancelled;
    }, 5_000);

    test("an error answer of 10 MiB is read to its bound of 64 KiB and at most two chunks more, then cancelled", async () => {
        const body = countedBody([`bad key ${KEY} `], 10 * 1024 * 1024);

        const outcome = await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", () =>
            Promise.resolve(new Response(body.stream, { status: 500 })),
        );

        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: ECHO_EXCERPT });
        expect(body.pulled()).toBeLessThanOrEqual(ERROR_BODY_BOUND + 2 * COUNTED_BODY_CHUNK);
        await body.cancelled;
    });

    test("an error answer past the bound whose cancel fails still gives the excerpt of its first bytes", async () => {
        const body = countedBody([`bad key ${KEY} `], 2 * ERROR_BODY_BOUND, new Error("the socket is gone"));

        const outcome = await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", () =>
            Promise.resolve(new Response(body.stream, { status: 500 })),
        );

        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: ECHO_EXCERPT });
        await body.cancelled;
    });

    test("a key and a character that a chunk boundary cuts are whole in the excerpt", async () => {
        const umlaut = new TextEncoder().encode("ü");
        const body = countedBody([`bad key ${KEY.slice(0, 12)}`, `${KEY.slice(12)} at `, umlaut.subarray(0, 1), umlaut.subarray(1), "ber"], 0);

        const outcome = await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", () =>
            Promise.resolve(new Response(body.stream, { status: 500 })),
        );

        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "bad key <the credential> at über" });
    });

    test("an error answer whose read fails gives the bytes before the fault with the key replaced, less as many characters of the key alphabet at its end as the key less one", async () => {
        // A cut of one character more takes the `>` of the marker, and a cut of one character less keeps the `,` of the tail.
        // The cut counts no space, because a space can divide a copy of the key.
        const tail = ", then the gateway closed it early.";
        expect(tail.replaceAll(" ", "")).toHaveLength(KEY.length - 1);

        const outcome = await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", () =>
            Promise.resolve(new Response(faultyBody(`upstream reset ${KEY}${tail}`, new Error("connection reset")), { status: 502 })),
        );

        expect(outcome).toEqual({ kind: "ambiguous", status: 502, excerpt: "upstream reset <the credential>" });
    });

    test("an error answer whose read fails inside an echo of the key gives an excerpt with no prefix of the key", async () => {
        const outcome = await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", () =>
            Promise.resolve(new Response(faultyBody(`invalid x-api-key: ${KEY.slice(0, -1)}`, new Error("connection reset")), { status: 500 })),
        );

        expect(JSON.stringify(outcome)).not.toContain(KEY.slice(0, 12));
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "invalid x-api-key: " });
    });

    test("an error answer whose read fails inside an echo of the key that letters outside ASCII follow gives an excerpt with no prefix of the key", async () => {
        const outcome = await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", () =>
            Promise.resolve(new Response(faultyBody(`upstream reset ${KEY.slice(0, -1)}ééé`, new Error("connection reset")), { status: 500 })),
        );

        expect(JSON.stringify(outcome)).not.toContain(KEY.slice(0, 12));
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "upstream reset " });
    });

    test("an error answer whose read fails after fewer characters than the key less one gives an empty excerpt", async () => {
        const outcome = await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", () =>
            Promise.resolve(new Response(faultyBody(KEY.slice(0, 20), new Error("connection reset")), { status: 500 })),
        );

        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "" });
    });

    test("an error answer past the bound that echoes a long key back to back gives an excerpt with no part of the key of 12 characters", async () => {
        const body = LONG_KEY.repeat(9);
        expect(Buffer.byteLength(body)).toBeGreaterThan(ERROR_BODY_BOUND);

        const outcome = await pingMessagesEndpoint(
            "https://gw.corp/v1",
            "anthropic",
            { token: LONG_KEY, scheme: "x-api-key" },
            "m-1",
            respondWith(body, { status: 500 }),
        );

        expect(keyPartIn("excerpt" in outcome ? outcome.excerpt : "", LONG_KEY, 12)).toBeUndefined();
        expect(outcome).toEqual({ kind: "ambiguous", status: 500, excerpt: "" });
    });

    test("a whole error answer keeps the characters at its end", async () => {
        const body = JSON.stringify({ error: { type: "api_error", message: "the upstream model is overloaded" } });

        expect(await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", respondWith(body, { status: 500 }))).toEqual({
            kind: "ambiguous",
            status: 500,
            excerpt: body,
        });
    });

    test("an error answer with no body gives an empty excerpt", async () => {
        expect(await pingMessagesEndpoint("https://gw.corp/v1", "anthropic", KEY_CRED, "m-1", respondWith(null, { status: 500 }))).toEqual({
            kind: "ambiguous",
            status: 500,
            excerpt: "",
        });
    });

    test.each([
        ["exactly 8 MiB, which is the bound, gives its ids", LISTING_BOUND, [{ id: "gw-model-1" }]],
        ["8 MiB and one byte reads as no listing", LISTING_BOUND + 1, null],
    ])("a listing of %s, and the probe passes with no ping", async (_name, bytes, listed) => {
        const listing = listingOf(bytes);
        expect(Buffer.byteLength(listing)).toBe(bytes);
        const { doFetch, calls } = routeFetch({ "/models": () => new Response(listing) });

        const value = (await probeCredentialSource(GATEWAY, COMMAND_AUTH, "gw-model", doFetch))._unsafeUnwrap();

        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") {
            expect(value.listedModels).toEqual(listed);
            expect(value.validatedModel).toBeNull();
        }
        expect(calls.map((call) => call.url)).toEqual(["https://gw.corp/v1/models"]);
    });

    test("a listing with no end reads as no listing, the probe passes with no ping, and the endpoint sees the read cancelled", async () => {
        const endpoint = endlessEndpoint(200, '{"data":[{"id":"gw-model-1"}],"pad":"');

        const value = (await probeCredentialSource({ ...GATEWAY, baseURL: endpoint.baseURL }, COMMAND_AUTH, "gw-model", fetch))._unsafeUnwrap();

        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") expect(value.listedModels).toBeNull();
        expect(endpoint.requests.map((request) => request.path)).toEqual(["/v1/models"]);
        await present(endpoint.requests[0]).body.cancelled;
    }, 5_000);

    test.each([
        ["a listing that parses, whose read then fails", () => new Response(faultyBody('{"data":[{"id":"gw-model-1"}]}', new Error("connection reset")))],
        ["a listing with no body", () => new Response(null, { status: 200 })],
        [
            "a listing past the bound whose cancel fails",
            () => new Response(countedBody(['{"data":[{"id":"gw-model-1"}],"pad":"'], 2 * LISTING_BOUND, new Error("the socket is gone")).stream),
        ],
    ])("%s reads as no listing, and the probe passes with no ping", async (_name, answer) => {
        const { doFetch, calls } = routeFetch({ "/models": answer });

        const value = (await probeCredentialSource(GATEWAY, COMMAND_AUTH, "gw-model", doFetch))._unsafeUnwrap();

        expect(value.outcome).toBe("pass");
        if (value.outcome === "pass") expect(value.listedModels).toBeNull();
        expect(calls).toHaveLength(1);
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
        // A pre-existing sibling inside the models block (the `efforts` block, opaque to the connection
        // writer) and an unrelated top-level key must both survive the connection rewrite.
        seedConfig({ telemetry: true, models: { efforts: { sandbox: "low" }, connection: { mode: "cliproxy", provider: "openai" } } });
        recordCliproxyProvider("claude")._unsafeUnwrap();
        expect(readConfig().telemetry).toBe(true);
        expect(readModels()).toEqual({ efforts: { sandbox: "low" }, connection: { mode: "cliproxy", provider: "anthropic" } });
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

    /** The fields of a saved direct connection that describe its endpoint. No write of the setup sets one. */
    const DIRECT_TUNING = { contextWindow: 200_000, supportsMultiPartToolContent: true, requestTimeoutMs: 120_000, maxRetries: 3, fallbacks: "off" } as const;
    const SAME_ENDPOINT = { provider: "anthropic", baseURL: "https://api.anthropic.com/v1" } as const;
    const SAVED_DIRECT = { mode: "direct", ...SAME_ENDPOINT, auth: { kind: "stored", scheme: "x-api-key" }, ...DIRECT_TUNING } as const;
    const COMMAND_AUTH = { kind: "command", command: "/opt/mint-token", scheme: "bearer" } as const;

    test("scenario: a write on the endpoint of the saved connection keeps its fields — the tuning fields and each pin stay, and the model pins only an agent with no pin", () => {
        seedConfig({ telemetry: false, models: { connection: SAVED_DIRECT, agents: { sandbox: "claude-opus-5" } } });

        writeDirectConnection({ ...SAME_ENDPOINT, auth: COMMAND_AUTH }, { model: "claude-sonnet-5", keepPins: true })._unsafeUnwrap();

        expect(readModels()).toEqual({
            connection: { ...SAVED_DIRECT, auth: COMMAND_AUTH },
            agents: { sandbox: "claude-opus-5", conversation: "claude-sonnet-5" },
        });
    });

    test("scenario: a pin keeps the observer on the small model — the answered model of the terminal setup (keepPins false) pins the chat and sandbox agents only, and the tuning fields stay", () => {
        seedConfig({ telemetry: false, models: { connection: SAVED_DIRECT, agents: { sandbox: "claude-opus-5" } } });

        writeDirectConnection({ ...SAME_ENDPOINT, auth: COMMAND_AUTH }, { model: "claude-sonnet-5", keepPins: false })._unsafeUnwrap();

        expect(readModels()).toEqual({
            connection: { ...SAVED_DIRECT, auth: COMMAND_AUTH },
            agents: { sandbox: "claude-sonnet-5", conversation: "claude-sonnet-5" },
        });
    });

    test("scenario: a pin keeps the observer on its own choice — the answered model of the terminal setup keeps a saved observer of the same endpoint", () => {
        seedConfig({ telemetry: false, models: { connection: SAVED_DIRECT, agents: { sandbox: "claude-opus-5", observer: "claude-haiku-4-5" } } });

        writeDirectConnection({ ...SAME_ENDPOINT, auth: COMMAND_AUTH }, { model: "claude-sonnet-5", keepPins: false })._unsafeUnwrap();

        expect(readModels().agents).toEqual({ sandbox: "claude-sonnet-5", conversation: "claude-sonnet-5", observer: "claude-haiku-4-5" });
    });

    test("a write with no model on the same endpoint keeps the tuning fields and the pins, and its absent credential source drops the saved one", () => {
        seedConfig({ telemetry: false, models: { connection: SAVED_DIRECT, agents: { sandbox: "claude-opus-5" } } });

        writeDirectConnection(SAME_ENDPOINT)._unsafeUnwrap();

        // An absent `auth` is the env default, thus the stored source that setup removes after the write must go.
        const { auth: _stored, ...withoutAuth } = SAVED_DIRECT;
        expect(readModels()).toEqual({ connection: withoutAuth, agents: { sandbox: "claude-opus-5" } });
    });

    test.each([
        ["a different base URL", SAVED_DIRECT, { provider: "anthropic", baseURL: "https://gw.corp/v1" }],
        ["a different provider", SAVED_DIRECT, { provider: "deepseek", baseURL: "https://api.anthropic.com/v1" }],
        ["a different protocol", SAVED_DIRECT, { ...SAME_ENDPOINT, protocol: "openai-compatible" }],
        ["a saved cliproxy connection with the same fields", { ...SAVED_DIRECT, mode: "cliproxy" }, SAME_ENDPOINT],
        [
            "openai at the OpenAI API with openai-compatible written out, where the implied protocol is openai",
            { ...SAVED_DIRECT, provider: "openai", baseURL: "https://api.openai.com/v1" },
            { provider: "openai", baseURL: "https://api.openai.com/v1", protocol: "openai-compatible" },
        ],
    ] as const)("scenario: a write on a new endpoint pins each agent — %s gives only the new fields and the model for each agent", (_name, saved, input) => {
        seedConfig({ telemetry: false, models: { connection: saved, agents: { sandbox: "claude-opus-5" } } });

        writeDirectConnection({ ...input, auth: COMMAND_AUTH }, { model: "gw-model", keepPins: true })._unsafeUnwrap();

        expect(readModels()).toEqual({
            connection: { mode: "direct", ...input, auth: COMMAND_AUTH },
            agents: { sandbox: "gw-model", conversation: "gw-model" },
        });
    });

    const STORED_AUTH = { kind: "stored", scheme: "x-api-key" } as const;
    /** A direct connection at a gateway in the form that a person writes: no protocol, and a context window. */
    const SAVED_GATEWAY = { mode: "direct", provider: "anthropic", baseURL: "https://gw.example/v1", auth: STORED_AUTH, contextWindow: 200_000 } as const;
    const GATEWAY_PINS = { conversation: "claude-sonnet-5", sandbox: "claude-opus-5" } as const;

    test.each([
        ["a base URL with a trailing slash", SAVED_GATEWAY, { provider: "anthropic", baseURL: "https://gw.example/v1/" }],
        ["the implied protocol written out", SAVED_GATEWAY, { provider: "anthropic", baseURL: "https://gw.example/v1", protocol: "anthropic" }],
        [
            "a saved base URL with a trailing slash, written with none",
            { ...SAVED_GATEWAY, baseURL: "https://gw.example/v1/" },
            { provider: "anthropic", baseURL: "https://gw.example/v1" },
        ],
        [
            "openai at a gateway with the implied openai-compatible protocol written out",
            { ...SAVED_GATEWAY, provider: "openai" },
            { provider: "openai", baseURL: "https://gw.example/v1", protocol: "openai-compatible" },
        ],
        [
            "openai at a gateway saved with openai-compatible, written with no protocol",
            { ...SAVED_GATEWAY, provider: "openai", protocol: "openai-compatible" },
            { provider: "openai", baseURL: "https://gw.example/v1" },
        ],
    ] as const)(
        "scenario: a write form of the same endpoint keeps the connection — %s keeps the saved form, the contextWindow, and each pin",
        (_name, saved, input) => {
            seedConfig({ telemetry: false, models: { connection: saved, agents: GATEWAY_PINS } });

            writeDirectConnection({ ...input, auth: STORED_AUTH }, { model: "gw-model", keepPins: true })._unsafeUnwrap();

            expect(readModels()).toEqual({ connection: saved, agents: GATEWAY_PINS });
        },
    );

    test("a saved direct block on the same endpoint that does not parse is not kept: the write gives a block that resolves with no config error", () => {
        seedConfig({ telemetry: false, models: { connection: { ...SAVED_GATEWAY, contextWindow: "big" }, agents: GATEWAY_PINS } });

        writeDirectConnection(
            { provider: "anthropic", baseURL: "https://gw.example/v1", auth: STORED_AUTH },
            { model: "gw-model", keepPins: true },
        )._unsafeUnwrap();

        const pinned = { conversation: "gw-model", sandbox: "gw-model" };
        expect(readModels()).toEqual({
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://gw.example/v1", auth: STORED_AUTH },
            agents: pinned,
        });
        expect(resolveModelConnection()).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://gw.example/v1",
            protocol: "anthropic",
            auth: STORED_AUTH,
            agents: pinned,
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a saved cliproxy block that does not parse is not kept: the record of a sign-in gives a block that resolves with no config error", () => {
        seedConfig({
            telemetry: false,
            models: { connection: { mode: "cliproxy", provider: "anthropic", requestTimeoutMs: "slow" }, agents: { sandbox: "claude-haiku-5" } },
        });

        recordCliproxyProvider("claude")._unsafeUnwrap();

        expect(readModels()).toEqual({ connection: { mode: "cliproxy", provider: "anthropic" }, agents: { sandbox: "claude-haiku-5" } });
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            agents: { sandbox: "claude-haiku-5" },
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a write on the same endpoint keeps a key of the saved direct block that the schema does not declare", () => {
        seedConfig({ telemetry: false, models: { connection: { ...SAVED_GATEWAY, note: "kept by a person" }, agents: GATEWAY_PINS } });

        writeDirectConnection(
            { provider: "anthropic", baseURL: "https://gw.example/v1", auth: COMMAND_AUTH },
            { model: "gw-model", keepPins: true },
        )._unsafeUnwrap();

        expect(readModels()).toEqual({ connection: { ...SAVED_GATEWAY, note: "kept by a person", auth: COMMAND_AUTH }, agents: GATEWAY_PINS });
    });

    test("the record of a sign-in keeps a key of the saved cliproxy block that the schema does not declare", () => {
        const saved = { mode: "cliproxy", provider: "anthropic", requestTimeoutMs: 120_000, note: "kept by a person" };
        seedConfig({ telemetry: false, models: { connection: saved, agents: { sandbox: "claude-haiku-5" } } });

        recordCliproxyProvider("openai")._unsafeUnwrap();

        expect(readModels().connection).toEqual({ ...saved, provider: "openai" });
    });

    /** The fields of a saved cliproxy connection: each one is about the local proxy, which each provider shares. */
    const CLIPROXY_TUNING = { requestTimeoutMs: 120_000, maxRetries: 3, fallbacks: "off" } as const;

    test.each([
        ["the same provider keeps the timeouts and each choice", "claude", "anthropic", { conversation: null, sandbox: "claude-haiku-5" }],
        ["a different provider keeps the timeouts and Auto, and drops the model ids", "openai", "openai", { conversation: null }],
    ] as const)("scenario: a sign-in keeps the fields of a cliproxy connection — a sign-in to %s", (_name, kind, slug, agents) => {
        seedConfig({
            telemetry: false,
            models: {
                connection: { mode: "cliproxy", provider: "anthropic", ...CLIPROXY_TUNING },
                agents: { conversation: null, sandbox: "claude-haiku-5" },
            },
        });

        recordCliproxyProvider(kind)._unsafeUnwrap();

        expect(readModels()).toEqual({ connection: { mode: "cliproxy", provider: slug, ...CLIPROXY_TUNING }, agents });
    });

    test("scenario: a sign-in from a direct connection drops the direct model pins — the connection is only the mode and the provider", () => {
        seedConfig({ telemetry: false, models: { connection: SAVED_DIRECT, agents: { sandbox: "claude-opus-5" }, efforts: { sandbox: "high" } } });

        recordCliproxyProvider("claude")._unsafeUnwrap();

        expect(readModels()).toEqual({ connection: { mode: "cliproxy", provider: "anthropic" }, efforts: { sandbox: "high" } });
    });

    const ALL_PINS = { conversation: "claude-sonnet-5", sandbox: "claude-opus-5" } as const;
    const STORED_PIN = { model: "claude-sonnet-5", keepPins: true } as const;

    // The route restarts a `ready` server only when the write changed the `models` block, thus each writer gives that fact.
    test.each([
        ["the same endpoint, the same source, and a pin for each agent", { connection: SAVED_DIRECT, agents: ALL_PINS }, STORED_AUTH, STORED_PIN],
        [
            "a saved block that a person wrote in a different key order",
            {
                agents: ALL_PINS,
                connection: {
                    auth: { scheme: "x-api-key", kind: "stored" },
                    ...DIRECT_TUNING,
                    baseURL: SAME_ENDPOINT.baseURL,
                    provider: "anthropic",
                    mode: "direct",
                },
            },
            STORED_AUTH,
            STORED_PIN,
        ],
        [
            "a write with no source over a saved block with no source: the key `auth` with the value undefined",
            { connection: { mode: "direct", ...SAME_ENDPOINT } },
            undefined,
            undefined,
        ],
    ] as const)("writeDirectConnection gives false when the models block keeps each value — %s", (_name, models, auth, pin) => {
        seedConfig({ telemetry: false, models });

        expect(writeDirectConnection({ ...SAME_ENDPOINT, auth }, pin)._unsafeUnwrap()).toBe(false);

        expect(readModels()).toEqual(models);
    });

    test.each([
        [
            "a new endpoint",
            { connection: SAVED_DIRECT, agents: ALL_PINS },
            { provider: "anthropic", baseURL: "https://gw.corp/v1", auth: STORED_AUTH },
            STORED_PIN,
        ],
        ["a different source on the same endpoint", { connection: SAVED_DIRECT, agents: ALL_PINS }, { ...SAME_ENDPOINT, auth: COMMAND_AUTH }, STORED_PIN],
        [
            "a pin for an agent with no pin",
            { connection: SAVED_DIRECT, agents: { sandbox: "claude-opus-5" } },
            { ...SAME_ENDPOINT, auth: STORED_AUTH },
            STORED_PIN,
        ],
        ["a saved cliproxy connection", { connection: { mode: "cliproxy", provider: "anthropic" } }, { ...SAME_ENDPOINT, auth: STORED_AUTH }, undefined],
    ] as const)("writeDirectConnection gives true when a value of the models block changes — %s", (_name, models, input, pin) => {
        seedConfig({ telemetry: false, models });

        expect(writeDirectConnection(input, pin)._unsafeUnwrap()).toBe(true);

        expect(readModels()).not.toEqual(models);
    });

    test.each([
        ["the same provider", { connection: { mode: "cliproxy", provider: "anthropic", ...CLIPROXY_TUNING }, agents: { sandbox: "claude-haiku-5" } }],
        ["a saved block in a different key order", { connection: { ...CLIPROXY_TUNING, provider: "anthropic", mode: "cliproxy" } }],
    ] as const)("recordCliproxyProvider gives false when the models block keeps each value — %s", (_name, models) => {
        seedConfig({ telemetry: false, models });

        expect(recordCliproxyProvider("claude")._unsafeUnwrap()).toBe(false);

        expect(readModels()).toEqual(models);
    });

    test.each([
        ["a different provider", { connection: { mode: "cliproxy", provider: "openai" } }],
        ["a direct connection", { connection: SAVED_DIRECT, agents: ALL_PINS }],
        ["no models block", undefined],
    ] as const)("recordCliproxyProvider gives true when a value of the models block changes — %s", (_name, models) => {
        seedConfig({ telemetry: false, models });

        expect(recordCliproxyProvider("claude")._unsafeUnwrap()).toBe(true);

        expect(readModels()).toEqual({ connection: { mode: "cliproxy", provider: "anthropic" } });
    });
});

/**
 * A credential store in memory: the accounts that a write leaves, and each account that a remove names. `refuseWrite`
 * rejects each write and changes nothing. `refuseAfterWrite` rejects the first write after it changed the store, as the
 * Keychain write whose cleanup of the file after it fails.
 */
function memoryStore(opts: { refuseWrite?: Error; refuseAfterWrite?: Error; refuseRemove?: Error } = {}): {
    held: Map<string, string>;
    removed: string[];
    store: Pick<SecretStore, "read" | "write" | "remove">;
} {
    const held = new Map<string, string>();
    const removed: string[] = [];
    let writes = 0;
    return {
        held,
        removed,
        store: {
            read: (account) => Promise.resolve(held.get(account)),
            write: (account, value) => {
                if (opts.refuseWrite !== undefined) return Promise.reject(opts.refuseWrite);
                held.set(account, value);
                writes += 1;
                if (opts.refuseAfterWrite !== undefined && writes === 1) return Promise.reject(opts.refuseAfterWrite);
                return Promise.resolve();
            },
            remove: (account) => {
                removed.push(account);
                if (opts.refuseRemove !== undefined) return Promise.reject(opts.refuseRemove);
                held.delete(account);
                return Promise.resolve();
            },
        },
    };
}

// The write of the setup route of the server: the real probe ladder over a fake endpoint, a store in memory, and the
// real config.json of the sandbox (data-loss guard first, as in "connection config writes").
describe("writeProbedDirectConnection", () => {
    const KEY = "sk-ant-secret-0123456789abcdef";
    const SEEDED = { telemetry: false, models: { connection: { mode: "cliproxy", provider: "openai" }, agents: { sandbox: "gpt-5-mini" } } };
    /** The call of a client that stays, in a server state that permits the change. */
    const LIVE: ConnectionChangeCall = { signal: new AbortController().signal, refusal: () => null };
    /** A direct connection whose key is in the store. */
    const STORED = {
        telemetry: false,
        models: {
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1", auth: { kind: "stored", scheme: "x-api-key" } },
        },
    };

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });
    afterEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    /** An anthropic key write of `model`, with the given credential. */
    function keyWrite(over: Partial<DirectConnectionBody> = {}): DirectConnectionBody {
        return {
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            model: "claude-sonnet-5",
            credential: { kind: "key", key: KEY },
            ...over,
        };
    }

    /** An endpoint whose /models lists the model and whose message ping passes. */
    function passingEndpoint(): ReturnType<typeof routeFetch> {
        return routeFetch({
            "/models": () => Response.json({ data: [{ id: "claude-sonnet-5" }] }),
            "/messages": () => Response.json({ type: "message" }),
            "/chat/completions": () => Response.json({ choices: [] }),
        });
    }

    /** Each account of the store, with its value parsed as JSON: the store keeps the endpoint with the key. */
    function heldValues(held: ReadonlyMap<string, string>): [string, unknown][] {
        return [...held].map(([account, value]) => [account, parsedJson(value, z.json())]);
    }

    /** The stored value of {@link KEY} on the Anthropic API, as {@link heldValues} gives it. */
    const STORED_KEY_VALUE = { provider: "anthropic", baseURL: "https://api.anthropic.com/v1", key: KEY } as const;

    test("scenario: a key is stored after the probes pass, and config.json gets the stored source and the pin of each agent, not the key", async () => {
        seedConfig({ telemetry: false, models: { agents: { sandbox: "old-model" } } });
        const endpoint = passingEndpoint();
        const memory = memoryStore();

        expect(await awaitOk(writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: endpoint.doFetch, store: memory.store }))).toBe(true);

        expect(heldValues(memory.held)).toEqual([[MODEL_KEY_ACCOUNT, STORED_KEY_VALUE]]);
        expect(memory.removed).toEqual([]);
        expect(recordOrEmpty(readConfig().models)).toEqual({
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1", auth: { kind: "stored", scheme: "x-api-key" } },
            agents: { conversation: "claude-sonnet-5", sandbox: "claude-sonnet-5" },
        });
        expect(readConfig().telemetry).toBe(false);
        expect(readFileSync(env.configPath, "utf8")).not.toContain(KEY);
        // The probe and the model ping carried the key that was not stored yet, under the scheme of the anthropic wire.
        expect(endpoint.calls.map((call) => call.url)).toEqual(["https://api.anthropic.com/v1/models", "https://api.anthropic.com/v1/messages"]);
        expect(endpoint.calls.map((call) => call.headers.get("x-api-key"))).toEqual([KEY, KEY]);
    });

    test.each([
        ["no protocol", keyWrite(), STORED_KEY_VALUE],
        ["an explicit protocol", keyWrite({ protocol: "openai-compatible" }), { ...STORED_KEY_VALUE, protocol: "openai-compatible" }],
    ] as const)("the store keeps the endpoint of the write with the key — %s", async (_name, input, stored) => {
        const memory = memoryStore();

        await awaitOk(writeProbedDirectConnection(input, LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }));

        expect(heldValues(memory.held)).toEqual([[MODEL_KEY_ACCOUNT, stored]]);
    });

    test("scenario: a runtime on the old endpoint reads no key of a new endpoint — the value that a write stores gives its key to a source on the endpoint of the write only", async () => {
        seedConfig(STORED);
        const memory = memoryStore();
        const read = (): Promise<string | undefined> => memory.store.read(MODEL_KEY_ACCOUNT);

        await awaitOk(
            writeProbedDirectConnection(keyWrite({ baseURL: "https://gw.corp/v1" }), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }),
        );

        const auth = { kind: "stored", scheme: "x-api-key" } as const;
        const onNew = await createCredentialSource(auth, modelKeySourceOpts({ provider: "anthropic", baseURL: "https://gw.corp/v1/" }, read)).get();
        expect(onNew._unsafeUnwrap()).toEqual({ token: KEY, scheme: "x-api-key" });
        const onOld = await createCredentialSource(auth, modelKeySourceOpts({ provider: "anthropic", baseURL: "https://api.anthropic.com/v1" }, read)).get();
        expect(onOld._unsafeUnwrapErr()).toEqual({ type: "stored_key_absent" });
    });

    test.each([
        ["the anthropic protocol defaults to x-api-key", keyWrite(), "x-api-key"],
        ["an openai-compatible endpoint defaults to bearer", keyWrite({ provider: "deepseek", baseURL: "https://api.deepseek.com/v1" }), "bearer"],
        ["the openai protocol defaults to bearer", keyWrite({ provider: "openai", baseURL: "https://api.openai.com/v1" }), "bearer"],
        ["an explicit protocol decides the default", keyWrite({ protocol: "openai-compatible" }), "bearer"],
        ["an explicit scheme wins over the default", keyWrite({ credential: { kind: "key", key: KEY, scheme: "bearer" } }), "bearer"],
    ] as const)("%s", async (_name, input, scheme) => {
        const endpoint = passingEndpoint();
        await awaitOk(writeProbedDirectConnection(input, LIVE, { doFetch: endpoint.doFetch, store: memoryStore().store }));

        expect(recordOrEmpty(recordOrEmpty(readConfig().models).connection).auth).toEqual({ kind: "stored", scheme });
        const sent = present(endpoint.calls[0]).headers;
        if (scheme === "bearer") {
            expect(sent.get("authorization")).toBe(`Bearer ${KEY}`);
            expect(sent.get("x-api-key")).toBeNull();
        } else {
            expect(sent.get("x-api-key")).toBe(KEY);
            expect(sent.get("authorization")).toBeNull();
        }
    });

    test("a model that the credential probe validated is not pinged again", async () => {
        const endpoint = routeFetch({ "/messages": () => Response.json({ type: "message" }) });
        await awaitOk(writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: endpoint.doFetch, store: memoryStore().store }));
        // /models 404, then the ping of the model passes: the probe validated the same model.
        expect(endpoint.calls.map((call) => call.url)).toEqual(["https://api.anthropic.com/v1/models", "https://api.anthropic.com/v1/messages"]);
    });

    test.each([
        ["a 401 on /models", { "/models": () => new Response(null, { status: 401 }) }, "The endpoint rejected the credential (HTTP 401)."],
        [
            "a 403 on the ping after /models is absent",
            { "/models": () => new Response(null, { status: 404 }), "/messages": () => new Response(null, { status: 403 }) },
            "The endpoint rejected the credential (HTTP 403).",
        ],
        [
            "an inconclusive status (500 on /models, then 500 on the ping)",
            { "/models": () => new Response("upstream down", { status: 500 }), "/messages": () => new Response("upstream down", { status: 500 }) },
            "The endpoint answered the credential test with HTTP 500: upstream down",
        ],
        [
            "a model ping that answers model_not_found",
            {
                "/models": () => Response.json({ data: [{ id: "claude-sonnet-5" }] }),
                "/messages": () => Response.json({ error: { code: "model_not_found" } }, { status: 404 }),
            },
            'The endpoint did not validate the model "claude-sonnet-5": the endpoint does not serve it',
        ],
    ] as const)("scenario: a rejected credential writes nothing — %s", async (_name, routes, reason) => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();

        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: routeFetch(routes).doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e.type).toBe("rejected");
        expect(e.message).toContain(reason);
        expect(e.message).not.toContain(KEY);
        expect(memory.held.size).toBe(0);
        expect(memory.removed).toEqual([]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a rejected credential writes nothing — an endpoint that does not answer", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        const refused = (): Promise<Response> => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:9"));

        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: refused, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({
            type: "rejected",
            message: "Could not reach the endpoint https://api.anthropic.com/v1/models: connect ECONNREFUSED 127.0.0.1:9. Check the endpoint URL.",
        });
        expect(memory.held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a write that drops the stored key removes it — a helper command after a stored key", async () => {
        seedConfig(STORED);
        const endpoint = passingEndpoint();
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, KEY);
        // The command prints `tok-cmd`, but its text does not hold that token, thus config.json must not either.
        const command = "printf 'tok-%s' cmd";

        await awaitOk(
            writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command, scheme: "bearer" } }), LIVE, {
                doFetch: endpoint.doFetch,
                store: memory.store,
            }),
        );

        expect(recordOrEmpty(readConfig().models)).toEqual({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                auth: { kind: "command", command, scheme: "bearer" },
            },
            agents: { conversation: "claude-sonnet-5", sandbox: "claude-sonnet-5" },
        });
        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
        expect(memory.held.size).toBe(0);
        expect(present(endpoint.calls[0]).headers.get("authorization")).toBe("Bearer tok-cmd");
        expect(readFileSync(env.configPath, "utf8")).not.toContain("tok-cmd");
    });

    test("a helper command that gives no token is rejected before any request, and nothing changes", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const endpoint = passingEndpoint();
        const memory = memoryStore();

        const e = (
            await writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command: "echo boom >&2; exit 3", scheme: "bearer" } }), LIVE, {
                doFetch: endpoint.doFetch,
                store: memory.store,
            })
        )._unsafeUnwrapErr();

        expect(e.type).toBe("rejected");
        expect(e.message).toStartWith("The credential command did not produce a token: credential command exited 3");
        expect(endpoint.calls).toEqual([]);
        expect(memory.removed).toEqual([]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("a store that refuses the key gives write_failed, and config.json does not change", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore({ refuseWrite: new Error("the Keychain is locked") });

        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "write_failed", message: "The credential store failed: the Keychain is locked." });
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    /** The stored value of a key of a different endpoint, which a write found in the store. */
    const PREVIOUS_VALUE = JSON.stringify({ provider: "anthropic", baseURL: "https://gw.corp/v1", key: "sk-gw-old-key" });

    test.each<[string, string | undefined, [string, string][], string[]]>([
        ["the value of before goes back", PREVIOUS_VALUE, [[MODEL_KEY_ACCOUNT, PREVIOUS_VALUE]], []],
        ["the store held no value, thus the new value goes", undefined, [], [MODEL_KEY_ACCOUNT]],
    ])("a store write that rejects after it changed the store gives write_failed and puts the store back — %s", async (_name, previous, held, removed) => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore({ refuseAfterWrite: new Error("the cleanup of the credentials file failed") });
        if (previous !== undefined) memory.held.set(MODEL_KEY_ACCOUNT, previous);

        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "write_failed", message: "The credential store failed: the cleanup of the credentials file failed." });
        expect([...memory.held]).toEqual(held);
        expect(memory.removed).toEqual(removed);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("a store that refuses each write keeps the value of before, and the write gives the reason of the first refusal", async () => {
        seedConfig(SEEDED);
        const memory = memoryStore({ refuseWrite: new Error("the Keychain is locked") });
        memory.held.set(MODEL_KEY_ACCOUNT, PREVIOUS_VALUE);

        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "write_failed", message: "The credential store failed: the Keychain is locked." });
        expect([...memory.held]).toEqual([[MODEL_KEY_ACCOUNT, PREVIOUS_VALUE]]);
        expect(memory.removed).toEqual([]);
    });

    test("a config write that fails removes the new key when the store held none", async () => {
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, "{not json");
        const memory = memoryStore();

        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "write_failed", message: "The model connection could not be saved: config_write_failed." });
        expect(readFileSync(env.configPath, "utf8")).toBe("{not json");
        expect(memory.held.size).toBe(0);
        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
    });

    test("a config write that fails puts the old key back", async () => {
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, "{not json");
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old-key");

        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e.type).toBe("write_failed");
        expect([...memory.held]).toEqual([[MODEL_KEY_ACCOUNT, "sk-old-key"]]);
        expect(memory.removed).toEqual([]);
    });

    test("a refusal that comes after the store write puts the old key back, and config.json does not change", async () => {
        seedConfig(STORED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old-key");
        const reads = { count: 0 };
        const call: ConnectionChangeCall = {
            signal: new AbortController().signal,
            refusal: () => (++reads.count === 1 ? null : "The model connection cannot change while the server boots. Try again when the boot ends."),
        };

        const e = (await writeProbedDirectConnection(keyWrite(), call, { doFetch: passingEndpoint().doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "refused", message: "The model connection cannot change while the server boots. Try again when the boot ends." });
        expect(reads.count).toBe(2);
        expect([...memory.held]).toEqual([[MODEL_KEY_ACCOUNT, "sk-old-key"]]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test.each([
        [
            "an inconclusive body that echoes the key",
            { "/models": () => new Response(`bad key ${KEY}`, { status: 500 }), "/messages": () => new Response(`bad key ${KEY}`, { status: 500 }) },
        ],
        [
            "a model_not_found body that echoes the key",
            {
                "/models": () => Response.json({ data: [{ id: "claude-sonnet-5" }] }),
                "/messages": () => Response.json({ error: { code: "model_not_found", key: KEY } }, { status: 404 }),
            },
        ],
    ] as const)("a rejected message holds no key: %s", async (_name, routes) => {
        const e = (await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: routeFetch(routes).doFetch, store: memoryStore().store }))._unsafeUnwrapErr();

        expect(e.type).toBe("rejected");
        expect(e.message).toContain("<the credential>");
        expect(e.message).not.toContain(KEY);
    });

    test("a rejected message holds no token that a helper command minted", async () => {
        const echo = routeFetch({
            "/models": () => new Response("token tok-cmd is not valid", { status: 500 }),
            "/messages": () => new Response("token tok-cmd is not valid", { status: 500 }),
        });

        const e = (
            await writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command: "printf 'tok-%s' cmd", scheme: "bearer" } }), LIVE, {
                doFetch: echo.doFetch,
                store: memoryStore().store,
            })
        )._unsafeUnwrapErr();

        expect(e).toEqual({ type: "rejected", message: "The endpoint answered the credential test with HTTP 500: token <the credential> is not valid" });
    });

    const ECHO_PAST_CUT = `${"x".repeat(280)}${KEY}`;

    test.each([
        [
            "the credential probe",
            { "/models": () => new Response(ECHO_PAST_CUT, { status: 500 }), "/messages": () => new Response(ECHO_PAST_CUT, { status: 500 }) },
            `The endpoint answered the credential test with HTTP 500: ${"x".repeat(280)}<the credential>`,
        ],
        [
            "the model ping",
            { "/models": () => Response.json({ data: [{ id: "claude-sonnet-5" }] }), "/messages": () => new Response(ECHO_PAST_CUT, { status: 500 }) },
            `The endpoint did not validate the model "claude-sonnet-5": HTTP 500: ${"x".repeat(280)}<the credential>.`,
        ],
    ] as const)(
        "a rejected message of %s holds no prefix of a key that the error body echoes across the cut of its excerpt",
        async (_name, routes, message) => {
            const e = (
                await writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: routeFetch(routes).doFetch, store: memoryStore().store })
            )._unsafeUnwrapErr();

            expect(e.message).not.toContain(KEY.slice(0, 20));
            expect(e).toEqual({ type: "rejected", message });
        },
    );

    test.each([
        [
            "a read fault inside an echo of the key",
            KEY,
            () => new Response(faultyBody(`invalid x-api-key: ${KEY.slice(0, -1)}`, new Error("connection reset")), { status: 500 }),
            "The endpoint answered the credential test with HTTP 500: invalid x-api-key: ",
        ],
        [
            "the bound of the read inside a key of 8000 characters that the body echoes back to back",
            LONG_KEY,
            () => new Response(LONG_KEY.repeat(9), { status: 500 }),
            "The endpoint answered the credential test with HTTP 500.",
        ],
    ] as const)("a rejected message holds no part of the key of 12 characters when the error body ends at %s", async (_name, key, answer, message) => {
        const endpoint = routeFetch({ "/messages": answer });

        const e = (
            await writeProbedDirectConnection(keyWrite({ credential: { kind: "key", key } }), LIVE, { doFetch: endpoint.doFetch, store: memoryStore().store })
        )._unsafeUnwrapErr();

        expect(keyPartIn(e.message, key, 12)).toBeUndefined();
        expect(e).toEqual({ type: "rejected", message });
        expect(endpoint.calls.map((call) => call.url)).toEqual(["https://api.anthropic.com/v1/models", "https://api.anthropic.com/v1/messages"]);
    });

    test("a refusal after the probes gives refused, with no store write and no config write", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        const endpoint = passingEndpoint();
        const requestsAtRefusal: number[] = [];
        const reason = "The model connection cannot change while the server boots. Try again when the boot ends.";
        const call: ConnectionChangeCall = {
            signal: new AbortController().signal,
            refusal: () => {
                requestsAtRefusal.push(endpoint.calls.length);
                return reason;
            },
        };

        const e = (await writeProbedDirectConnection(keyWrite(), call, { doFetch: endpoint.doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "refused", message: reason });
        // The refusal is read one time, after the credential probe and the model ping.
        expect(requestsAtRefusal).toEqual([2]);
        expect(memory.held.size).toBe(0);
        expect(memory.removed).toEqual([]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("a helper command after a config with no stored key calls no remove", async () => {
        seedConfig(SEEDED);
        const memory = memoryStore();

        await awaitOk(
            writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command: "printf tok", scheme: "bearer" } }), LIVE, {
                doFetch: passingEndpoint().doFetch,
                store: memory.store,
            }),
        );

        expect(memory.removed).toEqual([]);
        expect(recordOrEmpty(recordOrEmpty(readConfig().models).connection).auth).toEqual({ kind: "command", command: "printf tok", scheme: "bearer" });
    });

    test("scenario: a write that drops the stored key removes it — a sibling of the connection that does not parse does not hide the stored key", async () => {
        seedConfig({ telemetry: false, models: { ...STORED.models, efforts: { conversation: "bogus" } } });
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, JSON.stringify(STORED_KEY_VALUE));

        await awaitOk(
            writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command: "printf tok", scheme: "bearer" } }), LIVE, {
                doFetch: passingEndpoint().doFetch,
                store: memory.store,
            }),
        );

        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
        expect(memory.held.size).toBe(0);
        expect(recordOrEmpty(readConfig().models).efforts).toEqual({ conversation: "bogus" });
    });

    test.each([
        ["a stored key is removed", { kind: "stored", scheme: "x-api-key" }, [MODEL_KEY_ACCOUNT], []],
        [
            "a command source names no stored key, thus nothing is removed",
            { kind: "command", command: "old-helper", scheme: "bearer" },
            [],
            [MODEL_KEY_ACCOUNT],
        ],
    ] as const)(
        "scenario: a write that drops the stored key removes it — a saved connection that does not parse (no baseURL) is repaired by a helper command write: %s",
        async (_name, auth, removed, held) => {
            seedConfig({ telemetry: false, models: { connection: { mode: "direct", auth } } });
            const memory = memoryStore();
            memory.held.set(MODEL_KEY_ACCOUNT, JSON.stringify(STORED_KEY_VALUE));

            await awaitOk(
                writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command: "printf tok", scheme: "bearer" } }), LIVE, {
                    doFetch: passingEndpoint().doFetch,
                    store: memory.store,
                }),
            );

            expect(memory.removed).toEqual([...removed]);
            expect([...memory.held.keys()]).toEqual([...held]);
            expect(recordOrEmpty(readConfig().models).connection).toEqual({
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                auth: { kind: "command", command: "printf tok", scheme: "bearer" },
            });
        },
    );

    /** A fetch that obeys the signal of its request as `fetch` does, over an endpoint that never answers. */
    function silentEndpoint(): { doFetch: (url: string, init: RequestInit) => Promise<Response>; signals: AbortSignal[] } {
        const signals: AbortSignal[] = [];
        return {
            signals,
            doFetch: (_url, init) => {
                const signal = present(init.signal ?? undefined);
                signals.push(signal);
                const aborted = (): Error => new Error("The operation was aborted.", { cause: signal.reason });
                if (signal.aborted) return Promise.reject(aborted());
                const { promise, reject } = Promise.withResolvers<Response>();
                signal.addEventListener("abort", () => reject(aborted()), { once: true });
                return promise;
            },
        };
    }

    test("a signal that aborted before the write rejects it, with no store write and no config write", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        const controller = new AbortController();
        controller.abort();

        const e = (
            await writeProbedDirectConnection(
                keyWrite(),
                { signal: controller.signal, refusal: () => null },
                { doFetch: silentEndpoint().doFetch, store: memory.store },
            )
        )._unsafeUnwrapErr();

        expect(e.type).toBe("rejected");
        expect(e.message).toStartWith("Could not reach the endpoint https://api.anthropic.com/v1/models: ");
        expect(e.message).not.toContain(KEY);
        expect(memory.held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("an abort during a probe that does not answer ends the write as rejected, and writes nothing", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        const endpoint = silentEndpoint();
        const controller = new AbortController();

        const write = writeProbedDirectConnection(
            keyWrite(),
            { signal: controller.signal, refusal: () => null },
            { doFetch: endpoint.doFetch, store: memory.store },
        );
        await until(() => endpoint.signals.length === 1);
        expect(present(endpoint.signals[0]).aborted).toBe(false);
        controller.abort();
        const e = (await write)._unsafeUnwrapErr();

        expect(e.type).toBe("rejected");
        expect(e.message).toStartWith("Could not reach the endpoint https://api.anthropic.com/v1/models: ");
        expect(memory.held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("the limit of the probes starts after the helper command: a mint of 59 s leaves the probes their whole limit of 90 s", async () => {
        jest.useFakeTimers();
        onTestFinished(() => jest.useRealTimers());
        const folder = mkdtempSync(join(tmpdir(), "inflexa-slow-helper-"));
        onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
        // The command writes `started`, then waits for `go`, which the test writes after it moves the clock.
        const command = `: > '${folder}/started'; while [ ! -e '${folder}/go' ]; do sleep 0.02; done; printf tok-slow`;
        const endpoint = passingEndpoint();
        const aborted: boolean[] = [];
        const doFetch = (url: string, init: RequestInit): Promise<Response> => {
            // The first probe takes 31.5 s of the clock. With the mint, that is past the 90 s of the probes.
            if (aborted.length === 0) jest.advanceTimersByTime(31_500);
            aborted.push(init.signal?.aborted === true);
            return endpoint.doFetch(url, init);
        };

        const write = writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command, scheme: "bearer" } }), LIVE, {
            doFetch,
            store: memoryStore().store,
        });
        await untilUnderFakeClock(() => existsSync(join(folder, "started")));
        // Below the limit of 60 s of the command.
        jest.advanceTimersByTime(59_000);
        writeFileSync(join(folder, "go"), "");
        await awaitOk(write);

        expect(aborted).toEqual([false, false]);
        expect(present(endpoint.calls[0]).headers.get("authorization")).toBe("Bearer tok-slow");
    });

    test("a remove of the stored key that fails does not fail the command write", async () => {
        seedConfig(STORED);
        const memory = memoryStore({ refuseRemove: new Error("the Keychain is locked") });

        await awaitOk(
            writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command: "printf tok", scheme: "bearer" } }), LIVE, {
                doFetch: passingEndpoint().doFetch,
                store: memory.store,
            }),
        );

        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
        expect(recordOrEmpty(recordOrEmpty(readConfig().models).connection).auth).toEqual({ kind: "command", command: "printf tok", scheme: "bearer" });
    });

    /** A direct connection with a stored key and the tuning fields of its endpoint. */
    const TUNED_CONNECTION = {
        mode: "direct",
        provider: "anthropic",
        baseURL: "https://api.anthropic.com/v1",
        auth: { kind: "stored", scheme: "x-api-key" },
        contextWindow: 200_000,
        requestTimeoutMs: 120_000,
        maxRetries: 3,
        fallbacks: "off",
        supportsMultiPartToolContent: true,
    } as const;

    test("scenario: a new key for the same connection needs no restart — each value of the models block of config.json stays", async () => {
        const models = { connection: TUNED_CONNECTION, agents: { conversation: "claude-sonnet-5", sandbox: "claude-opus-5" } };
        seedConfig({ telemetry: false, models });
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, JSON.stringify({ ...STORED_KEY_VALUE, key: "sk-ant-old-key-0123456789" }));

        expect(await awaitOk(writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }))).toBe(false);

        expect(recordOrEmpty(readConfig().models)).toEqual(models);
        expect(heldValues(memory.held)).toEqual([[MODEL_KEY_ACCOUNT, STORED_KEY_VALUE]]);
    });

    test("a write on the same endpoint keeps its fields and its pins and gives true for its new pins, and a second write of a new key gives false", async () => {
        seedConfig({ telemetry: false, models: { connection: TUNED_CONNECTION, agents: { sandbox: "claude-opus-5" } } });
        const memory = memoryStore();
        const secondKey = "sk-ant-second-key-0123456789";

        expect(await awaitOk(writeProbedDirectConnection(keyWrite(), LIVE, { doFetch: passingEndpoint().doFetch, store: memory.store }))).toBe(true);
        expect(recordOrEmpty(readConfig().models)).toEqual({
            connection: TUNED_CONNECTION,
            agents: { sandbox: "claude-opus-5", conversation: "claude-sonnet-5" },
        });
        const first = recordOrEmpty(readConfig().models);

        const second = await awaitOk(
            writeProbedDirectConnection(keyWrite({ credential: { kind: "key", key: secondKey } }), LIVE, {
                doFetch: passingEndpoint().doFetch,
                store: memory.store,
            }),
        );

        expect(second).toBe(false);
        expect(recordOrEmpty(readConfig().models)).toEqual(first);
        expect(heldValues(memory.held)).toEqual([[MODEL_KEY_ACCOUNT, { ...STORED_KEY_VALUE, key: secondKey }]]);
    });

    test("scenario: a key is stored after the probes pass — a new endpoint drops the fields of the old endpoint, pins each agent to the model, and gives true", async () => {
        seedConfig({ telemetry: false, models: { connection: TUNED_CONNECTION, agents: { sandbox: "claude-opus-5" } } });

        const changed = await awaitOk(
            writeProbedDirectConnection(keyWrite({ baseURL: "https://gw.corp/v1" }), LIVE, { doFetch: passingEndpoint().doFetch, store: memoryStore().store }),
        );

        expect(changed).toBe(true);
        expect(recordOrEmpty(readConfig().models)).toEqual({
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://gw.corp/v1", auth: { kind: "stored", scheme: "x-api-key" } },
            agents: { sandbox: "claude-sonnet-5", conversation: "claude-sonnet-5" },
        });
    });

    /** The body of a key write with no model. */
    function noModelWrite(over: Partial<DirectConnectionBody> = {}): DirectConnectionBody {
        return keyWrite({ model: undefined, ...over });
    }

    /** An endpoint that lists `claude-opus-5-5` first and answers its message with `ping`. */
    function listingEndpoint(ping: () => Response): ReturnType<typeof routeFetch> {
        return routeFetch({ "/models": () => Response.json({ data: [{ id: "claude-opus-5-5" }, { id: "claude-haiku-5-5" }] }), "/messages": ping });
    }

    test("scenario: a write with no model waits for the choice of the models — a new endpoint leaves no choice when the message passes", async () => {
        seedConfig({ telemetry: false, models: { connection: TUNED_CONNECTION, agents: { conversation: "claude-old", sandbox: "claude-old" } } });
        const memory = memoryStore();

        const changed = await awaitOk(
            writeProbedDirectConnection(noModelWrite({ baseURL: "https://gw.corp/v1" }), LIVE, {
                doFetch: listingEndpoint(() => Response.json({ type: "message" })).doFetch,
                store: memory.store,
            }),
        );

        expect(changed).toBe(true);
        expect(recordOrEmpty(readConfig().models)).toEqual({
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://gw.corp/v1", auth: { kind: "stored", scheme: "x-api-key" } },
            agents: {},
        });
        expect(heldValues(memory.held)).toEqual([[MODEL_KEY_ACCOUNT, { provider: "anthropic", baseURL: "https://gw.corp/v1", key: KEY }]]);
    });

    test("scenario: a write with no model on the same endpoint keeps the choices", async () => {
        const models = { connection: TUNED_CONNECTION, agents: { conversation: "claude-sonnet-5", sandbox: "claude-opus-5" } };
        seedConfig({ telemetry: false, models });

        const changed = await awaitOk(
            writeProbedDirectConnection(noModelWrite(), LIVE, {
                doFetch: listingEndpoint(() => Response.json({ type: "message" })).doFetch,
                store: memoryStore().store,
            }),
        );

        expect(changed).toBe(false);
        expect(recordOrEmpty(readConfig().models)).toEqual(models);
    });

    test.each([
        ["404", () => new Response(null, { status: 404 })],
        ["no models", () => Response.json({ data: [] })],
        ["a body that is no listing", () => new Response("<html></html>")],
    ] as const)("scenario: an endpoint with no listing asks for a model — a listing that gives %s writes nothing", async (_name, listing) => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        const endpoint = routeFetch({ "/models": listing });

        const e = (await writeProbedDirectConnection(noModelWrite(), LIVE, { doFetch: endpoint.doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "model_required", message: "The endpoint lists no models. Send a model, which proves the credential." });
        expect(endpoint.calls.map((call) => call.url)).toEqual(["https://api.anthropic.com/v1/models"]);
        expect(memory.held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a public listing does not prove a key — the refused message rejects the write, with no key in the reason, and nothing changes", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        const endpoint = listingEndpoint(() => new Response(`bad key ${KEY}`, { status: 401 }));

        const e = (await writeProbedDirectConnection(noModelWrite(), LIVE, { doFetch: endpoint.doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e).toEqual({
            type: "rejected",
            message:
                "The endpoint rejected the credential (HTTP 401). Check the x-api-key scheme and that the source mints a valid token for https://api.anthropic.com/v1.",
        });
        expect(memory.held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test.each([
        [
            "403, which can refuse only this model",
            () => new Response("no access to this model", { status: 403 }),
            "the endpoint rejected the credential (HTTP 403)",
        ],
        ["500", () => new Response("upstream fault", { status: 500 }), "HTTP 500: upstream fault"],
        ["529", () => new Response("overloaded", { status: 529 }), "HTTP 529: overloaded"],
        [
            "404 for a model that the endpoint does not serve, which it can answer before it reads the key",
            () => Response.json({ error: { code: "model_not_found" } }, { status: 404 }),
            'the endpoint does not serve it — {"error":{"code":"model_not_found"}}',
        ],
    ] as const)("scenario: a message that proves nothing asks for a model — HTTP %s writes nothing", async (_name, ping, detail) => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();

        const e = (await writeProbedDirectConnection(noModelWrite(), LIVE, { doFetch: listingEndpoint(ping).doFetch, store: memory.store }))._unsafeUnwrapErr();

        expect(e.type).toBe("model_required");
        expect(e.message).toStartWith(`The endpoint did not validate the model "claude-opus-5-5": ${detail}. Send a model`);
        expect(memory.held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a rejected credential writes nothing — a client that goes away during the message of a write with no model", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        const client = new AbortController();
        const endpoint = listingEndpoint(() => {
            client.abort();
            client.signal.throwIfAborted();
            return Response.json({});
        });

        const e = (
            await writeProbedDirectConnection(noModelWrite(), { ...LIVE, signal: client.signal }, { doFetch: endpoint.doFetch, store: memory.store })
        )._unsafeUnwrapErr();

        expect(e.type).toBe("rejected");
        expect(e.message).toContain("could not reach https://api.anthropic.com/v1/messages");
        expect(memory.held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a failed helper command gives no output in the answer — a command that prints its token to stderr, then exits 3", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const endpoint = passingEndpoint();
        const command = `cat '${helperSecretFile()}' >&2; exit 3`;

        const e = (
            await writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command, scheme: "bearer" } }), LIVE, {
                doFetch: endpoint.doFetch,
                store: memoryStore().store,
            })
        )._unsafeUnwrapErr();

        expect(e).toEqual({ type: "rejected", message: `The credential command did not produce a token: credential command exited 3 (${command}).` });
        expect(e.message).not.toContain("ghs_");
        expect(endpoint.calls).toEqual([]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a failed helper command gives no output in the answer — an ExecCredential command that prints a raw token", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const endpoint = passingEndpoint();
        const command = `cat '${helperSecretFile()}'`;

        const e = (
            await writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command, scheme: "bearer", format: "exec-credential" } }), LIVE, {
                doFetch: endpoint.doFetch,
                store: memoryStore().store,
            })
        )._unsafeUnwrapErr();

        expect(e).toEqual({
            type: "rejected",
            message: `The credential command did not produce a token: credential command output is not valid ExecCredential JSON (${command}).`,
        });
        for (const part of HELPER_SECRET_PARTS) expect(e.message).not.toContain(part);
        expect(endpoint.calls).toEqual([]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("a helper command that prints nothing gives the reason of the credential source, and nothing changes", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const endpoint = passingEndpoint();

        const e = (
            await writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command: "true", scheme: "bearer" } }), LIVE, {
                doFetch: endpoint.doFetch,
                store: memoryStore().store,
            })
        )._unsafeUnwrapErr();

        expect(e).toEqual({ type: "rejected", message: "The credential command did not produce a token: credential command produced no token (true)." });
        expect(endpoint.calls).toEqual([]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a helper command that prints past the bound is refused — a helper command that prints on the stdout without end is rejected at the bound of its stdout, before the limit of the write and before any request, and nothing changes", async () => {
        seedConfig(SEEDED);
        const before = readFileSync(env.configPath, "utf8");
        const endpoint = passingEndpoint();
        const memory = memoryStore();
        const { loop: command } = endlessLoop();

        const e = (
            await writeProbedDirectConnection(keyWrite({ credential: { kind: "command", command, scheme: "bearer" } }), LIVE, {
                doFetch: endpoint.doFetch,
                store: memory.store,
            })
        )._unsafeUnwrapErr();

        expect(e).toEqual({
            type: "rejected",
            message: `The credential command did not produce a token: credential command printed more than 64 KiB to stdout (${command}).`,
        });
        expect(endpoint.calls).toEqual([]);
        expect(memory.held.size).toBe(0);
        expect(memory.removed).toEqual([]);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });
});

// The login core and the sign-in of the server, over a fake engine binary: a shell script that records each call,
// answers `run` as the login container, `ps` as the engine, and `compose restart` as compose. The proxy config and the
// auth dir are the real files of the sandbox.
describe("loginProvider and signInProvider", () => {
    // The authorization URL of each login as the proxy prints it: its endpoint, client id, and redirect (v8.1.18).
    const AUTH_URL =
        "https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=s1";
    const OPENAI_AUTH_URL =
        "https://auth.openai.com/oauth/authorize?client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=s2";
    let dir = "";

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        assertTestSandbox(env.cliproxyConfigPath);
        rmSync(env.configPath, { force: true });
        dir = mkdtempSync(join(tmpdir(), "inflexa-login-engine-"));
    });
    afterEach(() => {
        jest.useRealTimers();
        // A call that hangs keeps its process past the end of the test, thus the test ends it.
        const hung = join(dir, "hang.pid");
        if (existsSync(hung)) Bun.spawnSync(["kill", "-KILL", readFileSync(hung, "utf8").trim()]);
        assertTestSandbox(env.configPath);
        assertTestSandbox(env.cliproxyConfigPath);
        rmSync(env.configPath, { force: true });
        rmSync(dirname(env.cliproxyConfigPath), { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
    });

    type EngineScript = {
        /** The shell of the `run` call after the URL lines. */
        readonly login: string;
        /** True when `ps` names a running proxy. */
        readonly proxyRunning?: boolean;
        /** The exit code of `compose ... restart`. */
        readonly restartCode?: number;
        /** True when `ps` fails, as an engine that does not answer. */
        readonly psFails?: boolean;
        /** The call that never ends, as an engine that hangs: `ps`, or `compose ... restart`. */
        readonly hangs?: "ps" | "compose";
        /** True when the script ignores SIGTERM, thus the kill of an abort cannot end it before its own exit. */
        readonly ignoreTerm?: boolean;
        /** True when `rm` fails and removes nothing, as an engine that does not answer. */
        readonly removeFails?: boolean;
        /** The shell of the `run` call before the URL lines. */
        readonly before?: string;
    };

    /**
     * A fake engine whose `run` prints the authorization URL two times, then runs `login`. The `run` keeps its pid under
     * the `--name` of the container, and `rm -f <name>` ends that process with SIGKILL, as the engine removes a running
     * container. An `rm` with no `-f` refuses, as the engine refuses to remove a running container. Each `rm` first
     * writes to `removals.txt` whether the process of the container still runs.
     */
    function engine(script: EngineScript): ContainerRuntime {
        const bin = join(dir, "docker");
        // The call that hangs writes its pid, then the file that the test waits for.
        const hang = `echo $$ > '${dir}/hang.pid'; : > '${dir}/hang.started'; exec sleep 60`;
        writeFileSync(
            bin,
            `#!/bin/sh
${script.ignoreTerm === true ? "trap '' TERM" : ""}
printf '%s\\n' "$*" >> '${join(dir, "calls.txt")}'
case "$1" in
  run)
    echo $$ > '${dir}/'"$4"'.pid'
    ${script.before ?? ""}
    echo 'CLIProxyAPI Version: 6.1.0, Commit: abc, BuiltAt: 2026-01-01T00:00:00Z'
    case "$*" in *--codex-login*) url='${OPENAI_AUTH_URL}' ;; *) url='${AUTH_URL}' ;; esac
    echo 'Visit the following URL to continue authentication:'
    echo "$url"
    echo 'Waiting for the callback at http://localhost:54545/'
    echo "$url" >&2
    ${script.login}
    ;;
  rm)
    if kill -0 "$(cat '${dir}/'"$3"'.pid')" 2>/dev/null; then echo running; else echo exited; fi >> '${join(dir, "removals.txt")}'
    ${script.removeFails === true ? "echo 'Cannot connect to the Docker daemon' >&2; exit 1" : `[ "$2" = -f ] || { echo 'Error: the container is running' >&2; exit 1; }; kill -KILL "$(cat '${dir}/'"$3"'.pid')"`} ;;
  ps) ${script.hangs === "ps" ? hang : script.psFails === true ? "echo 'Cannot connect to the Docker daemon' >&2; exit 1" : script.proxyRunning === true ? `echo '${compose.PROXY_CONTAINER_NAME}'` : ":"} ;;
  compose) ${script.hangs === "compose" ? hang : `[ ${script.restartCode ?? 0} -eq 0 ] || echo 'Error: the restart of the proxy failed' >&2; exit ${script.restartCode ?? 0}`} ;;
esac
`,
        );
        chmodSync(bin, 0o755);
        return { ...container.runtimes.docker, bin };
    }

    /** The state of the process of the container at each `rm`: `running` or `exited`. */
    function removals(): string[] {
        const path = join(dir, "removals.txt");
        return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : [];
    }

    /** The `--name` of the container in one recorded `run` call. */
    function containerName(call: string): string {
        const args = call.split(" ");
        return present(args[args.indexOf("--name") + 1]);
    }

    /** Each call of the fake engine, as its argument text. */
    function engineCalls(): string[] {
        const path = join(dir, "calls.txt");
        return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : [];
    }

    const CLAUDE_CREDENTIAL = join(env.cliproxyAuthDir, "claude-user@example.com.json");
    /** A direct connection whose key is in the store, with the pins of a direct endpoint. */
    const STORED_KEY_CONFIG = {
        telemetry: false,
        models: {
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1", auth: { kind: "stored", scheme: "x-api-key" } },
            agents: { conversation: "claude-direct-1", sandbox: "claude-direct-1" },
        },
    };
    /** The proxy saves the file through the mount of the credential folder (a temp file and a rename), then prints the path in the container. */
    const WRITE_CREDENTIAL = `printf '{"type":"claude","email":"user@example.com"}' > '${env.cliproxyAuthDir}/.save.tmp'; mv '${env.cliproxyAuthDir}/.save.tmp' '${CLAUDE_CREDENTIAL}'; echo 'Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json'; exit 0`;

    test("loginProvider calls onAuthorize one time with the URL and the loopback callback, and publishes the port on 127.0.0.1 only", async () => {
        const authorized: [string, string][] = [];

        await awaitOk(
            loginProvider(engine({ login: WRITE_CREDENTIAL }), "claude", { onAuthorize: (url, callback) => void authorized.push([url, callback.href]) }),
        );

        expect(authorized).toEqual([[AUTH_URL, "http://localhost:54545/"]]);
        const run = present(engineCalls()[0]);
        expect(run).toStartWith("run --rm ");
        expect(run).toContain(" -p 127.0.0.1:54545:54545 ");
        expect(run).toEndWith(" --claude-login --no-browser");
    });

    test.each([
        ["claude", "http://localhost:54545/"],
        ["openai", "http://localhost:1455/"],
    ] as const)("the callback of %s is %s", (provider, href) => {
        expect(providerCallbackUrl(provider).href).toBe(href);
    });

    test("scenario: a failed login reports its reason — exit code 1 gives an err with the tail of the output", async () => {
        const e = (
            await loginProvider(engine({ login: "echo 'error: token exchange failed: invalid_grant' >&2; exit 1" }), "claude", { onAuthorize: () => undefined })
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login failed (exit code 1).");
        expect(e.message).toContain("error: token exchange failed: invalid_grant");
    });

    test("scenario: a client that goes away stops the login — an abort kills the login process and gives an err", async () => {
        const controller = new AbortController();
        const started = Date.now();

        const e = (
            await loginProvider(engine({ login: "exec sleep 30" }), "claude", { onAuthorize: () => controller.abort(), signal: controller.signal })
        )._unsafeUnwrapErr();

        expect(e).toEqual({ message: "The Claude login stopped." });
        // The sleep of 30 s ran in the process that the abort killed.
        expect(Date.now() - started).toBeLessThan(10_000);
    });

    test("an abort removes the container by the name of its run, thus a login that ignores SIGTERM still ends", async () => {
        const controller = new AbortController();
        const started = Date.now();

        const e = (
            await loginProvider(engine({ login: "exec sleep 30", ignoreTerm: true }), "claude", {
                onAuthorize: () => controller.abort(),
                signal: controller.signal,
            })
        )._unsafeUnwrapErr();

        expect(e).toEqual({ message: "The Claude login stopped." });
        expect(Date.now() - started).toBeLessThan(10_000);
        const run = present(engineCalls().find((call) => call.startsWith("run ")));
        const name = containerName(run);
        expect(name).toStartWith("inflexa-login-claude-");
        expect(name.slice("inflexa-login-claude-".length)).toHaveLength(36);
        // The removal of the abort ends the container, and a second removal follows the exit of the client.
        expect(engineCalls().filter((call) => call.startsWith("rm "))).toEqual([`rm -f ${name}`, `rm -f ${name}`]);
        expect(removals()).toEqual(["running", "exited"]);
    });

    test("an aborted login whose client exited gets `rm -f <name>` again: a removal that failed while the client ran leaves no container", async () => {
        const controller = new AbortController();
        const started = Date.now();

        const e = (
            await loginProvider(engine({ login: "exec sleep 30", ignoreTerm: true, removeFails: true }), "claude", {
                onAuthorize: () => controller.abort(),
                signal: controller.signal,
            })
        )._unsafeUnwrapErr();

        expect(e).toEqual({ message: "The Claude login stopped." });
        // The sleep of 30 s ignores SIGTERM, and the engine removed nothing: only the SIGKILL of the client ends it.
        expect(Date.now() - started).toBeLessThan(10_000);
        const name = containerName(present(engineCalls().find((call) => call.startsWith("run "))));
        expect(engineCalls().filter((call) => call.startsWith("rm "))).toEqual([`rm -f ${name}`, `rm -f ${name}`]);
        expect(removals()).toEqual(["running", "exited"]);
    });

    // CLIProxyAPI exits 0 also when its login fails: each `Do*Login` logs the error and returns, and `main` returns 0.
    test("scenario: A login that writes no credential fails — an exit code 0 with no credential file gives an err with the tail of the output", async () => {
        const e = (
            await loginProvider(engine({ login: "echo 'Claude authentication failed: callback timeout'; exit 0" }), "claude", { onAuthorize: () => undefined })
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login wrote no credential.");
        expect(e.message).toContain("Claude authentication failed: callback timeout");
    });

    test("a login whose saved file is not in the credential folder fails", async () => {
        const e = (
            await loginProvider(engine({ login: "echo 'Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json'; exit 0" }), "claude", {
                onAuthorize: () => undefined,
            })
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login wrote no credential.");
        expect(e.message).toContain("Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json");
    });

    // A local process can put the line into the output: the proxy prints the `error` parameter of a callback request raw.
    test("scenario: A printed saved line does not make a success — a saved line that names a credential of an earlier login, which this login did not write, fails", async () => {
        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        writeFileSync(CLAUDE_CREDENTIAL, '{"type":"claude","email":"user@example.com"}');

        const e = (
            await loginProvider(
                engine({ login: "echo 'OAuth error received: x'; echo 'Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json'; exit 0" }),
                "claude",
                { onAuthorize: () => undefined },
            )
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login wrote no credential.");
    });

    test.each(["", ".", "..", "/root/.cli-proxy-api/", "/root/.cli-proxy-api/logs", "/root/.cli-proxy-api/.claude-user@example.com.json.tmp"])(
        "a saved line that names `%s`, which is not a credential file, fails",
        async (path) => {
            mkdirSync(join(env.cliproxyAuthDir, "logs"), { recursive: true });
            writeFileSync(join(env.cliproxyAuthDir, ".claude-user@example.com.json.tmp"), "{}");

            const e = (
                await loginProvider(engine({ login: `echo 'Authentication saved to ${path}'; exit 0` }), "claude", { onAuthorize: () => undefined })
            )._unsafeUnwrapErr();

            expect(e.message).toStartWith("Claude login wrote no credential.");
        },
    );

    test("a saved line that names a credential path that is not a regular file fails", async () => {
        const e = (
            await loginProvider(
                engine({ login: `mkdir -p '${CLAUDE_CREDENTIAL}'; echo 'Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json'; exit 0` }),
                "claude",
                { onAuthorize: () => undefined },
            )
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login wrote no credential.");
    });

    test("the tail of a failed login holds no control character, thus a caller of the callback port cannot drive the terminal", async () => {
        // The shell writes ESC (\033), BEL (\007), DEL (\177), the C1 control CSI (U+009B), the bidi override RLO (U+202E),
        // the bidi isolate LRI (U+2066), the line separator (U+2028), and a tab. Each non-ASCII one is written in UTF-8.
        const login =
            "printf 'Claude authentication failed: \\033]52;c;ZXZpbA==\\007end\\033[2J\\177del\\302\\233csi" +
            "\\342\\200\\256rlo\\342\\201\\246lri\\342\\200\\250ls\\ttab\\n'; exit 0";

        const e = (await loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }))._unsafeUnwrapErr();

        expect(e.message).toContain("Claude authentication failed: ]52;c;ZXZpbA==end[2Jdelcsirlolrils\ttab");
        for (const control of ["\u001b", "\u0007", "\u007f", "\u009b", "\u202e", "\u2066", "\u2028"]) expect(e.message).not.toContain(control);
    });

    test("the transcript of a v8.1.18 login that waited past its paste prompt counts", async () => {
        // The prompt has no line end, and the proxy closes it with its success line before the saved line.
        const login =
            `printf '{"type":"claude"}' > '${CLAUDE_CREDENTIAL}'; ` +
            "printf 'Paste the Claude callback URL (or press Enter to keep waiting): Claude authentication successful\\n'; " +
            "printf 'Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json\\nClaude authentication successful!\\n'; exit 0";

        await awaitOk(loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }));
    });

    test("a saved line in the middle of a line does not count", async () => {
        const login = `printf '{"type":"claude"}' > '${CLAUDE_CREDENTIAL}'; echo 'error: x Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json'; exit 0`;

        const e = (await loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }))._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login wrote no credential.");
    });

    test("a saved line with a code that is not 0 fails", async () => {
        const e = (
            await loginProvider(engine({ login: WRITE_CREDENTIAL.replace("exit 0", "exit 1") }), "claude", { onAuthorize: () => undefined })
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login failed (exit code 1).");
    });

    test("a sign-in that saves a disabled credential is not an authentication", async () => {
        // A v8 login keeps `disabled: true` of the file of an earlier login, which the proxy sets for an account on hold.
        const login = WRITE_CREDENTIAL.replace('{"type":"claude","email":"user@example.com"}', '{"type":"claude","email":"user@example.com","disabled":true}');

        expect(await authenticate(engine({ login }), "claude")).toBe(false);
    });

    test("a forced sign-in that fails is not an authentication, also with the credential of an earlier login in the folder", async () => {
        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        writeFileSync(CLAUDE_CREDENTIAL, '{"type":"claude","email":"user@example.com"}');

        expect(await authenticate(engine({ login: "echo 'Claude authentication failed: callback timeout'; exit 0" }), "claude")).toBe(false);
    });

    test("a credential folder that cannot be listed stops the login before the container runs", async () => {
        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        writeFileSync(CLAUDE_CREDENTIAL, '{"type":"claude","email":"user@example.com"}');
        // Write and search, no read: `readdir` fails, while `lstat` of a known name still works.
        chmodSync(env.cliproxyAuthDir, 0o300);
        // The `afterEach` removal must list the folder, also after a throw.
        const login = await loginProvider(engine({ login: WRITE_CREDENTIAL }), "claude", { onAuthorize: () => undefined }).finally(() =>
            chmodSync(env.cliproxyAuthDir, 0o700),
        );

        const e = login._unsafeUnwrapErr();

        expect(e.message).toStartWith("The Claude login could not list the credential folder: ");
        expect(engineCalls().filter((call) => call.startsWith("run "))).toEqual([]);
    });

    test("scenario: A printed URL of a different host is not shown — a URL that a caller of the callback port prints before the authorization URL", async () => {
        const before = "echo 'OAuth error received: https://login.example.com/oauth/authorize?client_id=x&redirect_uri=y&state=z'";
        const authorized: string[] = [];

        await awaitOk(loginProvider(engine({ before, login: WRITE_CREDENTIAL }), "claude", { onAuthorize: (url) => void authorized.push(url) }));

        expect(authorized).toEqual([AUTH_URL]);
    });

    test("an OpenAI login gives its authorization URL and the loopback callback", async () => {
        const authorized: [string, string][] = [];

        await awaitOk(
            loginProvider(engine({ login: WRITE_CREDENTIAL }), "openai", { onAuthorize: (url, callback) => void authorized.push([url, callback.href]) }),
        );

        expect(authorized).toEqual([[OPENAI_AUTH_URL, "http://localhost:1455/"]]);
    });

    // The caller of the callback port prints a URL of the provider host before the proxy prints its own.
    test.each([
        ["http", "http://claude.ai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback"],
        ["a different client", "https://claude.ai/oauth/authorize?client_id=another-app&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback"],
        [
            "a different redirect",
            "https://claude.ai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&redirect_uri=https%3A%2F%2Flogin.example.com%2Fcb",
        ],
        ["a different path", "https://claude.ai/other?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback"],
        [
            "a second client",
            "https://claude.ai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&client_id=another-app&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback",
        ],
        [
            "a second redirect",
            "https://claude.ai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&redirect_uri=https%3A%2F%2Flogin.example.com%2Fcb",
        ],
    ])("a printed URL of the provider host with %s is not shown", async (_label, url) => {
        const authorized: string[] = [];

        await awaitOk(
            loginProvider(engine({ before: `echo 'OAuth error received: ${url}'`, login: WRITE_CREDENTIAL }), "claude", {
                onAuthorize: (shown) => void authorized.push(shown),
            }),
        );

        expect(authorized).toEqual([AUTH_URL]);
    });

    test("an authorization URL with control bytes in its query is shown with the bytes percent-encoded", async () => {
        // The caller of the callback port prints the request of the provider with ESC and BEL in its `state`. It passes the
        // check of the request, thus the CLI shows it, but never as raw bytes that a terminal acts on.
        const before =
            "printf 'OAuth error received: https://claude.ai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e" +
            "&redirect_uri=http%%3A%%2F%%2Flocalhost%%3A54545%%2Fcallback&state=x\\033]52;c;eA==\\007y\\n'";
        const authorized: string[] = [];

        await awaitOk(loginProvider(engine({ before, login: WRITE_CREDENTIAL }), "claude", { onAuthorize: (shown) => void authorized.push(shown) }));

        expect(authorized).toHaveLength(1);
        expect(authorized[0]).toEndWith("&state=x%1B]52;c;eA==%07y");
        expect(authorized[0]).not.toContain("\u001b");
        expect(authorized[0]).not.toContain("\u0007");
    });

    test("a saved line that names another name of an earlier credential fails", async () => {
        // Another name of an earlier file has its inode, thus its stamp: a hard link on each file system, and a case variant
        // on APFS or NTFS, or a Windows short name. The login did not write the file.
        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        writeFileSync(CLAUDE_CREDENTIAL, '{"type":"claude","email":"user@example.com"}');
        const link = join(env.cliproxyAuthDir, "claude-other@example.com.json");
        const login = `ln '${CLAUDE_CREDENTIAL}' '${link}'; echo 'Authentication saved to /root/.cli-proxy-api/claude-other@example.com.json'; exit 0`;

        const e = (await loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }))._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login wrote no credential.");
    });

    test("a printed saved line after the saved line of the login does not hide the save", async () => {
        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        const earlier = join(env.cliproxyAuthDir, "claude-earlier@example.com.json");
        writeFileSync(earlier, '{"type":"claude","email":"earlier@example.com"}');
        const login = WRITE_CREDENTIAL.replace("exit 0", "echo 'Authentication saved to /root/.cli-proxy-api/claude-earlier@example.com.json'; exit 0");

        await awaitOk(loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }));
    });

    test("the cut of a long tail line keeps each character whole", async () => {
        // 2047 digits, then a character outside the BMP (a surrogate pair in UTF-16) across the cut.
        const login = `printf '%02047d\\360\\237\\230\\200end\\n' 0; exit 0`;

        const e = (await loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }))._unsafeUnwrapErr();

        expect(e.message).toContain(`${"0".repeat(2047)}\u{1F600}`);
        expect(e.message).not.toContain("end");
        expect(e.message.isWellFormed()).toBe(true);
    });

    test("the tail keeps at most 2048 characters of a line", async () => {
        const login = `printf '%05000d\\n' 0; exit 0`;

        const e = (await loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }))._unsafeUnwrapErr();

        expect(e.message).toContain("0".repeat(2048));
        expect(e.message).not.toContain("0".repeat(2049));
    });

    test("a saved line with no line end at the end of the output counts", async () => {
        const login = `printf '{"type":"claude"}' > '${CLAUDE_CREDENTIAL}'; printf 'Authentication saved to /root/.cli-proxy-api/claude-user@example.com.json'; exit 0`;

        await awaitOk(loginProvider(engine({ login }), "claude", { onAuthorize: () => undefined }));
    });

    test("a login that fails with no abort calls no removal", async () => {
        const e = (await loginProvider(engine({ login: "exit 1" }), "claude", { onAuthorize: () => undefined }))._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login failed (exit code 1).");
        expect(engineCalls().filter((call) => call.startsWith("rm "))).toEqual([]);
    });

    test("each login names its container anew", async () => {
        const rt = engine({ login: WRITE_CREDENTIAL });
        await awaitOk(loginProvider(rt, "openai", { onAuthorize: () => undefined }));
        await awaitOk(loginProvider(rt, "openai", { onAuthorize: () => undefined }));

        const names = engineCalls().map(containerName);
        expect(names).toHaveLength(2);
        expect(names.every((name) => name.startsWith("inflexa-login-openai-"))).toBe(true);
        expect(new Set(names).size).toBe(2);
    });

    test("a signal that aborted before the start gives an err and runs no login", async () => {
        const controller = new AbortController();
        controller.abort();

        const e = (await loginProvider(engine({ login: "exit 0" }), "claude", { onAuthorize: () => undefined, signal: controller.signal }))._unsafeUnwrapErr();

        expect(e).toEqual({ message: "The Claude login stopped before it started." });
        expect(engineCalls()).toEqual([]);
    });

    test("an exit code 0 wins over an abort in the same moment: the login gives ok", async () => {
        const controller = new AbortController();

        await awaitOk(
            loginProvider(engine({ login: WRITE_CREDENTIAL, ignoreTerm: true }), "claude", {
                onAuthorize: () => controller.abort(),
                signal: controller.signal,
            }),
        );

        expect(controller.signal.aborted).toBe(true);
    });

    test("an exit code 0 with an abort in the same moment still records the cliproxy connection through signInProvider", async () => {
        seedConfig(STORED_KEY_CONFIG);
        const controller = new AbortController();
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old");

        await awaitOk(
            signInProvider(
                engine({ login: WRITE_CREDENTIAL, ignoreTerm: true }),
                "claude",
                { onAuthorize: () => controller.abort(), signal: controller.signal, onLoginEnded: () => undefined, refusal: () => null },
                memory.store,
            ),
        );

        expect(controller.signal.aborted).toBe(true);
        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
    });

    test("scenario: A login that writes no credential reports a failure — signInProvider records nothing and restarts no proxy", async () => {
        seedConfig(STORED_KEY_CONFIG);
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old");

        const e = (
            await signInProvider(
                engine({ login: "echo 'Claude authentication failed: callback timeout'; exit 0", proxyRunning: true }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memory.store,
            )
        )._unsafeUnwrapErr();

        expect(e.changed).toBe(false);
        expect(e.message).toStartWith("Claude login wrote no credential.");
        expect(e.message).toContain("Claude authentication failed: callback timeout");
        expect(recordOrEmpty(readConfig().models).connection).toEqual(STORED_KEY_CONFIG.models.connection);
        expect(memory.removed).toEqual([]);
        expect(engineCalls().filter((call) => call.startsWith("compose "))).toEqual([]);
    });

    test("an engine binary that does not exist gives an err that names it, not a throw", async () => {
        const bin = join(dir, "no-such-docker");

        const e = (await loginProvider({ ...container.runtimes.docker, bin }, "claude", { onAuthorize: () => undefined }))._unsafeUnwrapErr();

        expect(e.message).toStartWith(`The Claude login could not start ${bin}: `);
        expect(e.message.length).toBeGreaterThan(`The Claude login could not start ${bin}: `.length);
    });

    test("scenario: a sign-in through the server reaches the running proxy — the proxy restarts, and the connection and the cloak are recorded", async () => {
        seedConfig(STORED_KEY_CONFIG);
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old");

        const changed = await awaitOk(
            signInProvider(
                engine({ login: WRITE_CREDENTIAL, proxyRunning: true }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memory.store,
            ),
        );

        expect(changed).toBe(true);
        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
        expect(memory.held.size).toBe(0);
        expect(parsedJson(readFileSync(CLAUDE_CREDENTIAL, "utf8"), z.looseObject({ cloak_mode: z.string() })).cloak_mode).toBe("always");
        expect(engineCalls().filter((call) => call.startsWith("compose "))).toEqual([
            `compose -p ${env.stackName} -f ${env.composeFilePath} restart ${compose.PROXY_CONTAINER_NAME}`,
        ]);
    });

    test("a refusal after the login records nothing, keeps the stored key, and restarts no proxy", async () => {
        seedConfig(STORED_KEY_CONFIG);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old");
        const reason = "The model connection cannot change while the server boots. Try again when the boot ends.";

        const e = (
            await signInProvider(
                engine({ login: WRITE_CREDENTIAL, proxyRunning: true }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => reason },
                memory.store,
            )
        )._unsafeUnwrapErr();

        expect(e).toEqual({
            message: `The Claude login succeeded, and its credential is saved, but the connection is not recorded: ${reason} Then sign in again.`,
            changed: false,
        });
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
        expect(memory.removed).toEqual([]);
        expect(engineCalls().filter((call) => !call.startsWith("run "))).toEqual([]);
    });

    test("a sign-in records the cliproxy connection before the cloak write, thus a boot that starts while the cloak write waits reads the new connection", async () => {
        seedConfig(STORED_KEY_CONFIG);
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old");
        // The login saves its credential, and it leaves a second credential as a FIFO, which a writer opens. The open waits
        // for the read of the cloak write. Then the writer copies config.json and gives the credential, thus the copy is
        // the config at the cloak write. A writer that no read reaches waits forever, thus the test ends it.
        const observer = join(env.cliproxyAuthDir, "claude-observer@example.com.json");
        const atCloak = join(dir, "config-at-cloak.json");
        const writer = join(dir, `cloak-observer-${randomUUIDv7()}.sh`);
        writeFileSync(writer, `exec 3>'${observer}'\ncp '${env.configPath}' '${atCloak}'\nprintf '{"type":"claude","email":"observer@example.com"}' >&3\n`);
        onTestFinished(() => void Bun.spawnSync(["pkill", "-KILL", "-f", writer]));
        const login = `mkfifo '${observer}'; sh '${writer}' </dev/null >/dev/null 2>&1 & ${WRITE_CREDENTIAL}`;
        // The refusal of a boot that starts during the cloak write.
        const boot = "The model connection cannot change while the server boots.";

        const changed = await awaitOk(
            signInProvider(
                engine({ login }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => (existsSync(atCloak) ? boot : null) },
                memory.store,
            ),
        );

        expect(recordOrEmpty(parsedJson(readFileSync(atCloak, "utf8"), unknownRecordSchema).models).connection).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
        });
        expect(changed).toBe(true);
        expect(recordOrEmpty(readConfig().models)).toEqual({ connection: { mode: "cliproxy", provider: "anthropic" } });
        expect(parsedJson(readFileSync(CLAUDE_CREDENTIAL, "utf8"), z.looseObject({ cloak_mode: z.string() })).cloak_mode).toBe("always");
        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
    });

    test("a record that fails still sets the cloak of the new credential, keeps the stored key, and gives the reason with changed false and no restart", async () => {
        seedConfig(STORED_KEY_CONFIG);
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old");

        // A folder that takes no new file fails the config write, and the config still reads.
        const folderMode = statSync(dirname(env.configPath)).mode & 0o777;
        chmodSync(dirname(env.configPath), 0o500);
        const signedIn = await signInProvider(
            engine({ login: WRITE_CREDENTIAL, proxyRunning: true }),
            "claude",
            { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
            memory.store,
        ).finally(() => chmodSync(dirname(env.configPath), folderMode));
        const e = signedIn._unsafeUnwrapErr();

        expect(parsedJson(readFileSync(CLAUDE_CREDENTIAL, "utf8"), z.looseObject({ cloak_mode: z.string().optional() })).cloak_mode).toBe("always");
        expect(e).toEqual({
            message: "The Claude login succeeded, but the model connection could not be saved: config_write_failed.",
            changed: false,
        });
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
        expect(memory.removed).toEqual([]);
        expect(engineCalls().filter((call) => !call.startsWith("run "))).toEqual([]);
    });

    test("scenario: a write that drops the stored key removes it — a sign-in records the cliproxy connection over a saved connection that does not parse (no baseURL), and removes its stored key", async () => {
        seedConfig({ telemetry: false, models: { connection: { mode: "direct", auth: { kind: "stored", scheme: "x-api-key" } } } });
        const memory = memoryStore();
        memory.held.set(MODEL_KEY_ACCOUNT, "sk-old");

        expect(
            await awaitOk(
                signInProvider(
                    engine({ login: WRITE_CREDENTIAL }),
                    "claude",
                    { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                    memory.store,
                ),
            ),
        ).toBe(true);

        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
        expect(memory.removed).toEqual([MODEL_KEY_ACCOUNT]);
        expect(memory.held.size).toBe(0);
    });

    test("a sign-in from a direct connection drops the pins of the direct endpoint", async () => {
        seedConfig(STORED_KEY_CONFIG);

        await awaitOk(
            signInProvider(
                engine({ login: WRITE_CREDENTIAL }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memoryStore().store,
            ),
        );

        expect(recordOrEmpty(readConfig().models)).toEqual({ connection: { mode: "cliproxy", provider: "anthropic" } });
    });

    test("scenario: a sign-in to a different provider drops the model ids — Auto stays, the sign-in gives true, and the store gets no remove", async () => {
        seedConfig({
            telemetry: false,
            models: { connection: { mode: "cliproxy", provider: "openai" }, agents: { conversation: null, sandbox: "gpt-5-mini" } },
        });
        const memory = memoryStore();

        const changed = await awaitOk(
            signInProvider(
                engine({ login: WRITE_CREDENTIAL }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memory.store,
            ),
        );

        expect(changed).toBe(true);
        expect(recordOrEmpty(readConfig().models)).toEqual({ connection: { mode: "cliproxy", provider: "anthropic" }, agents: { conversation: null } });
        expect(memory.removed).toEqual([]);
    });

    test("a sign-in that records the cliproxy connection of before gives false", async () => {
        const models = { connection: { mode: "cliproxy", provider: "anthropic", requestTimeoutMs: 120_000 }, agents: { sandbox: "claude-haiku-5" } };
        seedConfig({ telemetry: false, models });

        const changed = await awaitOk(
            signInProvider(
                engine({ login: WRITE_CREDENTIAL }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memoryStore().store,
            ),
        );

        expect(changed).toBe(false);
        expect(recordOrEmpty(readConfig().models)).toEqual(models);
    });

    /** The remedy at the end of each sign-in that saved its login, but whose proxy may still serve the old credential. */
    const RESTART_REMEDY = "Sign in again to restart the proxy.";

    test("an engine that does not say if the proxy runs gives an err that ends with the remedy, and the connection stays recorded", async () => {
        const e = (
            await signInProvider(
                engine({ login: WRITE_CREDENTIAL, psFails: true }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memoryStore().store,
            )
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("The Claude login succeeded, but the engine did not say if the proxy runs: Could not read the proxy container state.");
        expect(e.message).toContain("Cannot connect to the Docker daemon");
        expect(e.message).toEndWith(` ${RESTART_REMEDY}`);
        expect(e.changed).toBe(true);
        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
        expect(engineCalls().some((call) => call.startsWith("compose "))).toBe(false);
    });

    /** Each pending microtask, and each microtask that they queue. A clock that the test stops runs no macrotask. */
    async function drainMicrotasks(): Promise<void> {
        for (let i = 0; i < 50; i++) await Promise.resolve();
    }

    /** The pid of the engine call that hangs. */
    function hungPid(): string {
        return readFileSync(join(dir, "hang.pid"), "utf8").trim();
    }

    /** True when a process with `pid` exists. The signal 0 sends nothing. */
    function processExists(pid: string): boolean {
        return Bun.spawnSync(["kill", "-0", pid], { stderr: "ignore" }).exitCode === 0;
    }

    test("scenario: a login that the proxy restart fails — an engine that does not answer if the proxy runs: the limit of an engine query kills its command, and the err ends with the remedy", async () => {
        jest.useFakeTimers();
        const settled = { value: false };
        const rt = engine({ login: WRITE_CREDENTIAL, hangs: "ps" });
        const signingIn = signInProvider(
            rt,
            "claude",
            { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
            memoryStore().store,
        ).finally(() => {
            settled.value = true;
        });

        await untilUnderFakeClock(() => existsSync(join(dir, "hang.started")));
        jest.advanceTimersByTime(container.ENGINE_QUERY_TIMEOUT_MS - 1);
        await drainMicrotasks();
        expect(settled.value).toBe(false);
        expect(processExists(hungPid())).toBe(true);
        jest.advanceTimersByTime(1);
        const e = (await signingIn)._unsafeUnwrapErr();

        expect(processExists(hungPid())).toBe(false);
        expect(e).toEqual({
            message:
                "The Claude login succeeded, but the engine did not say if the proxy runs: Could not read the proxy container state.\n" +
                `  ${rt.bin} ps --filter name=${compose.PROXY_CONTAINER_NAME} --filter status=running --format {{.Names}} did not end within ${String(container.ENGINE_QUERY_TIMEOUT_MS)} ms. ${RESTART_REMEDY}`,
            changed: true,
        });
        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
        expect(engineCalls().some((call) => call.startsWith("compose "))).toBe(false);
    });

    test("scenario: a login that the proxy restart fails — a restart that does not end: the limit of 60 s kills its command, and the err ends with the remedy", async () => {
        jest.useFakeTimers();
        const settled = { value: false };
        const rt = engine({ login: WRITE_CREDENTIAL, proxyRunning: true, hangs: "compose" });
        const signingIn = signInProvider(
            rt,
            "claude",
            { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
            memoryStore().store,
        ).finally(() => {
            settled.value = true;
        });

        await untilUnderFakeClock(() => existsSync(join(dir, "hang.started")));
        jest.advanceTimersByTime(59_999);
        await drainMicrotasks();
        expect(settled.value).toBe(false);
        expect(processExists(hungPid())).toBe(true);
        jest.advanceTimersByTime(1);
        const e = (await signingIn)._unsafeUnwrapErr();

        expect(processExists(hungPid())).toBe(false);
        expect(e).toEqual({
            message:
                "The Claude login succeeded, but the proxy did not restart to load it: Failed to restart the proxy container.\n" +
                `  ${rt.bin} compose -p ${env.stackName} -f ${env.composeFilePath} restart ${compose.PROXY_CONTAINER_NAME} did not end within 60000 ms. ${RESTART_REMEDY}`,
            changed: true,
        });
        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
    });

    test("scenario: no running proxy, no restart", async () => {
        await awaitOk(
            signInProvider(
                engine({ login: WRITE_CREDENTIAL }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memoryStore().store,
            ),
        );

        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
        expect(engineCalls().some((call) => call.startsWith("ps "))).toBe(true);
        expect(engineCalls().some((call) => call.startsWith("compose "))).toBe(false);
    });

    test("scenario: a login that the proxy restart fails — an err with the reason that ends with the remedy, and the connection stays recorded", async () => {
        const e = (
            await signInProvider(
                engine({ login: WRITE_CREDENTIAL, proxyRunning: true, restartCode: 1 }),
                "claude",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memoryStore().store,
            )
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("The Claude login succeeded, but the proxy did not restart to load it: Failed to restart the proxy container.");
        expect(e.message).toContain("Error: the restart of the proxy failed");
        expect(e.message).toEndWith(` ${RESTART_REMEDY}`);
        expect(e.changed).toBe(true);
        expect(recordOrEmpty(readConfig().models).connection).toEqual({ mode: "cliproxy", provider: "anthropic" });
    });

    test("a failed login changes no connection and keeps the stored key", async () => {
        seedConfig({ models: { connection: { mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1" } } });
        const before = readFileSync(env.configPath, "utf8");
        const memory = memoryStore();

        const e = (
            await signInProvider(
                engine({ login: "exit 1" }),
                "openai",
                { onAuthorize: () => undefined, onLoginEnded: () => undefined, refusal: () => null },
                memory.store,
            )
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("OpenAI login failed (exit code 1).");
        expect(e.changed).toBe(false);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
        expect(memory.removed).toEqual([]);
        expect(engineCalls().filter((call) => !call.startsWith("run "))).toEqual([]);
    });

    /** The command of each engine call so far: `run`, `ps`, `compose`, or `rm`. */
    function engineCommands(): string[] {
        return engineCalls().map((call) => present(call.split(" ")[0]));
    }

    test("signInProvider calls onLoginEnded one time, after a login that succeeds and before the proxy check and the restart", async () => {
        const events: string[] = [];

        await awaitOk(
            signInProvider(
                engine({ login: WRITE_CREDENTIAL, proxyRunning: true }),
                "claude",
                {
                    onAuthorize: () => void events.push("authorize"),
                    onLoginEnded: () => void events.push(`login ended after: ${engineCommands().join(", ")}`),
                    refusal: () => null,
                },
                memoryStore().store,
            ),
        );

        expect(events).toEqual(["authorize", "login ended after: run"]);
        expect(engineCommands()).toEqual(["run", "ps", "compose"]);
    });

    test("signInProvider calls onLoginEnded one time after a login that fails", async () => {
        const events: string[] = [];

        const e = (
            await signInProvider(
                engine({ login: "exit 1", proxyRunning: true }),
                "claude",
                {
                    onAuthorize: () => void events.push("authorize"),
                    onLoginEnded: () => void events.push(`login ended after: ${engineCommands().join(", ")}`),
                    refusal: () => null,
                },
                memoryStore().store,
            )
        )._unsafeUnwrapErr();

        expect(e.message).toStartWith("Claude login failed (exit code 1).");
        expect(events).toEqual(["authorize", "login ended after: run"]);
        expect(engineCommands()).toEqual(["run"]);
    });
});

// The persist-only-explicit rule for the Postgres prompt: config.json is shared by both build channels,
// so only a value that DIFFERS from its default is persisted, and the block is rebuilt fresh each run — an
// accepted default writes nothing, and a re-accept heals a default an earlier run froze. The port test is
// reserved-ness (28432, 8434, AND the former production 8432), not "equals this channel's default", so setup on either channel drops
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
        // 28432 (prod default) and 8434 (dev default) are BOTH reserved. Persisting either from any channel
        // would pin one channel's default into the shared config.json and override the other's — the freeze
        // this filter prevents. So each is dropped regardless of which channel's process runs the filter.
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 28432 }).port).toBeUndefined();
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 8434 }).port).toBeUndefined();
    });

    test("the former production default 8432 drops too, and a port next to it persists", () => {
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 8432 }).port).toBeUndefined();
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 8431 }).port).toBe(8431);
        expect(explicitPostgresFields({ ...defaults(env.postgresPort), port: 8433 }).port).toBe(8433);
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
        const kept = await keptPorts({ INFLEXA_POSTGRES_PORT: "9534" }, [28432, 8434, 8432]);
        expect(kept).toEqual({ "28432": null, "8434": null, "8432": null });
    });

    test("a production build never persists 8432 or a default of a channel, and persists a custom port (scenario: A frozen former production default moves to the new default)", async () => {
        const kept = await keptPorts({ INFLEXA_BUILD_CHANNEL: "production" }, [8432, 28432, 8434, 9600]);
        expect(kept).toEqual({ "8432": null, "28432": null, "8434": null, "9600": 9600 });
    });

    test("without the variable, the same port is a real choice and persists", async () => {
        const kept = await keptPorts(DEFAULT_STACK_VARS, [9534, 9600]);
        expect(kept).toEqual({ "9534": 9534, "9600": 9600 });
    });

    test("an empty variable counts as not set, so its port persists", async () => {
        const kept = await keptPorts({ INFLEXA_POSTGRES_PORT: "" }, [9534]);
        expect(kept).toEqual({ "9534": 9534 });
    });

    test("another port variable does not drop a port: only the Postgres variable names the Postgres port", async () => {
        const kept = await keptPorts(
            { INFLEXA_POSTGRES_PORT: "", INFLEXA_CLIPROXY_PORT: "9418", INFLEXA_SEARXNG_PORT: "29538", INFLEXA_SERVER_PORT: "9536" },
            [9418, 29538, 9536],
        );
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

    test("dotfiles, non-json entries, and a name with a colon never count", async () => {
        mkdirSync(join(dir, "logs"));
        writeFileSync(join(dir, ".hidden.json"), "{}");
        writeFileSync(join(dir, "readme.txt"), "hi");
        writeFileSync(join(dir, "kv.db:x.json"), "{}");
        expect(await hasProviderCredential(dir)).toBe(false);
    });
});

describe("readProviderCredentials", () => {
    test("the email of the first enabled credential file of the type of the account kind, and null when none names one", async () => {
        const dir = mkdtempSync(join(tmpdir(), "auth-"));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        writeFileSync(join(dir, "a-claude-off.json"), JSON.stringify({ type: "claude", email: "old@example.org", disabled: true }));
        writeFileSync(join(dir, "b-claude.json"), JSON.stringify({ type: "claude", email: "dana@example.org", access_token: "x" }));
        writeFileSync(join(dir, "c-codex.json"), JSON.stringify({ type: "codex", access_token: "y" }));
        writeFileSync(join(dir, "d-broken.json"), "{not json");
        writeFileSync(join(dir, ".hidden.json"), JSON.stringify({ type: "codex", email: "hidden@example.org" }));

        expect(await readProviderCredentials(dir, "claude")).toEqual({ present: true, email: "dana@example.org" });
        expect(await readProviderCredentials(dir, "openai")).toEqual({ present: true, email: null });
        expect(await readProviderCredentials(dir, undefined)).toEqual({ present: true, email: null });
        expect(await readProviderCredentials(join(dir, "absent"), "claude")).toEqual({ present: false, email: null });
    });

    test("an email that is not one short address reads as absent", async () => {
        const dir = mkdtempSync(join(tmpdir(), "auth-"));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        writeFileSync(join(dir, "a.json"), JSON.stringify({ type: "claude", email: "not an address" }));
        writeFileSync(join(dir, "b.json"), JSON.stringify({ type: "claude", email: `${"a".repeat(250)}@example.org` }));
        writeFileSync(join(dir, "c.json"), JSON.stringify({ type: "claude", email: "" }));
        writeFileSync(join(dir, "d.json"), JSON.stringify({ type: "claude", email: 7 }));
        expect(await readProviderCredentials(dir, "claude")).toEqual({ present: true, email: null });

        writeFileSync(join(dir, "e.json"), JSON.stringify({ type: "claude", email: "dana@example.org" }));
        expect(await readProviderCredentials(dir, "claude")).toEqual({ present: true, email: "dana@example.org" });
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

describe("setup() with an answer that is not valid", () => {
    afterEach(() => {
        process.exitCode = 0;
        resetDb();
    });

    test("does not migrate an older database (scenario: A setup with an answer that is not valid)", async () => {
        resetDb();
        placeDatabase(env.dbPath, NEWEST_VERSION - 1);
        const before = databaseBytes(env.dbPath);

        await setup({ auth: false, start: false, force: false, postgres: true, yes: true, flags: { config: join(dirname(env.dbPath), "absent.yml") } });

        expect(process.exitCode).toBe(1);
        expect(databaseBytes(env.dbPath)).toEqual(before);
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

    test("an Auto agent has no pin to check, also with a `harness.model`", async () => {
        const r = run(cliproxy({ conversation: null }), "claude-both", () => "not_found");
        await r.done;
        expect(r.checked).toEqual(["claude-both"]);
        expect(r.warnings).toHaveLength(1);
        expect(r.warnings[0]).not.toContain("conversation");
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

    const writeBoth = (id: string) => writeAgentModel("conversation", id).andThen(() => writeAgentModel("sandbox", id));

    function deps(over: Partial<Parameters<typeof selectDefaultModel>[0]>): Parameters<typeof selectDefaultModel>[0] {
        return {
            isInteractive: () => true,
            candidates: () => Promise.resolve(["claude-a"]),
            check: () => Promise.resolve("served"),
            prompt: () => Promise.resolve({ auto: true }),
            promptManual: () => Promise.resolve(null),
            writeBoth,
            writeAuto: saveAutoChoices,
            warn: () => {},
            ...over,
        };
    }

    /** Read back the persisted per-agent overrides; `models` is `unknown` in lib/config.ts (validated elsewhere). */
    function persistedAgents(): unknown {
        return recordOrEmpty(readConfig().models).agents;
    }

    test("scenario: a provider with no small model falls back to the chat model — Auto is saved for each agent, and none waits for a choice", () => {
        seedConfig({ telemetry: false, models: { connection: { mode: "cliproxy", provider: "qwen" } } });

        saveAutoChoices()._unsafeUnwrap();

        expect(persistedAgents()).toEqual({ conversation: null, sandbox: null, observer: null });
        expect(agentsWithNoChoice(resolveModelConnection(), null)).toEqual([]);
    });

    test("scenario: accepting Auto keeps the default adaptive — Auto is saved for each agent with no choice", async () => {
        await selectDefaultModel(deps({ prompt: () => Promise.resolve({ auto: true }) }));
        expect(persistedAgents()).toEqual({ conversation: null, sandbox: null });
    });

    test("accepting Auto keeps each saved model, and gives Auto only to the agent with no choice", async () => {
        writeAgentModel("conversation", "claude-mine")._unsafeUnwrap();
        await selectDefaultModel(deps({ prompt: () => Promise.resolve({ auto: true }) }));
        expect(persistedAgents()).toEqual({ conversation: "claude-mine", sandbox: null });
    });

    test("accepting Auto writes nothing when `harness.model` is the choice of each agent", async () => {
        writeConfig({ ...readConfig(), harness: { model: "claude-old" } })._unsafeUnwrap();
        await selectDefaultModel(deps({ prompt: () => Promise.resolve({ auto: true }) }));
        expect(readConfig().models).toBeUndefined();
    });

    test("a save of Auto that fails warns and does not fail the step", async () => {
        const warnings: string[] = [];
        const failure = { type: "config_write_failed", cause: new Error("the disk is full") } as const;
        await selectDefaultModel(deps({ writeAuto: () => err(failure), warn: (m) => warnings.push(m) }));
        expect(warnings).toEqual(["Could not save the model selection: config_write_failed"]);
    });

    test("an explicit pick pins every model role to the chosen id", async () => {
        await selectDefaultModel(
            deps({ candidates: () => Promise.resolve(["claude-pick"]), prompt: () => Promise.resolve({ auto: false, modelId: "claude-pick" }) }),
        );
        expect(persistedAgents()).toEqual({ conversation: "claude-pick", sandbox: "claude-pick" });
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

    test("a non-TTY saves Auto with no listing and no prompt", async () => {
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
        expect(persistedAgents()).toEqual({ conversation: null, sandbox: null });
    });

    test("no offerable list → manual entry: a served typed id pins every model role", async () => {
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve(["claude-404"]),
                promptManual: () => Promise.resolve("claude-x"),
                check: (id) => Promise.resolve(id === "claude-x" ? "served" : "not_found"),
            }),
        );
        expect(persistedAgents()).toEqual({ conversation: "claude-x", sandbox: "claude-x" });
    });

    test("scenario: declining the manual-entry prompt still completes setup — Auto is saved for each agent", async () => {
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve([]),
                promptManual: () => Promise.resolve(null),
            }),
        );
        expect(persistedAgents()).toEqual({ conversation: null, sandbox: null });
    });

    test("nothing servable → a manually typed not_found id is rejected — warns, and saves Auto", async () => {
        const warnings: string[] = [];
        await selectDefaultModel(
            deps({
                candidates: () => Promise.resolve(["claude-404"]),
                promptManual: () => Promise.resolve("bad"),
                check: () => Promise.resolve("not_found"),
                warn: (m) => warnings.push(m),
            }),
        );
        expect(persistedAgents()).toEqual({ conversation: null, sandbox: null });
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
        expect(persistedAgents()).toEqual({ conversation: "claude-unlisted", sandbox: "claude-unlisted" });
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
        expect(persistedAgents()).toEqual({ conversation: null, sandbox: null });
    });

    // The reason drives what setup TELLS the user before prompting (a proxy that never answered vs an
    // account that can serve nothing it lists), so the two causes must stay distinguishable.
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

describe("listSetupModels", () => {
    const REQUEST = { method: "GET", path: "/v1/models", status: null } as const;
    const MODELS: ListedModel[] = [{ id: "claude-opus-5-5", efforts: ["low"], releasedAt: null }];
    type Listing = () => Result<ListedModel[], ListModelsError>;
    const LISTED: Listing = () => ok(MODELS);
    const NO_MODELS: Listing = () => err({ type: "no_models", request: { ...REQUEST, status: 200 } });
    const UNREACHABLE: Listing = () => err({ type: "unreachable", detail: "connect ECONNREFUSED", request: REQUEST });
    const TIMED_OUT: Listing = () => err({ type: "timed_out", afterMs: 3_000, request: REQUEST });

    /** A listing that gives each of `answers` in order, then the last one again, over a proxy start that is recorded. */
    function listing(answers: readonly Listing[], over: Partial<SetupListingOpts> = {}, started: () => Result<void, string> = () => ok(undefined)) {
        const limits: (number | undefined)[] = [];
        let starts = 0;
        const opts: SetupListingOpts = {
            mode: () => "cliproxy",
            list: (timeoutMs) => {
                limits.push(timeoutMs);
                return Promise.resolve(present(answers[Math.min(limits.length, answers.length) - 1])());
            },
            wait: { limitMs: 5_000, everyMs: 1, readMs: 3_000 },
            ...over,
        };
        const startProxy = (): Promise<Result<void, string>> => {
            starts += 1;
            return Promise.resolve(started());
        };
        return { run: () => listSetupModels(startProxy, opts), limits, starts: () => starts };
    }

    test("a listing that gives models starts nothing", async () => {
        const proxy = listing([LISTED]);
        expect(await awaitOk(proxy.run())).toEqual(MODELS);
        expect([proxy.limits.length, proxy.starts()]).toEqual([1, 0]);
    });

    test("scenario: the listing right after a sign-in — a proxy that lists no models at first is read again until it gives them", async () => {
        const proxy = listing([NO_MODELS, NO_MODELS, LISTED]);
        expect(await awaitOk(proxy.run())).toEqual(MODELS);
        expect(proxy.limits.length).toBe(3);
    });

    test("scenario: a proxy that does not run — the start comes one time, and the reads go on until the models come", async () => {
        const proxy = listing([UNREACHABLE, UNREACHABLE, TIMED_OUT, NO_MODELS, LISTED]);
        expect(await awaitOk(proxy.run())).toEqual(MODELS);
        expect(proxy.starts()).toBe(1);
    });

    test("scenario: a proxy that gives no models — at the limit, the answer is the failure of the last listing", async () => {
        const proxy = listing([UNREACHABLE, NO_MODELS], { wait: { limitMs: 20, everyMs: 1, readMs: 5 } });
        expect((await proxy.run())._unsafeUnwrapErr()).toEqual({ type: "no_models", request: { ...REQUEST, status: 200 } });
        expect(proxy.limits.length).toBeGreaterThanOrEqual(2);
    });

    test("scenario: a proxy that accepts and stays silent — each read gets the limit of one read, also the first one, and no read starts that cannot end in the time", async () => {
        const READ_MS = 40;
        const LIMIT_MS = 100;
        let startedAt = 0;
        const proxy = listing(
            [UNREACHABLE],
            {
                wait: { limitMs: LIMIT_MS, everyMs: 1, readMs: READ_MS },
                list: (timeoutMs) => {
                    const afterMs = present(timeoutMs);
                    reads.push({ afterMs, at: performance.now() });
                    return Promise.sleep(afterMs).then(() => err({ type: "timed_out", afterMs, request: REQUEST }));
                },
            },
            () => {
                startedAt = performance.now();
                return ok(undefined);
            },
        );
        const reads: { afterMs: number; at: number }[] = [];

        expect((await proxy.run())._unsafeUnwrapErr()).toEqual({ type: "timed_out", afterMs: READ_MS, request: REQUEST });

        expect(new Set(reads.map((read) => read.afterMs))).toEqual(new Set([READ_MS]));
        expect(reads.length).toBeGreaterThanOrEqual(2);
        // The code reads its clock after `startedAt`, thus the bound has a margin, which is shorter than one read.
        expect(present(reads.at(-1)).at - startedAt).toBeLessThanOrEqual(LIMIT_MS - READ_MS + READ_MS / 4);
    });

    test("scenario: a proxy that cannot start — the reason of the start is the answer at once", async () => {
        const proxy = listing([UNREACHABLE], {}, () => err("Docker is not running."));
        expect((await proxy.run())._unsafeUnwrapErr()).toEqual({ type: "proxy_not_started", detail: "Docker is not running." });
        expect(proxy.limits.length).toBe(1);
    });

    test("a direct connection starts nothing and reads one time", async () => {
        const proxy = listing([UNREACHABLE], { mode: () => "direct" });
        expect((await proxy.run())._unsafeUnwrapErr().type).toBe("unreachable");
        expect([proxy.limits.length, proxy.starts()]).toEqual([1, 0]);
    });

    test("a failure that no wait repairs is the answer at once", async () => {
        const proxy = listing([() => err({ type: "key_missing" })]);
        expect((await proxy.run())._unsafeUnwrapErr()).toEqual({ type: "key_missing" });
        expect([proxy.limits.length, proxy.starts()]).toEqual([1, 0]);
    });
});

// The real start over a fake engine command: the compose file is written for real, and the calls show what the engine gets.
describe("startStoppedProxy", () => {
    const spies: { mockRestore: () => void }[] = [];
    beforeEach(() => {
        for (const path of [env.composeFilePath, env.cliproxyConfigPath]) {
            assertTestSandbox(path);
            mkdirSync(dirname(path), { recursive: true });
            rmSync(path, { force: true });
        }
        writeFileSync(env.cliproxyConfigPath, "api-keys: []\n");
    });
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
        for (const path of [env.composeFilePath, env.cliproxyConfigPath]) rmSync(path, { force: true });
    });

    /** Answer each engine command with the first key of `answers` that its arguments contain, else with exit 0 and no output. */
    function engineAnswers(answers: Readonly<Record<string, Partial<CaptureResult>>>): { args: string; timeoutMs: number | undefined }[] {
        const calls: { args: string; timeoutMs: number | undefined }[] = [];
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt: ContainerRuntime, args: string[], opts?: { readonly timeoutMs?: number }) => {
                const text = args.join(" ");
                calls.push({ args: text, timeoutMs: opts?.timeoutMs });
                const key = Object.keys(answers).find((part) => text.includes(part));
                return Promise.resolve({ ...EXIT_0, ...answers[key ?? ""] });
            }),
        );
        return calls;
    }
    const EXIT_0: CaptureResult = { code: 0, stdout: "", stderr: "" };
    const allowed = (): string | null => null;

    test("a proxy that does not run: the compose file gets the proxy, `compose up` runs after it, and each engine command has a limit", async () => {
        const calls = engineAnswers({ "container inspect": { code: 1 } });

        await awaitOk(startStoppedProxy(container.runtimes.docker, allowed));

        expect(readFileSync(env.composeFilePath, "utf8")).toContain(`${compose.PROXY_CONTAINER_NAME}:`);
        expect(calls.filter((call) => call.args.includes(" up ")).length).toBe(1);
        expect(calls.filter((call) => call.timeoutMs === undefined)).toEqual([]);
    });

    test("a proxy that runs: nothing is written, and nothing starts", async () => {
        const calls = engineAnswers({ "ps ": { stdout: `${compose.PROXY_CONTAINER_NAME}\n` } });

        await awaitOk(startStoppedProxy(container.runtimes.docker, allowed));

        expect(calls.length).toBe(1);
        expect(existsSync(env.composeFilePath)).toBe(false);
    });

    test.each([
        ["an engine that does not answer", { "ps ": { code: 1, stderr: "Cannot connect to the Docker daemon" } }, null, "Cannot connect to the Docker daemon"],
        ["an image that the engine does not hold", { [compose.SEARXNG_IMAGE]: { code: 1 } }, null, `Docker does not hold ${compose.SEARXNG_IMAGE}.`],
        [
            "an image read that the engine does not answer in its limit",
            { [compose.SEARXNG_IMAGE]: { code: container.CAPTURE_TIMEOUT_CODE, stderr: "docker image inspect did not end within 30000 ms." } },
            null,
            "docker image inspect did not end within 30000 ms.",
        ],
        [
            "a check of the data root that the engine does not answer in its limit",
            { "container inspect": { code: container.CAPTURE_TIMEOUT_CODE } },
            null,
            `Docker did not say in time if ${compose.POSTGRES_CONTAINER_NAME} runs with the data of a different root`,
        ],
        ["a state that does not permit a start", {}, "The setup changed.", "The setup changed."],
    ] as const)("%s: the reason comes back, nothing is written, and nothing starts", async (_name, answers, refused, reason) => {
        const calls = engineAnswers(answers);

        expect((await startStoppedProxy(container.runtimes.docker, () => refused))._unsafeUnwrapErr()).toContain(reason);

        expect(calls.filter((call) => call.args.includes(" up "))).toEqual([]);
        expect(existsSync(env.composeFilePath)).toBe(false);
    });

    test("scenario: a state that changes during the start — the state is read after the engine reads, just before the first write", async () => {
        const calls = engineAnswers({});
        let engineReads: string[] = [];

        const refused = await startStoppedProxy(container.runtimes.docker, () => {
            engineReads = calls.map((call) => call.args);
            return "The setup changed.";
        });

        expect(refused._unsafeUnwrapErr()).toBe("The setup changed.");
        expect(engineReads.filter((args) => args.startsWith("image inspect")).length).toBe(3);
        expect(existsSync(env.composeFilePath)).toBe(false);
    });

    test("a `compose up` that fails gives the output of the engine", async () => {
        engineAnswers({ "container inspect": { code: 1 }, " up ": { code: 1, stderr: "port is already allocated" } });
        expect((await startStoppedProxy(container.runtimes.docker, allowed))._unsafeUnwrapErr()).toContain("port is already allocated");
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

    test("bare `--yes` takes every default: cliproxy, Auto for each agent, no downloads, embeddings untouched, exit 0", async () => {
        const output = await runSetup(batch({}));

        expect(process.exitCode).toBe(0);
        // No model was answered, thus each agent gets Auto and the boot elects its model.
        expect(models()).toEqual({ agents: { conversation: null, sandbox: null } });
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
        expect(models()?.agents).toEqual({ conversation: "m-1", sandbox: "m-1" });
        // Token-free by construction: the source was RUN (the probe minted `tok_123` and sent it), and
        // only the command + scheme were written.
        expect(JSON.stringify(readConfig())).not.toContain("tok_123");
    });

    test("batch direct writes the connection and the pin of each role in one config write, and keeps its success line", async () => {
        routeFetch({
            "/models": () => Response.json({ data: [{ id: "m-1" }] }),
            "/messages": () => Response.json({ type: "message" }),
        });
        const writes = spyOn(configModule, "writeConfig");
        onTestFinished(() => writes.mockRestore());

        const output = await runSetup(batch({ ...directFlags }));

        expect(process.exitCode).toBe(0);
        // The first write that holds the direct connection holds the pins too, thus no write leaves the one without the other.
        const firstDirect = writes.mock.calls
            .map(([written]) => recordOrEmpty(written.models))
            .find((written) => recordOrEmpty(written.connection).mode === "direct");
        expect(present(firstDirect).agents).toEqual({ conversation: "m-1", sandbox: "m-1" });
        expect(output).toContain('Model "m-1" set for the chat and sandbox agents.');
    });

    /** The text of the setup output with the clack box borders and the line wraps of a note removed. */
    function boxText(output: string): string {
        return output
            .replaceAll("│", " ")
            .split("\n")
            .flatMap((line) => line.split(" "))
            .filter((word) => word !== "")
            .join(" ");
    }

    test("the next steps of a direct connection with a command source say that the source supplies the token", async () => {
        routeFetch({
            "/models": () => Response.json({ data: [{ id: "m-1" }] }),
            "/messages": () => Response.json({ type: "message" }),
        });

        const output = await runSetup(batch({ ...directFlags }));

        expect(process.exitCode).toBe(0);
        const text = boxText(output);
        expect(text).toContain("Model connection: direct — the command credential source supplies the token.");
        expect(text).not.toContain("export INFLEXA_MODEL_API_KEY with your provider key");
    });

    test("an env key that a request header cannot carry fails the answered run before a request, with its variable and no text of the key", async () => {
        const { authCommand: _command, authScheme: _scheme, ...keyFlags } = directFlags;
        onTestFinished(clearEnvVars(Bun.env, [MODEL_API_KEY_VAR, "ANTHROPIC_API_KEY"]));
        Bun.env[MODEL_API_KEY_VAR] = "sk-env-key\n0123456789";
        const requests: string[] = [];
        globalThis.fetch = fakeFetch((url) => {
            requests.push(fetchInputUrl(url));
            return Promise.resolve(Response.json({ type: "message" }));
        });

        const output = await runSetup(batch({ ...keyFlags }));

        expect(process.exitCode).toBe(1);
        expect(requests).toEqual([]);
        expect(output).not.toContain("sk-env-key");
        expect(output).toContain(`the key in ${MODEL_API_KEY_VAR} holds a space`);
        expect(models()?.connection).toBeUndefined();
    });

    // `--no-validate` sends no request with the key, thus the boot reports the key, as it reports a missing one.
    test("an env key that a request header cannot carry does not fail an answered run under --no-validate", async () => {
        const { authCommand: _command, authScheme: _scheme, ...keyFlags } = directFlags;
        onTestFinished(clearEnvVars(Bun.env, [MODEL_API_KEY_VAR, "ANTHROPIC_API_KEY"]));
        Bun.env[MODEL_API_KEY_VAR] = "sk-env-key\n0123456789";
        const requests: string[] = [];
        globalThis.fetch = fakeFetch((url) => {
            requests.push(fetchInputUrl(url));
            return Promise.resolve(Response.json({ type: "message" }));
        });

        const output = await runSetup(batch({ ...keyFlags }, { validate: false }));

        expect(process.exitCode).toBe(0);
        expect(requests).toEqual([]);
        expect(output).not.toContain("sk-env-key");
        expect(output).toContain("recorded UNVALIDATED");
        expect(models()?.connection).toEqual({ mode: "direct", provider: "anthropic", baseURL: "https://gw.corp/v1" });
    });

    test("the next steps of a direct connection with no credential source say to export INFLEXA_MODEL_API_KEY", async () => {
        const { authCommand: _command, authScheme: _scheme, ...keyFlags } = directFlags;

        const output = await runSetup(batch({ ...keyFlags }, { validate: false }));

        expect(process.exitCode).toBe(0);
        expect(models()?.connection).toEqual({ mode: "direct", provider: "anthropic", baseURL: "https://gw.corp/v1" });
        expect(boxText(output)).toContain("Model connection: direct — export INFLEXA_MODEL_API_KEY with your provider key.");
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

        test("a definite not-found of the observer model writes nothing — neither a connection nor a pin", async () => {
            // The credential and the chat model validate; only the ping of the observer model is rejected.
            globalThis.fetch = fakeFetch((url, init) => {
                if (fetchInputUrl(url).endsWith("/models")) return Promise.resolve(Response.json({ data: [{ id: "m-1" }] }));
                const body = typeof init?.body === "string" ? init.body : "";
                return Promise.resolve(
                    body.includes('"small-x"')
                        ? Response.json({ error: { type: "not_found_error", message: "model small-x not found" } }, { status: 404 })
                        : Response.json({ type: "message" }),
                );
            });
            const before = seedPinnedRuntime();

            const output = await runSetup(batch({ ...directFlags, observerModel: "small-x" }));

            expect(process.exitCode).toBe(1);
            expect(readFileSync(env.configPath, "utf8")).toBe(before);
            expect(output).toContain("small-x");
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

    test("scenario: setup shows the observer model — a direct provider with no small model gives the observer the chat model", async () => {
        const output = await runSetup(batch({ ...directFlags, provider: "deepseek", model: "deepseek-chat" }, { validate: false }));

        expect(process.exitCode).toBe(0);
        expect(models()?.agents).toEqual({ conversation: "deepseek-chat", sandbox: "deepseek-chat" });
        expect(output).toContain("The observer writes the observation log of a long chat with deepseek-chat.");
    });

    test("scenario: setup shows the observer model — a proxy connection runs the small model of the provider", async () => {
        const output = await runSetup(batch({}));

        expect(process.exitCode).toBe(0);
        expect(output).toContain("The observer writes the observation log of a long chat with claude-haiku-5-5.");
    });

    test("scenario: setup shows the observer model — a proxy provider with no small model follows the Auto of the chat agent", async () => {
        writeConfig({ ...readConfig(), models: { connection: { mode: "cliproxy", provider: "qwen" } } })._unsafeUnwrap();

        const output = await runSetup(batch({}));

        expect(process.exitCode).toBe(0);
        expect(output).toContain("The observer writes the observation log of a long chat with the model that the proxy elects for the chat.");
    });

    test("`--no-validate` persists the same answers with no probe at all", async () => {
        // Any fetch here would be a bug: the escape skips the NETWORK probes, and there are no others
        // on this path (the offline GGUF verification lives in the embedding step).
        globalThis.fetch = fakeFetch((): Promise<Response> => {
            throw new Error("no network call should be made under --no-validate");
        });

        await runSetup(batch({ ...directFlags }, { validate: false }));

        expect(process.exitCode).toBe(0);
        expect(models()?.agents).toEqual({ conversation: "m-1", sandbox: "m-1" });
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

        test("a definite not-found of the observer model fails the run naming the model, and pins no observer", async () => {
            routeFetch({
                "/messages/count_tokens": () => Response.json({ error: { type: "not_found_error" } }, { status: 404 }),
            });

            const output = await runSetup(batch({ observerModel: "claude-nope" }));

            expect(process.exitCode).toBe(1);
            expect(output).toContain("claude-nope");
            expect(models()?.agents).not.toHaveProperty("observer");
        });

        test("an inconclusive check proceeds and pins every model role", async () => {
            // Every route 404s with an unparseable body — exactly what an unauthenticated pre-staged proxy
            // answers, and what `checkModelAccess` classifies as `inconclusive` rather than a verdict.
            routeFetch({});

            await runSetup(batch({ model: "claude-maybe" }));

            expect(process.exitCode).toBe(0);
            expect(models()?.agents).toEqual({ conversation: "claude-maybe", sandbox: "claude-maybe" });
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
        const refused = (await selectEngine(container.runtimes.docker, () => null))._unsafeUnwrapErr();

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

    test("answered Postgres fields persist through the persist-only-explicit filter; each run with no password persists a new one", async () => {
        // The compose layer is a seam here: this test is about which ANSWERS land in config.json, and
        // `--no-start`/`--no-force` already keep every engine command out of the run.
        spies.push(spyOn(compose, "composeAvailable").mockImplementation(() => Promise.resolve(true)));
        spies.push(spyOn(compose, "writeComposeFile").mockImplementation(() => ok(undefined)));

        await runSetup(batch({ postgresPassword: "s3cret" }, { postgres: true }));
        // Only the field that DIFFERS from its default is written — the accepted defaults stay unfrozen.
        expect(readConfig().postgres).toEqual({ password: "s3cret" });

        const made: (string | undefined)[] = [];
        for (const flags of [{}, { postgresUser: "me" }]) {
            rmSync(env.configPath, { force: true });
            await runSetup(batch(flags, { postgres: true }));
            expect(readConfig().postgres?.user).toBe(flags.postgresUser);
            made.push(readConfig().postgres?.password);
        }
        expect(made.map((password) => password?.length)).toEqual([43, 43]);
        expect(new Set(made).size).toBe(2);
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

        test("no run asks for the password — user and port are still asked, and `--postgres-password` lands", async () => {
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

        test("with no proxy key, a save of Auto that fails gives a warning, and the run goes on", async () => {
            mkdirSync(dirname(env.cliproxyConfigPath), { recursive: true });
            writeFileSync(env.cliproxyConfigPath, "api-keys: []\n");
            spies.push(spyOn(harnessConfig, "writeAgentModel").mockImplementation(() => err({ type: "config_write_failed", cause: new Error("disk full") })));

            const output = await runSetup(interactive({ connection: "cliproxy" }));

            expect(process.exitCode).toBe(0);
            expect(output).toContain("Could not save the model selection: config_write_failed");
            expect(asked([...prompts, ...selects], "Default chat model")).toBe(false);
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
            expect(models()?.agents).toEqual({ conversation: "m-1", sandbox: "m-1" });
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

    // With a key in the environment and no credential source, an interactive direct run has no probe. It lists the models
    // of the endpoint one time for the pre-fill of the model prompt, through the bound of the probe. The prompt stubs take
    // the pre-fill, or type `openai` when there is none, thus the pin of the agents shows the pre-fill.
    describe("the listing that pre-fills the model of an interactive direct run with a key in the environment", () => {
        let restoreEnv: () => void = () => undefined;

        beforeEach(() => {
            replaceProperty(process.stdin, "isTTY", true);
            spies.push(...stubRecordedPrompts([], []));
            restoreEnv = clearEnvVars(Bun.env, [MODEL_API_KEY_VAR]);
            Bun.env[MODEL_API_KEY_VAR] = "sk-env-key-0123456789";
        });
        afterEach(() => {
            restoreEnv();
        });

        /** Run an interactive setup of a direct connection to an openai-compatible gateway, with no model answered. */
        async function runDirectWithListing(listing: () => Response): Promise<void> {
            routeFetch({ "/models": listing, "/chat/completions": () => Response.json({ choices: [] }) });
            await runSetup({
                auth: false,
                start: false,
                force: false,
                postgres: false,
                flags: { connection: "direct", baseUrl: "https://gw.corp/v1", provider: "corp-gw", protocol: "openai-compatible" },
            });
            expect(process.exitCode).toBe(0);
            expect(models()?.connection).toEqual({ mode: "direct", provider: "corp-gw", baseURL: "https://gw.corp/v1", protocol: "openai-compatible" });
        }

        test.each([
            ["a listing under the bound pre-fills its id", () => Response.json({ data: [{ id: "gw-model-1" }] }), "gw-model-1"],
            ["a listing of 8 MiB and one byte reads as no listing, thus no pre-fill", () => new Response(listingOf(LISTING_BOUND + 1)), "openai"],
            ["a listing that does not parse reads as no listing, thus no pre-fill", () => new Response('{"data":[{"name":"gw-model-1"}]}'), "openai"],
        ])("%s", async (_name, listing, pinned) => {
            await runDirectWithListing(listing);

            expect(models()?.agents).toEqual({ conversation: pinned, sandbox: pinned });
        });

        test("a key that a request header cannot carry goes into no request, and the run says so with no text of the key", async () => {
            Bun.env[MODEL_API_KEY_VAR] = "sk-env-key 0123456789";
            const authorizations: (string | null)[] = [];
            globalThis.fetch = fakeFetch((_url, init) => {
                authorizations.push(new Headers(init?.headers).get("authorization"));
                return Promise.resolve(Response.json({ data: [{ id: "gw-model-1" }] }));
            });
            const output = await runSetup({
                auth: false,
                start: false,
                force: false,
                postgres: false,
                flags: { connection: "direct", baseUrl: "https://gw.corp/v1", provider: "corp-gw", protocol: "openai-compatible" },
            });

            expect(process.exitCode).toBe(0);
            expect(authorizations.every((authorization) => authorization === null)).toBe(true);
            expect(output).not.toContain("sk-env-key");
            expect(output).toContain(`the key in ${MODEL_API_KEY_VAR} holds a space`);
            expect(models()?.agents).toEqual({ conversation: "openai", sandbox: "openai" });
        });

        test("a listing with no end reads as no listing, thus no pre-fill, and the read stops at its bound of 8 MiB", async () => {
            const body = countedBody(['{"data":[{"id":"gw-model-1"}],"pad":"'], "endless");

            await runDirectWithListing(() => new Response(body.stream));

            expect(models()?.agents).toEqual({ conversation: "openai", sandbox: "openai" });
            expect(body.pulled()).toBeLessThanOrEqual(LISTING_BOUND + 2 * COUNTED_BODY_CHUNK);
            await body.cancelled;
        }, 10_000);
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
                // A provider with no conventional small model needs the model of the observer in a batch run.
                flags: { ...direct, provider: "deepseek", observerModel: "deepseek-chat" },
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
                    expect(run.agents).toEqual({ conversation: "pinned-1", sandbox: "pinned-1" });
                },
            },
            "connection.observerModel": {
                flags: { ...direct, observerModel: "small-1" },
                options: offline,
                effect: (run) => {
                    expect(run.agents).toMatchObject({ observer: "small-1" });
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
            const { password, ...rest } = readConfig().postgres ?? {};
            expect(rest).toEqual({ user: "fleet" });
            expect(password).toBeDefined();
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

    test("direct mode starts the images, the containers, and the embedder", async () => {
        const steps = recordSteps({ composeUpFails: false });

        const ready = await ensureProxyReady(container.runtimes.docker, "direct", {
            ...DEFAULT_PROXY_READY_OPTS,
            interactiveLogin: false,
            onStep: (id) => steps.push(id),
        });

        expect(ready.isOk()).toBe(true);
        expect(steps).toEqual(["images", "containers", "embedder"]);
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
            const ready = await ensureProxyReady(container.runtimes.docker, "cliproxy", {
                ...DEFAULT_PROXY_READY_OPTS,
                interactiveLogin: false,
                onStep: (id) => steps.push(id),
            });
            expect(ready.isErr()).toBe(true);
        } finally {
            rmSync(credentialPath, { force: true });
            if (!configExisted) rmSync(env.cliproxyConfigPath, { force: true });
        }

        expect(steps).toEqual(["proxy", "images", "containers"]);
    });

    test("a running Postgres of a different data root stops the gate before the provider login", async () => {
        const mounts = JSON.stringify([{ Type: "bind", Source: "/old/inflexa/postgres-dev", Destination: "/var/lib/postgresql" }]);
        recordSteps({ composeUpFails: false, postgres: `true ${mounts}\n` });

        const ready = await ensureProxyReady(container.runtimes.docker, "cliproxy", { ...DEFAULT_PROXY_READY_OPTS, interactiveLogin: false });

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

        const ready = await ensureProxyReady(container.runtimes.docker, "direct", { ...DEFAULT_PROXY_READY_OPTS, interactiveLogin: false, onPullProgress });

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
        const message = describeLoginFailure("OpenAI", 125, output, 1455);
        expect(message).toContain("OpenAI login failed (exit code 125).");
        expect(message).toContain("The callback port 1455 is in use on this machine.");
        expect(message).toContain("port is already allocated");
    });

    test("each other failure prints the tail of the output, and names no port", () => {
        const output = Array.from({ length: 60 }, (_, i) => `line ${i}`);
        const message = describeLoginFailure("Claude", 1, output, 54545);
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

        await awaitOk(selectEngine(container.runtimes.podman, () => null));

        expect(readConfig().runtime).toBe("podman");
        expect(probed).toEqual(["podman"]);
    });

    test("a refusal that starts during the last probe stops the write: the step is refused with its message, and the config is not written", async () => {
        let refusal: string | null = null;
        spies.push(
            spyOn(container, "ensureReady").mockImplementation(() => Promise.resolve(ok(undefined))),
            spyOn(container, "resolveSandboxExecutor").mockImplementation(() => {
                refusal = "A setup run writes the settings.";
                return Promise.resolve(ok(VM_EXECUTOR));
            }),
        );

        expect((await selectEngine(container.runtimes.podman, () => refusal))._unsafeUnwrapErr()).toEqual({
            type: "refused",
            message: "A setup run writes the settings.",
        });
        expect(existsSync(env.configPath)).toBe(false);
    });

    test.each([["not_installed"], ["not_running"], ["denied"]] as const)(
        "an engine that does not answer (%s) is refused with that reason and its message, with no fallback, and the config is not written",
        async (reason) => {
            spies.push(
                spyOn(container, "ensureReady").mockImplementation((rt) =>
                    Promise.resolve(rt.id === "podman" ? ok(undefined) : err(new container.EngineNotReadyError(`Docker: ${reason}.`, reason))),
                ),
            );

            expect((await selectEngine(container.runtimes.docker, () => null))._unsafeUnwrapErr()).toEqual({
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

        await awaitOk(selectEngine(container.runtimes.docker, () => null));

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
                const written = answer("write");
                if (written.isOk()) writeFileSync(env.composeFilePath, `name: ${env.stackName}\nservices: {}\n`);
                return written;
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

    /** The folder of the markers of Postgres runs that did not finish. */
    const pendingPath = (): string => env.postgresPendingDir;

    beforeEach(() => {
        calls = [];
        steps = [];
        assertTestSandbox(env.composeFilePath);
        mkdirSync(dirname(env.composeFilePath), { recursive: true });
        rmSync(env.composeFilePath, { force: true });
        rmSync(pendingPath(), { force: true, recursive: true });
    });
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
        rmSync(env.composeFilePath, { force: true });
        rmSync(pendingPath(), { force: true, recursive: true });
    });

    test.each([
        ["images", "pull missing"],
        ["containers", "up"],
        ["database", "database"],
    ] as const)("a run that fails at `%s` leaves the compose file, and the Postgres setup is not finished", async (_step, call) => {
        stack({ call, message: `the ${call} broke` });

        expect((await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts())).isErr()).toBe(true);

        expect(existsSync(env.composeFilePath)).toBe(true);
        expect(postgresSetupFinished()).toBe(false);
    });

    test("a run that succeeds after a failed run finishes the Postgres setup", async () => {
        stack({ call: "up", message: "the up broke" });
        expect((await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts())).isErr()).toBe(true);
        for (const spy of spies.splice(0)) spy.mockRestore();
        stack();

        await awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()));

        expect(postgresSetupFinished()).toBe(true);
    });

    test("`start: false` finishes the Postgres setup after the compose file, as `--no-start` does", async () => {
        stack();
        await awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts({ start: false })));
        expect(postgresSetupFinished()).toBe(true);
    });

    test("a run that ends after a later run started keeps the marker of the later run", async () => {
        stack();
        const heldUp = Promise.withResolvers<undefined>();
        let pulls = 0;
        spies.push(
            spyOn(compose, "composeUp").mockImplementation(() => heldUp.promise.then(() => ok(undefined))),
            spyOn(compose, "composePullIfMissing").mockImplementation(() => {
                pulls += 1;
                return Promise.resolve(pulls === 1 ? ok(undefined) : err({ type: "container_start_failed", message: "the second pull broke" }));
            }),
        );

        const first = awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()));
        const second = await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts());
        expect(second._unsafeUnwrapErr()).toEqual({ step: "images", message: "the second pull broke", reason: null });
        heldUp.resolve(undefined);
        await first;

        expect(postgresSetupFinished()).toBe(false);
    });

    test("a run that ends after a later run succeeded also succeeds, and the setup is finished", async () => {
        stack();
        const heldUp = Promise.withResolvers<undefined>();
        let ups = 0;
        spies.push(
            spyOn(compose, "composeUp").mockImplementation(() => {
                ups += 1;
                return ups === 1 ? heldUp.promise.then(() => ok(undefined)) : Promise.resolve(ok(undefined));
            }),
        );

        const first = awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()));
        await awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()));
        heldUp.resolve(undefined);
        await first;

        expect(postgresSetupFinished()).toBe(true);
    });

    test("a marker that cannot be written fails the step `compose_file`, and writes no compose file", async () => {
        stack();
        // A file in place of the marker folder: the folder cannot be made.
        writeFileSync(pendingPath(), "");

        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();

        expect(fault.step).toBe("compose_file");
        expect(fault.message).toStartWith(`Could not write ${join(pendingPath(), "")}`);
        expect(calls).toEqual(["available"]);
        expect(existsSync(env.composeFilePath)).toBe(false);
    });

    test("a marker that cannot be removed fails the last step, and the setup stays not finished", async () => {
        stack();
        spies.push(
            spyOn(compose, "composeUp").mockImplementation(() => {
                // A folder in place of the marker of the run: its removal at the end of the run fails.
                const marker = join(pendingPath(), present(readdirSync(pendingPath())[0]));
                rmSync(marker);
                mkdirSync(join(marker, "child"), { recursive: true });
                return Promise.resolve(ok(undefined));
            }),
        );

        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();

        expect(fault.step).toBe("database");
        expect(fault.message).toStartWith(`Could not remove the markers in ${pendingPath()}: `);
        expect(postgresSetupFinished()).toBe(false);
    });

    test("a compose file of a different stack fails the step `compose_file` with the refusal, and writes no marker", async () => {
        stack();
        writeFileSync(env.composeFilePath, "name: other-stack\nservices: {}\n");

        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();

        expect(fault).toEqual({ step: "compose_file", message: present(compose.composeFileConflict()), reason: null });
        expect(fault.message).toContain('belongs to the stack "other-stack"');
        expect(existsSync(pendingPath())).toBe(false);
        expect(calls).toEqual(["available"]);
    });

    test("a compose file with no marker is a finished Postgres setup, and no compose file is not", () => {
        expect(postgresSetupFinished()).toBe(false);
        writeFileSync(env.composeFilePath, "services: {}\n");
        expect(postgresSetupFinished()).toBe(true);
        mkdirSync(pendingPath());
        expect(postgresSetupFinished()).toBe(true);
    });

    test("a file that no run wrote is not a marker: the setup is finished, and a run keeps the file", async () => {
        stack();
        mkdirSync(pendingPath());
        writeFileSync(join(pendingPath(), ".DS_Store"), "");

        await awaitOk(provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()));

        expect(postgresSetupFinished()).toBe(true);
        expect(readdirSync(pendingPath())).toEqual([".DS_Store"]);
    });

    test("a marker folder that does not read keeps the Postgres setup not finished", () => {
        writeFileSync(env.composeFilePath, "services: {}\n");
        writeFileSync(pendingPath(), "");
        expect(postgresSetupFinished()).toBe(false);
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
        expect(fault).toEqual({ step: "images", message: "the registry refused the pull", reason: null });
        expect(calls).toEqual(["available", "write 6000 cliproxy", "pull all"]);
    });

    test("no compose command fails the step `compose_file` with the remedy, and writes no compose file", async () => {
        stack(null, false);
        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();
        expect(fault).toEqual({ step: "compose_file", message: compose.composeMissingMessage(container.runtimes.docker), reason: null });
        expect(calls).toEqual(["available"]);
    });

    test.each([
        ["Docker", "Error response from daemon: driver failed programming external connectivity: Bind for 127.0.0.1:6000 failed: port is already allocated"],
        ["Docker 28", "Error response from daemon: failed to bind host port for 127.0.0.1:6000:172.18.0.2:5432/tcp: address already in use"],
        ["Podman rootlessport", "Error: rootlessport listen tcp 127.0.0.1:6000: bind: address already in use"],
        [
            "Podman pasta",
            "Error: pasta failed with exit code 1: Failed to bind port 6000 (Address already in use) for option '-t 127.0.0.1/6000-6000:5432-5432'",
        ],
    ])("scenario: a different program holds the Postgres port (%s) — the step `containers` gives port_in_use with the port", async (_, refused) => {
        stack({ call: "up", message: refused });
        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();
        expect(fault).toEqual({ step: "containers", message: refused, reason: { type: "port_in_use", port: 6000 } });
    });

    test.each([
        ["the proxy port", "up", "Bind for 127.0.0.1:8318 failed: port is already allocated"],
        ["a port that starts with the Postgres port", "up", "Bind for 127.0.0.1:60001 failed: port is already allocated"],
        [
            "the Postgres port as the port of a different container",
            "up",
            "failed to bind host port for 127.0.0.1:28438:172.18.0.3:6000/tcp: address already in use",
        ],
        ["the Postgres port in a different step", "pull missing", "Bind for 127.0.0.1:6000 failed: port is already allocated"],
    ] as const)("a held port gives no reason for %s", async (_, call, refused) => {
        stack({ call, message: refused });
        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();
        expect(fault.reason).toBeNull();
    });

    test.each([
        ["write", "compose_file", ["compose_file"]],
        ["pull missing", "images", ["compose_file", "images"]],
        ["up", "containers", ["compose_file", "images", "containers"]],
        ["database", "database", ["compose_file", "images", "containers", "database"]],
    ] as const)("a fault of `%s` fails the step `%s` with its message, and runs no later step", async (call, step, started) => {
        stack({ call, message: `the ${call} broke` });
        const fault = (await provisionPostgresStack(container.runtimes.docker, "cliproxy", CONN, stackOpts()))._unsafeUnwrapErr();
        expect(fault).toEqual({ step, message: `the ${call} broke`, reason: null });
        expect(steps).toEqual([...started]);
    });
});
