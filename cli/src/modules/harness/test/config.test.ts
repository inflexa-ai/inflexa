import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { readFileSync } from "node:fs";
import { z } from "zod";

import { env } from "../../../lib/env.ts";
import { readConfig, writeConfig } from "../../../lib/config.ts";
import { unknownRecordSchema } from "../../../lib/json_record.ts";
import { clearEnvVars } from "../../../test_support/env_vars.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import {
    agentsWithNoChoice,
    clampPolicyToEngine,
    DEFAULT_AGENT_EFFORTS,
    endpointRoot,
    pickRequestBounds,
    resolveAgentEfforts,
    resolveHarnessConfig,
    resolveKnowledgeConfig,
    resolveModelConnection,
    sameDirectEndpoint,
    savedModelChoice,
    writeAgentModel,
    writeAgentSelection,
} from "../config.ts";
import { parsedJson } from "../../../test_support/json.ts";

// Drives resolveModelConnection through the real readConfig() surface against the sandboxed
// env.configPath (set by the test preload), exercising the fail-closed + protocol-implication paths
// exactly as boot does. Every test writes or deletes env.configPath, so guard once, first, in the
// hooks: at the monorepo root that path is the developer's REAL config.json (data-loss guard —
// test_support/sandbox.ts).
beforeEach(() => {
    assertTestSandbox(env.configPath);
});

afterEach(() => {
    assertTestSandbox(env.configPath);
    rmSync(env.configPath, { force: true });
});

// telemetry is a required config field, so a well-formed file must carry it; the `models` block is
// what these tests vary.
function writeConfigWithModels(models: unknown): void {
    mkdirSync(dirname(env.configPath), { recursive: true });
    writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models }));
}

const onDiskConfigSchema = z.looseObject({
    telemetry: z.boolean().optional(),
    models: unknownRecordSchema.optional(),
});

/** The config file as written to disk, read back without the config reader, thus the test sees the exact bytes. */
function readOnDiskConfig(): z.infer<typeof onDiskConfigSchema> {
    return parsedJson(readFileSync(env.configPath, "utf8"), onDiskConfigSchema);
}

function readModelsBlock(): Record<string, unknown> {
    return readOnDiskConfig().models ?? {};
}

describe("resolveHarnessConfig — retired ephemeral resources", () => {
    test("a stale resourceLimits.ephemeral field has no runtime effect", () => {
        expect(
            writeConfig({
                ...readConfig(),
                harness: {
                    resourceLimits: {
                        maxCpu: 2,
                        maxMemoryGb: 4,
                        budget: { cpu: 2, memoryGb: 4 },
                        ephemeral: { cpu: 99, memoryGb: 99 },
                    },
                },
            }).isOk(),
        ).toBe(true);

        expect(resolveHarnessConfig().resourcePolicy).toEqual({
            perStep: { maxCpu: 2, maxMemoryGb: 4, maxGpuCount: 0 },
            budget: { cpu: 2, memoryGb: 4 },
        });
    });
});

describe("resolveModelConnection — defaults", () => {
    test("an absent models block resolves to cliproxy mode with provider anthropic and no agent overrides (today's behavior)", () => {
        writeConfigWithModels(undefined);
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a models block with no connection keeps the default connection (forward-compatible with agents-only blocks)", () => {
        writeConfigWithModels({});
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a cliproxy connection with no provider defaults the provider to anthropic", () => {
        writeConfigWithModels({ connection: { mode: "cliproxy" } });
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a cliproxy connection records the configured provider slug verbatim", () => {
        writeConfigWithModels({ connection: { mode: "cliproxy", provider: "openai" } });
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "openai",
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });
});

describe("resolveModelConnection — direct protocol implication", () => {
    test("provider anthropic with no explicit protocol implies the anthropic wire kind", () => {
        writeConfigWithModels({
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://gw.example/v1" },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://gw.example/v1",
            protocol: "anthropic",
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("any non-anthropic provider with no explicit protocol implies openai-compatible", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
            },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "direct",
            provider: "deepseek",
            baseURL: "https://api.deepseek.com/v1",
            protocol: "openai-compatible",
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("provider openai at the OpenAI API implies the Responses wire, and at a different host openai-compatible", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "openai",
                baseURL: "https://api.openai.com/v1",
            },
        });
        expect(resolveModelConnection()).toMatchObject({ mode: "direct", protocol: "openai" });

        writeConfigWithModels({
            connection: { mode: "direct", provider: "openai", baseURL: "https://gw.corp/v1" },
        });
        expect(resolveModelConnection()).toMatchObject({
            mode: "direct",
            protocol: "openai-compatible",
        });
    });

    test("the multipart tool content flag of a direct connection rides through", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "gateway",
                baseURL: "https://gw.corp/v1",
                supportsMultiPartToolContent: true,
            },
        });
        expect(resolveModelConnection()).toMatchObject({
            mode: "direct",
            protocol: "openai-compatible",
            supportsMultiPartToolContent: true,
        });
    });

    test("an explicit protocol overrides the provider implication (an anthropic-fronting gateway that speaks openai)", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://gw.example/v1",
                protocol: "openai-compatible",
            },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://gw.example/v1",
            protocol: "openai-compatible",
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });
});

describe("resolveModelConnection — agent overrides ride through", () => {
    test("a full agents map is carried verbatim onto the resolved connection", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic" },
            agents: {
                conversation: "claude-opus-4-8",
                sandbox: "claude-sonnet-4-5",
            },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            agents: {
                conversation: "claude-opus-4-8",
                sandbox: "claude-sonnet-4-5",
            },
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a partial agents map carries only the stated agent (the other falls through at boot)", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic" },
            agents: { sandbox: "claude-sonnet-4-5" },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            agents: { sandbox: "claude-sonnet-4-5" },
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("an agents-only block (no connection) resolves to the default connection carrying the overrides", () => {
        writeConfigWithModels({ agents: { conversation: "claude-opus-4-8" } });
        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            agents: { conversation: "claude-opus-4-8" },
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a direct connection carries its agent overrides beside the endpoint facts", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
            },
            agents: {
                conversation: "deepseek-chat",
                sandbox: "deepseek-reasoner",
            },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "direct",
            provider: "deepseek",
            baseURL: "https://api.deepseek.com/v1",
            protocol: "openai-compatible",
            agents: {
                conversation: "deepseek-chat",
                sandbox: "deepseek-reasoner",
            },
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a malformed agent value fails closed to the default connection, dropping the overrides, carrying a configError", () => {
        // A non-string agent id fails the whole `models` parse — the overrides cannot be trusted past a
        // parse failure, so they drop with the rest of the block and boot reports the precise field.
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic" },
            agents: { conversation: 123 },
        });
        const resolved = resolveModelConnection();
        expect(resolved).toMatchObject({ mode: "cliproxy", provider: "anthropic", agents: {} });
        expect(resolved.configError?.issues).toContain("models.agents.conversation");
    });
});

describe("resolveModelConnection — direct-mode auth (credential source) round-trip", () => {
    test("a valid env auth block rides through verbatim onto the resolved direct connection", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                auth: { kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" },
            },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "direct",
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            protocol: "anthropic",
            auth: { kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" },
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a valid command auth block carries format + ttlMs verbatim", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
                auth: {
                    kind: "command",
                    command: "mint-token --json",
                    scheme: "x-api-key",
                    format: "exec-credential",
                    ttlMs: 300000,
                },
            },
        });
        expect(resolveModelConnection()).toEqual({
            mode: "direct",
            provider: "deepseek",
            baseURL: "https://api.deepseek.com/v1",
            protocol: "openai-compatible",
            auth: {
                kind: "command",
                command: "mint-token --json",
                scheme: "x-api-key",
                format: "exec-credential",
                ttlMs: 300000,
            },
            agents: {},
            requestTimeoutMs: 20 * 60_000,
        });
    });

    test("a direct connection with no auth block resolves without an auth field (env-key path)", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
            },
        });
        const resolved = resolveModelConnection();
        expect(resolved).not.toHaveProperty("auth");
    });

    test("a direct connection that sets each optional field carries each key with its value", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
                auth: { kind: "env", var: "DEEPSEEK_TOKEN", scheme: "bearer" },
                contextWindow: 64_000,
                supportsMultiPartToolContent: false,
            },
        });
        const resolved = resolveModelConnection();

        for (const key of ["auth", "contextWindow", "supportsMultiPartToolContent"]) {
            expect(Object.hasOwn(resolved, key)).toBe(true);
        }
        expect(resolved).toMatchObject({
            auth: { kind: "env", var: "DEEPSEEK_TOKEN", scheme: "bearer" },
            contextWindow: 64_000,
            supportsMultiPartToolContent: false,
        });
    });

    test("a direct connection that sets none of the optional fields carries none of the keys", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
            },
        });
        const resolved = resolveModelConnection();

        for (const key of ["auth", "contextWindow", "supportsMultiPartToolContent"]) {
            expect(Object.hasOwn(resolved, key)).toBe(false);
        }
    });

    test("an invalid auth scheme fails the whole models parse closed, naming the offending field", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                auth: { kind: "env", var: "X", scheme: "basic" },
            },
        });
        const resolved = resolveModelConnection();
        expect(resolved).toMatchObject({ mode: "cliproxy", provider: "anthropic", agents: {} });
        expect(resolved.configError?.issues).toContain("models.connection");
    });

    test("an unknown auth kind fails closed with a config error", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                auth: { kind: "aws-sso", scheme: "bearer" },
            },
        });
        expect(resolveModelConnection().configError).toBeDefined();
    });

    test("a command auth block missing its command fails closed", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "openai",
                baseURL: "https://api.openai.com/v1",
                auth: { kind: "command", scheme: "bearer" },
            },
        });
        expect(resolveModelConnection().configError).toBeDefined();
    });
});

describe("resolveModelConnection — fail closed", () => {
    test("a direct block missing baseURL fails closed to the default connection, carrying a configError", () => {
        writeConfigWithModels({ connection: { mode: "direct", provider: "openai" } });
        const resolved = resolveModelConnection();
        expect(resolved.mode).toBe("cliproxy");
        expect(resolved.provider).toBe("anthropic");
        expect(resolved.configError?.issues).toContain("models.connection");
    });

    test("an unknown mode fails closed to the default connection, carrying a configError", () => {
        writeConfigWithModels({ connection: { mode: "carrier-pigeon", provider: "openai" } });
        const resolved = resolveModelConnection();
        expect(resolved).toMatchObject({ mode: "cliproxy", provider: "anthropic" });
        expect(resolved.configError).toBeDefined();
    });
});

// The request timeout and the retry count: both are optional integer fields on both connection arms, and
// boot carries the resolved values into the harness provider config. requestTimeoutMs is a positive
// integer. maxRetries is a non-negative integer, so zero is a valid no-retries setting. A valid value
// rides through, an absent value is omitted, and an out-of-range or non-integer value fails the models
// parse closed (the same fail-closed pattern as a malformed connection above).
// The fallback of the Anthropic API is on in the harness by default. The connection carries only an explicit
// value, thus a person turns it off by editing the config, and setup never writes it.
describe("resolveModelConnection — the Anthropic fallback", () => {
    test("an explicit off rides onto each arm", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic", fallbacks: "off" },
        });
        const cliproxy = resolveModelConnection();
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://models.local",
                fallbacks: "off",
            },
        });
        const direct = resolveModelConnection();

        for (const resolved of [cliproxy, direct]) {
            expect(resolved.fallbacks).toBe("off");
            expect(resolved.configError).toBeUndefined();
        }
    });

    test("an absent value leaves no key, thus the harness keeps its default", () => {
        writeConfigWithModels({ connection: { mode: "cliproxy", provider: "anthropic" } });

        expect(Object.hasOwn(resolveModelConnection(), "fallbacks")).toBe(false);
    });

    test("an unknown value fails the models parse closed", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic", fallbacks: "on" },
        });

        expect(resolveModelConnection().configError?.issues).toContain("fallbacks");
    });
});

describe("resolveModelConnection — request timeout and retry count", () => {
    test("a valid requestTimeoutMs and maxRetries ride onto a direct connection", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
                requestTimeoutMs: 1_800_000,
                maxRetries: 3,
            },
        });
        const resolved = resolveModelConnection();
        expect(resolved).toMatchObject({
            mode: "direct",
            requestTimeoutMs: 1_800_000,
            maxRetries: 3,
        });
        expect(resolved.configError).toBeUndefined();
    });

    test("a valid requestTimeoutMs rides onto a cliproxy connection", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic", requestTimeoutMs: 1_800_000 },
        });
        const resolved = resolveModelConnection();
        expect(resolved).toMatchObject({ mode: "cliproxy", requestTimeoutMs: 1_800_000 });
        expect(resolved.maxRetries).toBeUndefined();
        expect(resolved.configError).toBeUndefined();
    });

    test("an absent requestTimeoutMs resolves to the 20-minute default and an absent maxRetries stays unset", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
            },
        });
        const resolved = resolveModelConnection();
        expect(resolved.requestTimeoutMs).toBe(20 * 60_000);
        expect(resolved.maxRetries).toBeUndefined();
        expect(resolved.configError).toBeUndefined();
    });

    test("a set requestTimeoutMs and maxRetries are keys of each arm, and a zero maxRetries stays a key", () => {
        writeConfigWithModels({
            connection: {
                mode: "cliproxy",
                provider: "anthropic",
                requestTimeoutMs: 1_800_000,
                maxRetries: 0,
            },
        });
        const cliproxy = resolveModelConnection();
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
                requestTimeoutMs: 1_800_000,
                maxRetries: 0,
            },
        });
        const direct = resolveModelConnection();

        for (const resolved of [cliproxy, direct]) {
            expect(Object.hasOwn(resolved, "requestTimeoutMs")).toBe(true);
            expect(resolved.requestTimeoutMs).toBe(1_800_000);
            expect(Object.hasOwn(resolved, "maxRetries")).toBe(true);
            expect(resolved.maxRetries).toBe(0);
        }
    });

    test("an absent requestTimeoutMs uses the default on both arms and an absent maxRetries leaves no key", () => {
        writeConfigWithModels({ connection: { mode: "cliproxy", provider: "anthropic" } });
        const cliproxy = resolveModelConnection();
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
            },
        });
        const direct = resolveModelConnection();

        for (const resolved of [cliproxy, direct]) {
            expect(resolved.requestTimeoutMs).toBe(20 * 60_000);
            expect(Object.hasOwn(resolved, "maxRetries")).toBe(false);
        }
    });

    test("pickRequestBounds defaults requestTimeoutMs and keeps maxRetries only when set", () => {
        const none = pickRequestBounds({});
        const both = pickRequestBounds({ requestTimeoutMs: 5, maxRetries: 0 });

        expect(none.requestTimeoutMs).toBe(20 * 60_000);
        expect(Object.hasOwn(none, "maxRetries")).toBe(false);
        expect(Object.hasOwn(both, "requestTimeoutMs")).toBe(true);
        expect(Object.hasOwn(both, "maxRetries")).toBe(true);
        expect(both).toEqual({ requestTimeoutMs: 5, maxRetries: 0 });
    });

    test("a zero requestTimeoutMs fails closed to the default connection, carrying a configError", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic", requestTimeoutMs: 0 },
        });
        const resolved = resolveModelConnection();
        expect(resolved).toMatchObject({ mode: "cliproxy", provider: "anthropic" });
        expect(resolved.configError?.issues).toContain("models.connection");
    });

    test("a zero maxRetries parses and rides onto the connection as a no-retries setting", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic", maxRetries: 0 },
        });
        const resolved = resolveModelConnection();
        expect(resolved).toMatchObject({ mode: "cliproxy", provider: "anthropic", maxRetries: 0 });
        expect(resolved.configError).toBeUndefined();
    });

    test("a negative maxRetries fails closed, carrying a configError", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic", maxRetries: -1 },
        });
        expect(resolveModelConnection().configError).toBeDefined();
    });

    test("a non-integer requestTimeoutMs fails closed, carrying a configError", () => {
        writeConfigWithModels({
            connection: {
                mode: "direct",
                provider: "deepseek",
                baseURL: "https://api.deepseek.com/v1",
                requestTimeoutMs: 1.5,
            },
        });
        expect(resolveModelConnection().configError).toBeDefined();
    });
});

// The write side of the agent-model config surface: the palette pick persists
// immediately, spread-preserving. Read back through the real config file so the test asserts the exact
// on-disk shape resolveModelConnection then consumes.
describe("writeAgentModel — persists models.agents spread-preserving", () => {
    test("writes the agent's model into models.agents and round-trips through resolveModelConnection", () => {
        writeConfigWithModels(undefined); // a config with no models block at all
        expect(writeAgentModel("sandbox", "claude-sonnet-4-5").isOk()).toBe(true);
        expect(readModelsBlock()).toEqual({ agents: { sandbox: "claude-sonnet-4-5" } });
        expect(resolveModelConnection().agents).toEqual({ sandbox: "claude-sonnet-4-5" });
    });

    test("keeps the connection block and the OTHER agent when rewriting one agent", () => {
        writeConfigWithModels({
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://gw.example" },
            agents: { conversation: "claude-opus-4-8" },
        });
        expect(writeAgentModel("sandbox", "claude-haiku-4-5").isOk()).toBe(true);
        expect(readModelsBlock()).toEqual({
            connection: { mode: "direct", provider: "anthropic", baseURL: "https://gw.example" },
            agents: { conversation: "claude-opus-4-8", sandbox: "claude-haiku-4-5" },
        });
    });

    test("overwrites an existing entry for the same agent", () => {
        writeConfigWithModels({ agents: { conversation: "claude-opus-4-8" } });
        expect(writeAgentModel("conversation", "claude-sonnet-4-5").isOk()).toBe(true);
        expect(readModelsBlock()).toEqual({ agents: { conversation: "claude-sonnet-4-5" } });
    });

    test.each([
        ["a models block that is not an object", "oops", { agents: { conversation: "claude-opus-4-8" } }],
        ["an agents block that is not an object", { agents: ["oops"] }, { agents: { conversation: "claude-opus-4-8" } }],
        [
            "an agents block that is null",
            { connection: { mode: "cliproxy" }, agents: null },
            { connection: { mode: "cliproxy" }, agents: { conversation: "claude-opus-4-8" } },
        ],
    ])("starts that block clean for %s", (_label, models, expected) => {
        writeConfigWithModels(models);
        expect(writeAgentModel("conversation", "claude-opus-4-8").isOk()).toBe(true);
        expect(readModelsBlock()).toEqual(expected);
    });

    test("preserves unrelated top-level config keys (telemetry)", () => {
        writeConfigWithModels(undefined);
        expect(writeAgentModel("conversation", "claude-opus-4-8").isOk()).toBe(true);
        expect(readOnDiskConfig().telemetry).toBe(false);
    });
});

// The effort half of the per-agent selection: an absent role takes its default, and the palette pick
// persists spread-preserving beside `models.agents`.
describe("resolveAgentEfforts — defaults and overrides", () => {
    test("no models block gives the defaults: the conversation agent deeper than sandbox", () => {
        writeConfigWithModels(undefined);
        expect(resolveAgentEfforts()).toEqual({
            conversation: "high",
            sandbox: "medium",
            observer: "low",
        });
        expect(resolveAgentEfforts()).toEqual({ ...DEFAULT_AGENT_EFFORTS });
    });

    test("a configured effort overrides its role only", () => {
        writeConfigWithModels({ efforts: { sandbox: "xhigh" } });
        expect(resolveAgentEfforts()).toEqual({
            conversation: "high",
            sandbox: "xhigh",
            observer: "low",
        });
    });

    test("a malformed models block gives the defaults", () => {
        writeConfigWithModels({ efforts: { sandbox: "max" } });
        expect(resolveAgentEfforts()).toEqual({ ...DEFAULT_AGENT_EFFORTS });
    });
});

describe("a config file with a role that does not exist", () => {
    test("scenario: a file with a `utility` key still loads — each role keeps its selection, and the key gives no role", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic", maxRetries: 4 },
            agents: { conversation: "claude-opus-5-5", sandbox: "claude-sonnet-5-5", utility: "claude-haiku-5-5" },
            efforts: { sandbox: "low", utility: "high" },
        });

        expect(resolveModelConnection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            maxRetries: 4,
            requestTimeoutMs: 20 * 60_000,
            agents: { conversation: "claude-opus-5-5", sandbox: "claude-sonnet-5-5" },
        });
        expect(resolveAgentEfforts()).toEqual({ conversation: "high", sandbox: "low", observer: "low" });
    });
});

describe("savedModelChoice — the one rule of the gate, the boot, and the agent view", () => {
    test.each([
        ["no choice", "cliproxy", {}, null, undefined, ["conversation", "sandbox"]],
        ["a model of the agent wins over `harness.model`", "cliproxy", { conversation: "own" }, "old", "own", []],
        ["scenario: one `harness.model` serves each role", "cliproxy", {}, "old", "old", []],
        ["Auto wins over `harness.model`", "cliproxy", { conversation: null }, "old", null, []],
        ["Auto under a direct connection is no choice", "direct", { conversation: null, sandbox: "own" }, null, undefined, ["conversation", "observer"]],
        ["Auto under a direct connection falls to `harness.model`", "direct", { conversation: null }, "old", "old", []],
    ] as const)("%s", (_name, mode, agents, harnessModel, conversation, withNone) => {
        expect(savedModelChoice({ mode, agents, provider: "anthropic" }, harnessModel, "conversation")).toBe(conversation);
        expect(agentsWithNoChoice({ mode, agents, provider: "anthropic" }, harnessModel)).toEqual([...withNone]);
    });

    test.each([
        ["scenario: an observer with no choice runs Haiku", "cliproxy", "anthropic", {}, "claude-haiku-5-5"],
        ["Auto of the observer is the small model of the provider", "cliproxy", "anthropic", { observer: null }, "claude-haiku-5-5"],
        ["scenario: direct mode gives the observer the chat model", "direct", "anthropic", { conversation: "claude-sonnet-5" }, "claude-sonnet-5"],
        ["the direct fallback takes `harness.model` through the chat agent", "direct", "anthropic", {}, "claude-old"],
        ["scenario: direct mode takes a small model that the person sets", "direct", "anthropic", { observer: "claude-haiku-5-5" }, "claude-haiku-5-5"],
        ["a model of the observer wins over the small model", "cliproxy", "anthropic", { observer: "claude-haiku-4-5" }, "claude-haiku-4-5"],
        ["the small model of openai", "cliproxy", "openai", {}, "gpt-5-mini"],
        ["scenario: a provider with no small model falls back to the chat model", "direct", "qwen", { conversation: "q-1" }, "q-1"],
        ["the fallback takes `harness.model` through the chat agent", "direct", "qwen", {}, "claude-old"],
        ["the fallback takes Auto of the chat agent", "cliproxy", "qwen", { conversation: null }, null],
    ] as const)("%s", (_name, mode, provider, agents, observer) => {
        expect(savedModelChoice({ mode, agents, provider }, "claude-old", "observer")).toBe(observer);
        expect(agentsWithNoChoice({ mode, agents, provider }, "claude-old").includes("observer")).toBe(false);
    });

    test("Auto is `null` in config.json, and it keeps the choice of the other agent", () => {
        writeConfigWithModels({ agents: { conversation: "claude-opus-5-5" } });
        expect(writeAgentSelection("sandbox", { model: null, effort: "low" }).isOk()).toBe(true);
        expect(readModelsBlock()).toEqual({ agents: { conversation: "claude-opus-5-5", sandbox: null }, efforts: { sandbox: "low" } });
        expect(resolveModelConnection().agents).toEqual({ conversation: "claude-opus-5-5", sandbox: null });
    });
});

describe("writeAgentSelection — persists the model and the effort in one write, spread-preserving", () => {
    test("writes the agent's model and effort and round-trips through the resolvers", () => {
        writeConfigWithModels(undefined);
        expect(writeAgentSelection("sandbox", { model: "claude-haiku-4-5", effort: "low" }).isOk()).toBe(true);
        expect(readModelsBlock()).toEqual({
            agents: { sandbox: "claude-haiku-4-5" },
            efforts: { sandbox: "low" },
        });
        expect(resolveModelConnection().agents).toEqual({ sandbox: "claude-haiku-4-5" });
        expect(resolveAgentEfforts()).toEqual({
            conversation: "high",
            sandbox: "low",
            observer: "low",
        });
    });

    test("keeps the connection, the OTHER selections, and unrelated top-level keys", () => {
        writeConfigWithModels({
            connection: { mode: "cliproxy", provider: "anthropic" },
            agents: { conversation: "claude-opus-4-8" },
            efforts: { conversation: "xhigh", sandbox: "low" },
        });
        expect(writeAgentSelection("sandbox", { model: "claude-sonnet-4-5", effort: "high" }).isOk()).toBe(true);
        expect(readModelsBlock()).toEqual({
            connection: { mode: "cliproxy", provider: "anthropic" },
            agents: { conversation: "claude-opus-4-8", sandbox: "claude-sonnet-4-5" },
            efforts: { conversation: "xhigh", sandbox: "high" },
        });
        expect(readOnDiskConfig().telemetry).toBe(false);
    });
});

// The knowledge plane: the endpoint comes from the `knowledge` config block and the key from the
// environment only. An absent block is the default state of the open-source CLI and resolves to
// null, thus the boot binds no client. An endpoint without a key names the variable instead of a
// silent unauthenticated client.
describe("resolveKnowledgeConfig", () => {
    const KEY_VAR = "INFLEXA_KNOWLEDGE_API_KEY";
    let restoreKey = (): void => undefined;

    function writeConfigWithKnowledge(knowledge: unknown): void {
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, knowledge }));
    }

    // `Bun.env` is the sanctioned way for a test to set an ambient variable (see setup.test.ts); the
    // production reader stays `lib/env.ts`.
    beforeEach(() => {
        restoreKey = clearEnvVars(Bun.env, [KEY_VAR]);
    });
    afterEach(() => {
        restoreKey();
    });

    test("an absent block resolves to null, with or without a key in the environment", () => {
        writeConfigWithKnowledge(undefined);
        expect(resolveKnowledgeConfig()).toBeNull();
        Bun.env[KEY_VAR] = "k";
        expect(resolveKnowledgeConfig()).toBeNull();
    });

    test("an endpoint with the key in the environment resolves to a configured client", () => {
        writeConfigWithKnowledge({ baseUrl: "https://knowledge.example.test/" });
        Bun.env[KEY_VAR] = "secret";
        expect(resolveKnowledgeConfig()).toEqual({
            kind: "configured",
            baseUrl: "https://knowledge.example.test/",
            apiKey: "secret",
        });
    });

    test("an endpoint without the key resolves to missing_key, never to a keyless client", () => {
        writeConfigWithKnowledge({ baseUrl: "https://knowledge.example.test" });
        expect(resolveKnowledgeConfig()).toEqual({
            kind: "missing_key",
            baseUrl: "https://knowledge.example.test",
        });
    });

    test("a malformed block degrades to null instead of failing the whole config", () => {
        writeConfigWithKnowledge({ baseUrl: 42 });
        Bun.env[KEY_VAR] = "secret";
        expect(resolveKnowledgeConfig()).toBeNull();
        expect(readConfig().telemetry).toBe(false);
    });
});

describe("resolveHarnessConfig — an old config with bioKeys", () => {
    test("resolves with no config error, and the keys do not reach the resolved config", () => {
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, harness: { sandboxImage: "img:1", bioKeys: { drugbank: "secret" } } }));
        const resolved = resolveHarnessConfig();
        expect(resolved.configError).toBeUndefined();
        expect(resolved.sandboxImage).toBe("img:1");
        expect(JSON.stringify(resolved)).not.toContain("secret");
    });
});

describe("clampPolicyToEngine", () => {
    const policy = { perStep: { maxCpu: 8, maxMemoryGb: 32, maxGpuCount: 0 }, budget: { cpu: 8, memoryGb: 32 } };

    test("keeps 2 GB of the engine for Postgres, the proxy, SearXNG, and the daemon", () => {
        expect(clampPolicyToEngine(policy, { cpu: 4, memoryGb: 7 })).toEqual({
            perStep: { maxCpu: 4, maxMemoryGb: 5, maxGpuCount: 0 },
            budget: { cpu: 4, memoryGb: 5 },
        });
    });

    test("gives at least 1 GB to the sandboxes of a small engine", () => {
        expect(clampPolicyToEngine(policy, { cpu: 2, memoryGb: 2 }).budget).toEqual({ cpu: 2, memoryGb: 1 });
    });

    test("keeps the policy under an engine that is larger, and with no capacity", () => {
        expect(clampPolicyToEngine(policy, { cpu: 16, memoryGb: 64 })).toEqual(policy);
        expect(clampPolicyToEngine(policy, undefined)).toEqual(policy);
    });
});

describe("sameDirectEndpoint", () => {
    const GATEWAY = { provider: "anthropic", baseURL: "https://gw.example/v1" } as const;

    test.each([
        ["the same fields", GATEWAY],
        ["a trailing slash", { ...GATEWAY, baseURL: "https://gw.example/v1/" }],
        ["the implied protocol written out", { ...GATEWAY, protocol: "anthropic" }],
        ["a host in capitals", { ...GATEWAY, baseURL: "https://GW.Example/v1" }],
        ["the default port of https written out", { ...GATEWAY, baseURL: "https://gw.example:443/v1" }],
        ["a host in capitals, the default port, and a trailing slash", { ...GATEWAY, baseURL: "HTTPS://GW.EXAMPLE:443/v1/" }],
    ] as const)("%s names the same endpoint", (_name, other) => {
        expect(sameDirectEndpoint(GATEWAY, other)).toBe(true);
        expect(sameDirectEndpoint(other, GATEWAY)).toBe(true);
    });

    test("the default port of http written out names the same endpoint, and the port of https on http does not", () => {
        expect(sameDirectEndpoint({ provider: "corp", baseURL: "http://gw.corp/v1" }, { provider: "corp", baseURL: "http://gw.corp:80/v1" })).toBe(true);
        expect(sameDirectEndpoint({ provider: "corp", baseURL: "http://gw.corp/v1" }, { provider: "corp", baseURL: "http://gw.corp:443/v1" })).toBe(false);
    });

    test.each([
        ["a different port", { ...GATEWAY, baseURL: "https://gw.example:8443/v1" }],
        ["a different scheme", { ...GATEWAY, baseURL: "http://gw.example/v1" }],
        ["a path in capitals: the path of a URL keeps its case", { ...GATEWAY, baseURL: "https://gw.example/V1" }],
        ["a different path", { ...GATEWAY, baseURL: "https://gw.example/v2" }],
        ["a different provider", { ...GATEWAY, provider: "anthropic-gw" }],
        ["a protocol that is not the implied one", { ...GATEWAY, protocol: "openai-compatible" }],
    ] as const)("%s names a different endpoint", (_name, other) => {
        expect(sameDirectEndpoint(GATEWAY, other)).toBe(false);
        expect(sameDirectEndpoint(other, GATEWAY)).toBe(false);
    });

    test("a base URL that does not parse compares as text with no trailing slash", () => {
        expect(sameDirectEndpoint({ provider: "corp", baseURL: "gw.corp/v1" }, { provider: "corp", baseURL: "gw.corp/v1/" })).toBe(true);
        expect(sameDirectEndpoint({ provider: "corp", baseURL: "gw.corp/v1" }, { provider: "corp", baseURL: "GW.corp/v1" })).toBe(false);
    });
});

describe("endpointRoot — the form of a base URL that the setup route saves", () => {
    test.each([
        ["a host in capitals goes into lowercase", "https://GW.Example/v1", "https://gw.example/v1"],
        ["a trailing slash goes", "https://gw.example/v1/", "https://gw.example/v1"],
        ["each trailing slash goes", "https://gw.example/v1///", "https://gw.example/v1"],
        ["the slash of a root with no path goes", "https://gw.example/", "https://gw.example"],
        ["a text that is not a URL keeps its case, and its trailing slash goes", "GW.corp/v1//", "GW.corp/v1"],
        ["an empty text stays empty", "", ""],
    ])("%s", (_name, baseURL, root) => {
        expect(endpointRoot(baseURL)).toBe(root);
        // The route saves this form, and a reader compares it with endpointRoot again: a second pass changes nothing.
        expect(endpointRoot(root)).toBe(root);
    });
});
