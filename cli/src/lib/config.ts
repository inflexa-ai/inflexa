import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { Result, ok, err } from "neverthrow";
import { z } from "zod";

import { DEFAULT_THEME_ID, themeIds } from "./design_system.ts";
import { ContainerRuntimeError, ensureReady, firstReadyRuntime, runtimeIds, runtimes, type ContainerRuntime } from "./container.ts";
import { messageOf } from "./cause.ts";
import { browserEnvValue, env, isReservedPostgresPort, LOOPBACK_HOST, reservedPostgresPorts } from "./env.ts";
import { errnoCode, rmResult } from "./fs.ts";
import { getLogger } from "./log.ts";
import { unknownRecordSchema } from "./json_record.ts";
import { isLoopbackHost } from "./model_endpoint.ts";
import { trimTrailing } from "./text.ts";
import { isMember } from "./types.ts";
import { DEFAULT_DATABASE, DEFAULT_USER, FORMER_PASSWORD, type PostgresAddress, type PostgresConnection } from "../modules/infra/postgres_types.ts";

/** The attachments that a change adds to a built-in agent, or removes from it. */
const attachmentsChangeSchema = z.object({
    connectors: z.array(z.string()).optional(),
    mcp: z.array(z.string()).optional(),
    skills: z.array(z.string()).optional(),
});

/** The change of the user to one built-in agent: on or off, and the attachments added and removed. */
export const builtinAgentChangeSchema = z.object({
    enabled: z.boolean().optional(),
    add: attachmentsChangeSchema.optional(),
    remove: attachmentsChangeSchema.optional(),
});

/** The settings of one connector: an endpoint, and the credential name of each slot. Each agent chooses its connectors. */
export const connectorSettingsSchema = z.object({
    endpoint: z.string().optional(),
    credentials: z.record(z.string(), z.string()).optional(),
});

/**
 * Where the value of a named credential comes from: an environment variable, a helper command whose output is the
 * value, or a value that the user typed, which the macOS Keychain or a `0600` file keeps. The block never holds the
 * value itself.
 */
export const credentialSourceSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("env"), var: z.string().min(1) }),
    z.object({ kind: z.literal("stored") }),
    z.object({
        kind: z.literal("command"),
        command: z.string().min(1),
        format: z.enum(["raw", "exec-credential"]).optional(),
        ttlMs: z.number().int().positive().optional(),
    }),
]);

/** A credential source as the config holds it. */
export type CredentialSourceConfig = z.infer<typeof credentialSourceSchema>;

const mcpCommonFields = {
    /**
     * `always` sends each call of a tool of the server through the approval of the user. Only an agent that runs in a
     * chat turn can attach such a server, because no person answers in a run. Absent: `never`.
     */
    approval: z.enum(["always", "never"]).default("never"),
    /** A scriptable server also gives its tools to `run_script`. It needs `approval: "never"`. */
    scriptable: z.boolean().default(false),
    enabled: z.boolean().default(true),
    /** The entry of the MCP Registry that an install used. */
    registry: z.object({ name: z.string(), version: z.string() }).optional(),
};

/**
 * One MCP server. A `stdio` server is a local command. An `http` server is a URL, and it can sign in with OAuth. A
 * secret in `env` or `headers` is a `${cred:<name>}` reference, never a value.
 */
export const mcpServerEntrySchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("stdio"),
        command: z.string().min(1),
        args: z.array(z.string()).default([]),
        env: z.record(z.string(), z.string()).default({}),
        ...mcpCommonFields,
    }),
    z.object({
        type: z.literal("http"),
        url: z.string().min(1),
        headers: z.record(z.string(), z.string()).default({}),
        auth: z.literal("oauth").optional(),
        ...mcpCommonFields,
    }),
]);

/** An MCP server entry of the config. */
export type McpServerEntry = z.infer<typeof mcpServerEntrySchema>;

/** The values of the browser setting. `auto` launches a browser where the session can show one, and `never` launches none. */
export const BROWSER_MODES = ["auto", "never"] as const;

/** One value of the browser setting. */
export type BrowserMode = (typeof BROWSER_MODES)[number];

/**
 * The browser setting from its two sources: the variable `INFLEXA_BROWSER` wins over the config key `browser`,
 * and each falls back to `auto`. A variable that is not a mode (a typo, an empty value) is ignored, and the key
 * decides. Pure, so a test can give each source.
 */
export function browserModeOf(envValue: string | undefined, configValue: BrowserMode | undefined): BrowserMode {
    const fromEnv = envValue?.trim().toLowerCase();
    if (fromEnv !== undefined && isMember(BROWSER_MODES, fromEnv)) return fromEnv;
    return configValue ?? "auto";
}

/** The browser setting of this process, read at CALL time: a change of the config applies to the next open. */
export function browserMode(): BrowserMode {
    return browserModeOf(browserEnvValue(), readConfig().browser);
}

const configSchema = z.object({
    telemetry: z.boolean(),
    theme: z.enum(themeIds).catch(DEFAULT_THEME_ID).default(DEFAULT_THEME_ID),
    // Absent = never chosen: the first command that needs containers detects a
    // ready runtime (docker first) and pins it here (see ensureRuntime). A corrupt
    // value is treated as unset — re-detected at next need — rather than silently
    // coerced to docker, which would look like an explicit choice.
    runtime: z.enum(runtimeIds).optional().catch(undefined),
    // Whether inflexa launches a browser or a file manager. Absent = `auto`. An unknown value reads as unset,
    // so a typo never breaks config load. `INFLEXA_BROWSER` wins over it (see browserModeOf).
    browser: z.enum(BROWSER_MODES).optional().catch(undefined),
    // Optional keybinding overrides: command id (e.g. "app.command-palette") → key string
    // (e.g. "ctrl+p"). Resolved over defaults by the TUI keymap engine; unknown ids and
    // unparseable values are ignored, so a stray entry never breaks config load.
    keybinds: z.record(z.string(), z.string()).optional(),
    // How long (ms) a half-typed leader sequence stays pending before it is abandoned.
    leaderTimeout: z.number().int().positive().catch(2000).default(2000),
    // Declared so that a write keeps it: lib/env.ts reads it from the raw file (see `dataRoot` there).
    dataDir: z.string().optional().catch(undefined),
    // Postgres substrate for the embedded harness. Optional — every field falls back
    // per-field to the defaults in modules/infra/postgres_types.ts. Always provisions a local
    // container alongside the proxy (no external mode). The catch salvages a corrupt
    // `postgres` value to safe defaults; no `.default()` at this level — when the key is
    // absent entirely, readConfig yields postgres: undefined and resolvePostgresAddress
    // fills in the per-field defaults.
    postgres: z
        .object({
            host: z.string().optional(),
            port: z.number().int().positive().optional(),
            database: z.string().optional(),
            user: z.string().optional(),
            password: z.string().optional(),
        })
        .catch({})
        .optional(),
    // The embedded harness runtime's settings (data-profile runs). Declared as opaque `unknown` and
    // validated downstream in modules/harness/config.ts (`resolveHarnessConfig`), NOT shaped inline:
    //
    //   - There is no harness-package schema to import. The `harness.*` shape (model/
    //     sandboxImage/skillsDir) is THIS cli's user-facing config contract — the knobs the
    //     cli chooses to expose and map onto the harness's runtime deps — not something the harness
    //     package defines. `@inflexa-ai/harness` exports only `ResourceLimitsSchema`, for one sub-field.
    //   - The schema lives in the harness feature slice (modules/harness/config.ts), which owns this
    //     contract. lib/ (infra) must never import a module (see CLAUDE.md dependency rules), so this
    //     file cannot reference that schema — the value crosses the boundary opaque.
    //   - Inline validation here can't satisfy all three needs at once: a strict `z.object({...})` fails
    //     the WHOLE config parse on one bad harness field, dropping siblings (telemetry/theme/postgres)
    //     with it; a block-level `.catch({})` instead SILENTLY discards the harness key, surfacing e.g.
    //     a mistyped `skillsDir` as a misleading "embedding not configured". Deferring validation to the
    //     owner reports the exact offending field AND leaves siblings intact.
    //
    // `unknown` (never `any`) forces the owner to parse before use; and the key MUST be declared, because
    // zod strips unrecognized keys — without this line `readConfig().harness` would always be undefined.
    // The package-store knobs. Typed inline (unlike `harness`) because the CLI owns
    // this block whole and one field cannot fail siblings: `.catch` on the block
    // falls back to "no override", which is the safe default for a tuning knob.
    store: z
        .object({
            /** How many acquisition flights run at one time. */
            flightConcurrency: z.number().int().min(1).max(8).optional(),
        })
        .optional()
        .catch(undefined),
    // The downloads of the agents. `autoApproveHosts` adds hosts to the known hosts of the harness, which a download asks
    // nothing for. A malformed field degrades to unset.
    downloads: z
        .object({
            autoApproveHosts: z.array(z.string().min(1)).optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
    harness: z.unknown().optional(),
    // The model connection block — the user-owned chat backend (see {@link modelsConfigSchema}).
    // Declared `unknown` and validated downstream by `resolveModelConnection` (modules/harness/config.ts)
    // for the SAME reasons the `harness` key is: a strict inline schema would fail the WHOLE config
    // parse on one bad field (dropping telemetry/theme with it), while a block-level `.catch` would
    // SILENTLY discard a malformed block instead of reporting it. Deferring to the resolver names the
    // exact offending field, keeps siblings intact, and fails closed to the cliproxy/anthropic default.
    // The key MUST be declared (zod strips unrecognized keys), else `readConfig().models` is always
    // undefined. Unlike `harness` (whose schema can't live here — lib/ must not import a module), the
    // model connection is a cli-owned config concept, so its schema lives here beside this declaration.
    models: z.unknown().optional(),
    // Embedding backend selection — the ONE config surface for embeddings; the harness
    // runtime consumes it through `resolveEmbedder` (modules/embedding/resolve.ts).
    // `off` until the user runs `inflexa setup --embeddings`. `modelPath` is set when
    // `mode === "local"` (path to the GGUF). `api-key` mode connects DIRECTLY to an
    // OpenAI-compatible endpoint (never through the chat proxy, which serves no
    // embeddings route): `apiKey` is required; `baseURL`/`model`/`dimensions` default
    // to api.openai.com + text-embedding-3-small + 1536. `dimensions` must match what
    // `model` emits — it sizes each per-analysis vector index.
    //
    // Resilience is PER-FIELD (`.catch(undefined)` on each optional), never block-level:
    // a block-level `.catch({mode:"off"})` would let ONE malformed field (say a quoted
    // `dimensions`) silently reset the whole block, surfacing a hand-written `apiKey` as
    // a baffling "embeddings are not configured". A malformed field now degrades to
    // unset alone, keeping its siblings.
    //
    // An ABSENT/invalid `mode` is inferred from which backend fields the user filled in
    // (`apiKey` → `api-key`, `modelPath` → `local`) — a hand-edited config that supplies
    // a credential plainly intends the matching mode, and demanding a second field to
    // activate the first is a trap. An EXPLICIT `mode: "off"` still wins: it is a
    // deliberate switch-off, not an omission.
    // The knowledge plane — the remote service that grounds a plan in cited
    // rules and tested templates. The block names the endpoint only; the key
    // (the license) comes from `INFLEXA_KNOWLEDGE_API_KEY` in the environment and
    // is never persisted. Absent, the harness attaches no knowledge tool, which is
    // the default state of the open-source CLI. Per-field `.catch(undefined)`, as
    // the embedding block: a malformed field degrades to unset alone.
    knowledge: z
        .object({
            baseUrl: z.string().optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
    // The customization of the agents. `agents` holds the change of the user to each built-in agent, as a difference
    // from the release defaults, thus a release that changes a default still reaches the user. `mcp` and
    // `credentials` cross as `unknown` entries and the customization module validates each entry alone, thus one bad
    // entry is reported by name and never drops its siblings. None of these blocks holds a secret value: a
    // credential names an environment variable or a helper command.
    agents: z.record(z.string(), builtinAgentChangeSchema.catch({})).optional().catch(undefined),
    mcp: z.record(z.string(), z.unknown()).optional().catch(undefined),
    connectors: z.record(z.string(), connectorSettingsSchema.catch({})).optional().catch(undefined),
    credentials: z.record(z.string(), z.unknown()).optional().catch(undefined),
    // The agent that the user chose for each role that one agent fills, by id. The customization module checks each
    // role and each id, thus an unknown one is reported by name.
    roles: z.record(z.string(), z.string()).optional().catch(undefined),
    embedding: z
        .object({
            mode: z.enum(["local", "api-key", "off"]).optional().catch(undefined),
            modelPath: z.string().optional().catch(undefined),
            apiKey: z.string().optional().catch(undefined),
            baseURL: z.string().optional().catch(undefined),
            model: z.string().optional().catch(undefined),
            dimensions: z.number().int().positive().optional().catch(undefined),
        })
        .catch({})
        .default({})
        .transform((e) => ({
            ...e,
            mode: e.mode ?? (e.apiKey !== undefined ? ("api-key" as const) : e.modelPath !== undefined ? ("local" as const) : ("off" as const)),
        })),
});
export type Config = z.infer<typeof configSchema>;

/**
 * The `models.connection.auth` block — a refreshing credential source for a `direct` connection, in place of
 * the static env key. `env` names a variable holding a token (e.g. a short-lived `ANTHROPIC_AUTH_TOKEN`
 * bearer); `command` names a helper that mints one on demand (Claude Code `apiKeyHelper` parity), its stdout
 * a raw token (`format: "raw"`, default) or a Kubernetes `ExecCredential` JSON (`format: "exec-credential"`).
 * `stored` reads the key that a client gave to the server from the credential store (the macOS Keychain, else a
 * `0600` file). `scheme` is the wire header — `x-api-key` or `Authorization: Bearer`. Only the non-secret name/command/scheme
 * is persisted; the token is resolved at runtime by `createCredentialSource` (lib/credential.ts), never written
 * to config. Consumed as {@link ModelAuthConfig}.
 */
export const modelAuthSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("env"),
        var: z.string().min(1),
        scheme: z.enum(["x-api-key", "bearer"]),
    }),
    z.object({
        kind: z.literal("command"),
        command: z.string().min(1),
        scheme: z.enum(["x-api-key", "bearer"]),
        format: z.enum(["raw", "exec-credential"]).optional(),
        ttlMs: z.number().int().positive().optional(),
    }),
    z.object({
        kind: z.literal("stored"),
        scheme: z.enum(["x-api-key", "bearer"]),
    }),
]);

/** The resolved shape of a {@link modelAuthSchema} block — the declarative credential source (a name/command + scheme, never a token). */
export type ModelAuthConfig = z.infer<typeof modelAuthSchema>;

/** The wire protocol of a direct endpoint. */
export const wireProtocolSchema = z.enum(["anthropic", "openai", "openai-compatible"]);

/**
 * The `models.connection` union — the user-owned chat backend, mirroring the `embedding` block's
 * mode discrimination. `cliproxy` is the managed local proxy (today's default); `direct` is any
 * user-supplied Anthropic or OpenAI-compatible endpoint. `provider` is the vendor slug (an OPEN
 * vocabulary, e.g. `anthropic`/`openai`/`google`) — a configured FACT in both modes, never derived
 * from a model id. `protocol` selects the harness wire kind for direct endpoints; when absent it is
 * implied from the provider (see `resolveModelConnection`). A `direct` connection MAY carry an `auth`
 * block ({@link modelAuthSchema}) — a refreshing credential source that supersedes the static env key.
 * Validated by `resolveModelConnection` (modules/harness/config.ts), not inline, so a malformed block
 * reports a precise error and fails closed without dropping its config siblings.
 */
export const modelConnectionSchema = z.discriminatedUnion("mode", [
    z.object({
        mode: z.literal("cliproxy"),
        provider: z.string().optional(),
        // The per-attempt idle bound and the retry limit for the harness provider. requestTimeoutMs is a
        // positive integer. maxRetries is a non-negative integer, and zero means no retries. Boot carries
        // the two values into the provider config. An absent requestTimeoutMs uses the 20-minute default.
        requestTimeoutMs: z.number().int().positive().optional(),
        maxRetries: z.number().int().nonnegative().optional(),
        // The fallback of the Anthropic API for a request that its safety classifier declined. An absent value keeps the
        // harness default, which is on. "off" is for an Anthropic endpoint that rejects the parameter.
        fallbacks: z.enum(["default", "off"]).optional(),
    }),
    z.object({
        mode: z.literal("direct"),
        provider: z.string(),
        baseURL: z.string(),
        protocol: wireProtocolSchema.optional(),
        // An optional refreshing credential source, in place of the static env key (see {@link modelAuthSchema}).
        auth: modelAuthSchema.optional(),
        // The context window of the models of this endpoint, in tokens. It wins over the window that a probe reads,
        // because only the user knows a server limit such as the `num_ctx` of Ollama. A chat thread compacts at 80% of it.
        contextWindow: z.number().int().positive().optional(),
        // The endpoint takes a tool message whose content is a list of parts, thus a tool picture reaches the model.
        // Only an openai-compatible endpoint reads it, and only the user knows if the backend takes the parts.
        supportsMultiPartToolContent: z.boolean().optional(),
        // The per-attempt idle bound and the retry limit for the harness provider. requestTimeoutMs is a
        // positive integer. maxRetries is a non-negative integer, and zero means no retries. Boot carries
        // the two values into the provider config. An absent requestTimeoutMs uses the 20-minute default.
        requestTimeoutMs: z.number().int().positive().optional(),
        maxRetries: z.number().int().nonnegative().optional(),
        // The fallback of the Anthropic API for a request that its safety classifier declined. An absent value keeps the
        // harness default, which is on. "off" is for an Anthropic endpoint that rejects the parameter.
        fallbacks: z.enum(["default", "off"]).optional(),
    }),
]);

/**
 * The reasoning efforts a user can select for an agent, from the shallowest to the deepest. These are the
 * neutral names of the harness `ReasoningPolicy`, not the vendor names: the Anthropic provider sends
 * `xhigh` as `max` to a model that has no `xhigh`, thus `max` has no name of its own here.
 */
export const AGENT_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

const agentEffortSchema = z.enum(AGENT_EFFORTS);

/**
 * The top-level `models` block. `connection` selects the ONE shared chat backend; `agents` maps each
 * model role — `conversation` (the chat agent + its sub-agents), `sandbox`
 * (durable analysis workers), and `observer` (the observation log of a chat) — to the saved choice of the role: a
 * model id served by that connection, or `null` for Auto, the model that the proxy elects. An absent role has no choice.
 * The parse drops a key that names no role, thus a file with such a key still loads.
 * `connection` is a nested field (rather than a flat `modelConnection`
 * key) precisely so `agents` can live beside it. Both are optional: an `agents`-only block still
 * resolves to the default connection, and an absent `agents` map leaves each role with no choice. Per-agent model RESOLUTION
 * (`models.agents.<agent>` → `harness.model` → connection default) lives in `savedModelChoice`
 * + boot, not in the schema. `efforts` maps each role to its reasoning effort. An absent role takes
 * the default of `resolveAgentEfforts`.
 */
export const modelsConfigSchema = z.object({
    connection: modelConnectionSchema.optional(),
    agents: z
        .object({
            conversation: z.string().nullable().optional(),
            sandbox: z.string().nullable().optional(),
            observer: z.string().nullable().optional(),
        })
        .optional(),
    efforts: z
        .object({
            conversation: agentEffortSchema.optional(),
            sandbox: agentEffortSchema.optional(),
            observer: agentEffortSchema.optional(),
        })
        .optional(),
});

export type ConfigError = { type: "config_write_failed"; cause: unknown };

/** Why the config file that exists could not be read: the read failed, or the text is not a config. */
export type ConfigReadError = { type: "config_unreadable"; path: string; cause: unknown } | { type: "config_invalid"; path: string; detail: string };

/** The config with no file. Telemetry is off: consent is not granted. */
function defaultConfig(): Config {
    return {
        telemetry: false,
        theme: DEFAULT_THEME_ID,
        leaderTimeout: 2000,
        embedding: { mode: "off" },
    };
}

/**
 * The config file, or the defaults when there is no file. A file that exists but does not read or does not
 * parse is an error, never the defaults: the next write would replace the mode, the model pins, and the
 * Postgres password of the person with the defaults.
 */
export function readConfigResult(): Result<Config, ConfigReadError> {
    const path = env.configPath;
    let raw: string;
    try {
        raw = readFileSync(path, "utf8");
    } catch (cause) {
        return errnoCode(cause) === "ENOENT" ? ok(defaultConfig()) : err({ type: "config_unreadable", path, cause });
    }
    return JSON.parseResult(raw, configSchema).mapErr((e): ConfigReadError => ({
        type: "config_invalid",
        path,
        detail: e.type === "malformed" ? messageOf(e.cause) : z.prettifyError(e.error),
    }));
}

/** One message for a person, for each {@link ConfigReadError}. */
export function describeConfigReadError(e: ConfigReadError): string {
    const fix = "Correct the file, or move it away to start with the defaults.";
    switch (e.type) {
        case "config_unreadable":
            return `Could not read the config file ${e.path} (${messageOf(e.cause)}). ${fix}`;
        case "config_invalid":
            return `The config file ${e.path} is not a valid config:\n${e.detail}\n${fix}`;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled config read error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The config, or the defaults when the file is absent or does not read. The entry point refuses to start on a
 * file that does not read (`readConfigResult`), thus the defaults stand in for a bad file only when the file
 * breaks while a process runs. {@link writeConfig} refuses to write over such a file.
 */
export function readConfig(): Config {
    return readConfigResult().unwrapOr(defaultConfig());
}

/**
 * Resolve the configured container runtime to its descriptor, or `null` when the
 * user has never chosen one (commands that need a runtime go through
 * {@link ensureRuntime}, which detects and pins one). Lives here (not in
 * lib/container.ts) so the descriptor registry stays config-free and importable
 * by this module's zod enum without an import cycle.
 */
export function selectedRuntime(): ContainerRuntime | null {
    const id = readConfig().runtime;
    return id === undefined ? null : runtimes[id];
}

/**
 * Peel the wrappers zod stacks around a declaration — `.optional()`, `.catch()`, `.default()`, and the
 * pipe a `.transform()` builds — down to the `z.object` underneath, and yield its shape. `null` for
 * anything that declares no keys: a scalar, a `z.record` (its keys are user data, not declarations), and
 * the deliberately-opaque `z.unknown()` blocks (`harness`, `models`).
 *
 * A wrapper kind this ladder does not know degrades to `null` rather than to a wrong shape, so an
 * unrecognized declaration costs schema POSITION for that block, never determinism (see
 * {@link canonicalKeyOrder}, whose fallback is value-derived).
 */
function declaredShape(schema: z.core.$ZodType): Record<string, z.core.$ZodType> | null {
    let current: z.core.$ZodType = schema;
    // Terminates because each step strips exactly one wrapper off a finite declaration; the deepest
    // here is `embedding`'s `.catch().default().transform()`.
    for (;;) {
        if (current instanceof z.ZodObject) return current.shape;
        if (
            current instanceof z.ZodOptional ||
            current instanceof z.ZodNullable ||
            current instanceof z.ZodDefault ||
            current instanceof z.ZodCatch ||
            current instanceof z.ZodReadonly
        ) {
            current = current.unwrap();
            continue;
        }
        // `.transform()` produces a pipe; the INPUT side carries the declaration, the output side is
        // the transform itself and declares nothing.
        if (current instanceof z.ZodPipe) {
            current = current.in;
            continue;
        }
        return null;
    }
}

/**
 * Rebuild `value` with a canonical key order — every key `schema` declares first, in declaration order,
 * then every remaining key sorted lexicographically — recursing into nested objects and array elements.
 *
 * The point is that the emitted bytes must be a function of the config's VALUES alone. Callers build
 * configs by spreading (`{ ...readConfig(), runtime }`, setup's persist-only-explicit writers), so a
 * top-level key the parsed config lacked — `harness`, created by setup's resource step — is APPENDED by
 * the spread instead of landing in its schema position. Two runs that agree on every value would then
 * produce byte-different config.json purely from insertion order.
 *
 * Undeclared keys sort lexicographically rather than keeping insertion order, because insertion order is
 * exactly the input this function exists to eliminate. That covers `keybinds` (a record — its keys ARE
 * user data), and the `harness`/`models` blocks, which cross this schema as `unknown` by design: lib/
 * must not import the module that owns the harness contract, so there is no declared order here to
 * follow. Alphabetical is the only order derivable from the value itself.
 */
function canonicalKeyOrder(value: unknown, schema: z.core.$ZodType | null): unknown {
    // Array ORDER is data — only the elements' interior keys get reordered. No `configSchema` array holds
    // objects, so an element's own declaration is never reachable; its keys fall to the alphabetical rule.
    if (Array.isArray(value)) return value.map((item) => canonicalKeyOrder(item, null));
    const parsedRecord = unknownRecordSchema.safeParse(value);
    if (!parsedRecord.success) return value;
    const record = parsedRecord.data;

    const shape = schema === null ? null : declaredShape(schema);
    const declared = shape === null ? [] : Object.keys(shape);
    const declaredSet = new Set(declared);
    // Own keys only — `in` walks the prototype chain and would invent `toString` & friends.
    const own = Object.keys(record);
    const ownSet = new Set(own);
    const ordered = [...declared.filter((key) => ownSet.has(key)), ...own.filter((key) => !declaredSet.has(key)).sort()];

    const canonical: Record<string, unknown> = {};
    for (const key of ordered) canonical[key] = canonicalKeyOrder(record[key], shape?.[key] ?? null);
    return canonical;
}

/**
 * The config before a change that a caller writes back, or the write error. A read-modify-write caller uses this,
 * never {@link readConfig}: the defaults that `readConfig` gives for a file that does not read would replace the
 * settings of the person at the write.
 */
export function readConfigForWrite(): Result<Config, ConfigError> {
    return readConfigResult().mapErr((e): ConfigError => ({ type: "config_write_failed", cause: new Error(describeConfigReadError(e)) }));
}

/**
 * Persist the user config, serialized in a canonical key order derived from {@link configSchema} (see
 * {@link canonicalKeyOrder}) so that a config with the same values always produces the same bytes — the
 * property `inflexa setup --yes` idempotency rests on. Creates the parent directory if needed.
 *
 * The write is atomic: a temporary file in the same folder, an fsync, then a rename over the file. A crash or a
 * full disk in the middle leaves the old file or the new one, never a part that the next start refuses. Only the
 * owner can read it, whatever the mode of the old file was, because the config holds passwords and keys.
 */
export function writeConfig(config: Config): Result<void, ConfigError> {
    // `config` can hold the defaults that `readConfig` gave for a file that does not read. A write would then
    // replace the settings of the person, thus the write waits until the file reads again.
    const current = readConfigResult();
    if (current.isErr()) return err({ type: "config_write_failed", cause: new Error(describeConfigReadError(current.error)) });
    const path = env.configPath;
    const temporary = `${path}.${process.pid}.tmp`;
    const written = Result.fromThrowable(
        () => {
            mkdirSync(dirname(path), { recursive: true });
            // The mode applies only at the creation, and an earlier write that failed can leave the file with another one.
            const fd = openSync(temporary, "w", 0o600);
            fchmodSync(fd, 0o600);
            try {
                writeSync(fd, JSON.stringify(canonicalKeyOrder(config, configSchema), null, 4) + "\n");
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(temporary, path);
        },
        (cause): ConfigError => ({ type: "config_write_failed", cause }),
    )();
    // A failed write leaves the temporary file. Its removal can fail too, and then the next write replaces it.
    if (written.isErr()) {
        rmResult(temporary, "remove the temporary config file").match(
            () => undefined,
            () => undefined,
        );
    }
    return written;
}

/**
 * Peek the on-disk config for a `runtime` string that schema validation discarded.
 * `runtime: z.enum(...).catch(undefined)` silently drops an unrecognized persisted
 * value so corrupt config never blocks startup — but that hides a typo'd selection.
 * Returns the raw string ONLY when the persisted value is a string the enum rejected
 * (the exact case the pin notice must name); a valid id, a non-string, an absent key,
 * or an unreadable/unparseable file all yield `null` — there is nothing to name.
 *
 * Deliberately re-reads the file rather than threading the discarded value through
 * {@link readConfig}: this peek runs only in {@link ensureRuntime}'s pin path, so
 * passive config reads never pay for the extra parse.
 */
function discardedRuntimeValue(): string | null {
    try {
        const parsed = JSON.parseWith(readFileSync(env.configPath, "utf8"), unknownRecordSchema);
        if (parsed === null) return null;
        const raw = parsed.runtime;
        // Only a STRING the enum rejected is a discarded selection worth naming: a
        // valid id was never discarded, and a non-string was never a selection.
        if (typeof raw !== "string") return null;
        return isMember(runtimeIds, raw) ? null : raw;
    } catch {
        // Unreadable / unparseable raw config: no value to name, stay silent.
        return null;
    }
}

/** The way off a selected runtime that does not answer. Only `inflexa setup` moves a selection. */
export const SWITCH_RUNTIME_HINT = "  To switch container runtimes, run `inflexa setup`.";

/** What {@link resolveRuntime} found: the usable runtime, and whether it was detected because none was selected. */
type ResolvedRuntime = { runtime: ContainerRuntime; detected: boolean };

/**
 * Resolve the container runtime AND verify it is usable, with no write to config: a read for a passive
 * inspection, for example the sandbox readiness. {@link ensureRuntime} adds the pin.
 *
 * - An explicit selection is a hard gate: it is probed alone and never silently
 *   switched — only `inflexa setup` (a deliberate re-provisioning act) may move
 *   away from a dead selection.
 * - No selection: probe the supported runtimes in registry order and give the
 *   first ready one, with `detected` set.
 *
 * `probe` is injectable for tests only — the real check spawns runtime binaries.
 */
export async function resolveRuntime(
    probe: (rt: ContainerRuntime) => Promise<Result<void, ContainerRuntimeError>> = ensureReady,
): Promise<Result<ResolvedRuntime, ContainerRuntimeError>> {
    const selected = selectedRuntime();
    if (selected) {
        // Hard gate: an explicit selection is probed alone and never switched. Only
        // `inflexa setup` may move off a dead selection, so the failure names it —
        // appended HERE and not in `container.ts`'s hint (shared by setup's own
        // fallback, which must not tell you to run setup) nor in setup itself.
        return (await probe(selected))
            .map((): ResolvedRuntime => ({ runtime: selected, detected: false }))
            .mapErr((e) => new ContainerRuntimeError(`${e.message}\n${SWITCH_RUNTIME_HINT}`));
    }

    return (
        await firstReadyRuntime(
            runtimeIds.map((id) => runtimes[id]),
            probe,
        )
    ).map((runtime): ResolvedRuntime => ({ runtime, detected: true }));
}

/**
 * The runtime gate for every command that needs containers: resolve the runtime
 * AND verify it is usable, in one step ({@link resolveRuntime}).
 *
 * - No selection: PIN the first ready runtime to config, telling the user. Pinning
 *   (rather than floating per-invocation) makes the choice sticky exactly when the
 *   first runtime-bound state gets created — if Docker reappeared later, a floating
 *   resolution would abandon a Podman-provisioned stack and re-provision a colliding
 *   one under Docker. A failed pin write aborts for the same reason: downstream steps
 *   re-read config, so an unpersisted detection would split one run across two
 *   runtimes.
 *
 * Read-only diagnostics that must not write config (e.g. `sandbox status`, the
 * sandbox readiness) use {@link resolveRuntime} or `firstReadyRuntime` instead.
 *
 * `probe` is injectable for tests only — the real check spawns runtime binaries.
 */
export async function ensureRuntime(
    probe: (rt: ContainerRuntime) => Promise<Result<void, ContainerRuntimeError>> = ensureReady,
): Promise<Result<ContainerRuntime, ContainerRuntimeError>> {
    const resolved = await resolveRuntime(probe);
    if (resolved.isErr()) return err(resolved.error);
    if (!resolved.value.detected) return ok(resolved.value.runtime);
    const rt = resolved.value.runtime;

    // Capture any discarded selection BEFORE the write rewrites the file with a valid
    // id — afterward the raw peek would find nothing to name.
    const discarded = discardedRuntimeValue();

    const write = readConfigForWrite().andThen((config) => writeConfig({ ...config, runtime: rt.id }));
    if (write.isErr()) {
        return err(
            new ContainerRuntimeError(
                `Detected ${rt.label}, but saving it as the container runtime failed.\n  Check that ${env.configPath} is writable and re-run.`,
            ),
        );
    }
    // Every caller reaches this gate before taking the terminal (the TUI launch
    // path runs it pre-render), so a plain line is safe — and the user must hear
    // that a durable choice was just made on their behalf. When validation discarded
    // a typo'd `runtime` value, name it so the pin does not masquerade as a fresh
    // choice (the discarded selection would otherwise vanish silently).
    console.log(
        discarded !== null
            ? `  Ignoring unrecognized runtime "${discarded}" in config.json — using ${rt.label} and saving it as the container runtime.`
            : `  No container runtime selected — using ${rt.label} and saving it as the container runtime.`,
    );
    return ok(rt);
}

/**
 * Read the chat-backend connection MODE from config — the minimal fact the infra layer needs to shape
 * the compose file (proxy service present in `cliproxy`, dropped in `direct`). Lives here, beside the
 * `models` schema this file owns, rather than pulling the full harness resolver
 * (`resolveModelConnection`, modules/harness/config.ts) into infra's compose-lifecycle callers: the
 * compose file cares about the mode alone, not the provider/protocol/secret the harness boot resolves.
 * Mode selection mirrors `resolveModelConnection` exactly: an absent block, an invalid block, or a
 * connection-less block all resolve to the `cliproxy` default; only a well-formed `direct` connection
 * yields `"direct"`.
 */
export function resolveConnectionMode(): "cliproxy" | "direct" {
    const raw = readConfig().models;
    if (raw === undefined) return "cliproxy";
    const parsed = modelsConfigSchema.safeParse(raw);
    if (!parsed.success) return "cliproxy";
    return parsed.data.connection?.mode ?? "cliproxy";
}

// resolvePostgresAddress runs on nearly every boot path and is called repeatedly within one; latch so the
// discarded-reserved-port warning is emitted at most once per process rather than on each resolve.
let warnedDiscardedReservedPort = false;

/**
 * Log (once) that a persisted `postgres.port` was ignored because it equals a reserved default.
 * Routed through the pino sink ({@link getLogger}) — NEVER raw stdout/stderr — because the TUI owns the
 * terminal in alternate-screen mode and a stray write would corrupt the opentui frame.
 */
function warnDiscardedReservedPort(persisted: number, resolved: number): void {
    if (warnedDiscardedReservedPort) return;
    warnedDiscardedReservedPort = true;
    getLogger("config").warn(
        `Ignoring postgres.port ${persisted} in config.json — it is a reserved default port (${reservedPostgresPorts.join(", ")}), the default of a build channel or a former default, never a choice. Using ${resolved} instead. To apply a custom port, remove postgres.port from config.json or set it to a non-reserved value.`,
    );
}

/**
 * The Postgres host port from the port of the config file and the port of the stack. `fromEnv` is true when
 * `INFLEXA_POSTGRES_PORT` set `stackPort`, and false when `stackPort` is the channel default. The variable wins over the file, as `INFLEXA_DATA_DIR` does: it is an explicit choice of the shell
 * that runs the command, and the file can hold an older choice. Without the variable, a persisted port wins, except a
 * RESERVED default (see {@link isReservedPostgresPort}), which gives way to the port of the stack.
 */
export function postgresPortOf(persisted: number | undefined, stackPort: number, fromEnv: boolean): number {
    if (fromEnv) return stackPort;
    return persisted !== undefined && !isReservedPostgresPort(persisted) ? persisted : stackPort;
}

/**
 * The Postgres host of `host` in the config. Each name of this machine is {@link LOOPBACK_HOST}, because the container
 * publishes there only. An empty host is no host: the Postgres client would read `PGHOST` in its place.
 */
export function postgresHostOf(host: string | undefined): string {
    const name = trimTrailing((host ?? "").trim().toLowerCase(), ".");
    return host === undefined || name === "" || name === "::1" || isLoopbackHost(name) ? LOOPBACK_HOST : host;
}

/**
 * Resolve the Postgres address from {@link readConfig}, filling every unset field
 * per-field with the defaults from modules/infra/postgres_types.ts. Missing or
 * corrupt config yields all-defaults (db/user inflexa, host {@link LOOPBACK_HOST}, port
 * the channel-aware `env.postgresPort`). The password is not a part of it: see
 * {@link ensurePostgresConnection}. A
 * config.json `postgres.port` still wins — the per-field override contract is unchanged;
 * only the DEFAULT it falls back to is now channel-aware, so each build channel resolves
 * its own sibling port when nothing is persisted.
 *
 * The one exception: a persisted port equal to a RESERVED default (see {@link reservedPostgresPorts}) is NOT
 * honored — it is the freeze bug (older builds pinned the accepted default into the channel-shared
 * config.json), and honoring it would let one channel's default override the other's and re-open the stack
 * collision, or keep an installation on a former default. Ignoring it falls back to THIS channel's sibling default, which self-heals an already-frozen
 * pin on the first resolve, from EITHER channel (a dev developer no longer needs the prod binary to heal).
 * See {@link isReservedPostgresPort}.
 */
export function resolvePostgresAddress(): PostgresAddress {
    const pg = readConfig().postgres;
    const port = postgresPortOf(pg?.port, env.postgresPort, env.postgresPortFromEnv);
    // The discard above is deliberate freeze-bug healing but otherwise silent — a user who set a reserved
    // port on purpose (e.g. a prod-only user picking the dev default 8434 to dodge a local conflict) would
    // see it stop working with no explanation. Surface it, but ONLY when the discard actually changes the
    // resolved port: a reserved pin equal to THIS channel's own default resolves to itself, so warning then
    // would be pure noise.
    if (!env.postgresPortFromEnv && pg?.port !== undefined && isReservedPostgresPort(pg.port) && pg.port !== port) warnDiscardedReservedPort(pg.port, port);
    return {
        host: postgresHostOf(pg?.host),
        port,
        database: pg?.database ?? DEFAULT_DATABASE,
        user: pg?.user ?? DEFAULT_USER,
    };
}

/** `postgres.password` of the config when it is one of this installation, or `undefined` for none, and for the one of earlier releases. */
export function ownPostgresPassword(password: string | undefined): string | undefined {
    return password === "" || password === FORMER_PASSWORD ? undefined : password;
}

/** A password that no other installation has. */
export function newPostgresPassword(): string {
    return randomBytes(32).toString("base64url");
}

/** The message for a password that did not reach the config: the boot stops, because a database must not get a password that no file holds. */
export function passwordNotSaved(error: ConfigError): string {
    return `Could not save the Postgres password in ${env.configPath}: ${messageOf(error.cause)}\n  Make the file writable, or set \`postgres.password\` in it.`;
}

/**
 * The Postgres connection of this installation. When the config holds no password, a random one goes into it first, thus
 * the file holds each password before a container or a database gets it. The config is readable by its owner only.
 */
export function ensurePostgresConnection(): Result<PostgresConnection, ConfigError> {
    return readConfigForWrite().andThen((config) => {
        const own = ownPostgresPassword(config.postgres?.password);
        if (own !== undefined) {
            Result.fromThrowable(
                () => chmodSync(env.configPath, 0o600),
                (cause) => cause,
            )().match(
                () => undefined,
                // A config of a different owner, for example one that a system tool makes: that owner decides its mode.
                (cause) => getLogger("config").warn({ err: cause }, "The config holds the Postgres password, and its mode did not change."),
            );
            return ok({ ...resolvePostgresAddress(), password: own });
        }
        const password = newPostgresPassword();
        return writeConfig({ ...config, postgres: { ...config.postgres, password } }).map(() => ({ ...resolvePostgresAddress(), password }));
    });
}
