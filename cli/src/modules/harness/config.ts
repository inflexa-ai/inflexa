import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AgentRole, MachineBudget, ResourceLimits, ResourcePolicy } from "@inflexa-ai/harness";
import { err, type Result } from "neverthrow";
import { AGENT_EFFORTS, modelsConfigSchema, readConfig, readConfigForWrite, writeConfig, type ConfigError, type ModelAuthConfig } from "../../lib/config.ts";
import type { PutAgentRequest } from "../../api/machine.ts";
import { env, resolveKnowledgeApiKey } from "../../lib/env.ts";
import { recordOrEmpty } from "../../lib/json_record.ts";
import { trimTrailing } from "../../lib/text.ts";
import { SANDBOX_IMAGE } from "../libs/images.ts";
import { conventionalSmallModel } from "../proxy/models.ts";

/**
 * Shape of the `harness` config key. Lives here (not in lib/config.ts) so the harness feature owns
 * its own config contract, and — crucially — so validation is NOT swallowed by a block-level
 * `.catch`: lib/config.ts passes the raw value through as `unknown` and this resolver validates it,
 * turning a single bad field into a precise error instead of silently discarding the whole block.
 */
const harnessConfigSchema = z.object({
    model: z.string().optional(),
    sandboxImage: z.string().optional(),
    resourceLimits: z
        .object({
            maxCpu: z.number().positive().optional(),
            maxMemoryGb: z.number().positive().optional(),
            maxGpuCount: z.number().int().nonnegative().optional(),
            budget: z
                .object({
                    cpu: z.number().positive().optional(),
                    memoryGb: z.number().positive().optional(),
                })
                .optional(),
        })
        .optional(),
    skillsDir: z.string().optional(),
});

/**
 * The `harness` config key resolved to concrete values. The embedder is NOT
 * configured here: it comes from the top-level `embedding` config key, resolved
 * by `modules/embedding/resolve.ts` at boot. The one genuine launch prerequisite
 * this config cannot default is the skills tree (outside a dev
 * checkout); the pre-flight turns a `null` into an actionable error.
 */
export type ResolvedHarnessConfig = {
    /** Chat model id; `null` means resolve the default from the proxy's `/models` at boot. */
    readonly model: string | null;
    readonly sandboxImage: string;
    /**
     * The harness's `ResourcePolicy`, resolved from `harness.resourceLimits`:
     * the per-step ceilings plus the machine budget. What the fields mean and how they are enforced is the
     * harness's contract — this module only resolves the values it supplies
     * (see `resolvePolicy` for the derivation and its defaults).
     */
    readonly resourcePolicy: ResourcePolicy;
    readonly skillsDir: string | null;
    /**
     * Set when the `harness` config key was present but failed validation (e.g. a field of the wrong
     * type). Carries the offending field paths so boot can report the real problem instead of a
     * misleading downstream error. The other fields are defaults here and must not be relied on.
     */
    readonly configError?: { issues: string };
};

/**
 * Dev-checkout skills tree: the shared repo-root `skills/` directory
 * (cli/src/modules/harness → four levels up). Meaningless inside a compiled
 * binary — `import.meta.dir` is a bundled virtual path there — which is why
 * non-dev runs require the config key instead.
 */
const devSkillsDir = join(import.meta.dir, "../../../../skills");

/**
 * Release-build default for `skillsDir`: the hash-keyed directory the binary extracts its
 * embedded content into (`modules/harness/content.ts` materializes it before the runtime's pre-flight
 * gate). Pure path computation — no IO here. `env.contentHash` is baked into every release binary (so
 * when `env.isDevelopment` is false it is present); the `null` fallback is a defensive backstop for a
 * misbuild that omitted it, which `ensureBundledContent` catches first and reports as `no_content_hash`.
 * A `null` here degrades to the existing `skills_dir_missing` gate rather than a
 * malformed `<contentDir>/undefined/...` path.
 */
function releaseContentDir(sub: "skills"): string | null {
    return env.contentHash ? join(env.contentDir, env.contentHash, sub) : null;
}

/** Detected host capacity: logical cores and total memory in whole GB. */
export function detectedMachine(): MachineBudget {
    return {
        cpu: Math.max(1, availableParallelism()),
        memoryGb: Math.max(1, Math.floor(totalmem() / 1024 ** 3)),
    };
}

/**
 * Resolve the resource policy the CLI supplies to the harness. The machine
 * budget — the total share of this host analyses may use — is the value the
 * user owns (`inflexa setup` asks for exactly this); unset, it defaults to
 * half the detected machine, leaving the rest for the user's editor, browser,
 * and the harness itself. The per-step ceilings are derived, not asked: a
 * single step may take the whole allowance (the harness serializes heavy
 * steps against the budget), so they default to the budget itself, with the
 * explicit `maxCpu`/`maxMemoryGb` keys kept as expert overrides. An explicit
 * ceiling above the budget raises the budget to it — the harness rejects a
 * policy whose maximum-size step could never be scheduled, and a user who
 * configured `maxMemoryGb: 16` on a small machine meant to allow such steps
 * to run (one at a time).
 */
function resolvePolicy(cfg: z.infer<typeof harnessConfigSchema> | undefined): ResourcePolicy {
    const machine = detectedMachine();
    const limits = cfg?.resourceLimits;
    const configured = {
        cpu: limits?.budget?.cpu ?? Math.max(1, Math.floor(machine.cpu / 2)),
        memoryGb: limits?.budget?.memoryGb ?? Math.max(1, Math.floor(machine.memoryGb / 2)),
    };
    const perStep: ResourceLimits = {
        maxCpu: limits?.maxCpu ?? configured.cpu,
        maxMemoryGb: limits?.maxMemoryGb ?? configured.memoryGb,
        maxGpuCount: limits?.maxGpuCount ?? 0,
    };
    return {
        perStep,
        budget: {
            cpu: Math.max(configured.cpu, perStep.maxCpu),
            memoryGb: Math.max(configured.memoryGb, perStep.maxMemoryGb),
        },
    };
}

/**
 * The memory of the engine that the sandboxes never get. The services of Inflexa run in the same engine: Postgres
 * with pgvector, the proxy, and SearXNG, beside the daemon and, in a VM, its kernel. Idle, they use about 1 GB
 * (Postgres with its 128 MB of shared buffers and its index builds, SearXNG with its workers, the kernel and the
 * daemon). 2 GB gives them twice that, thus an index build or a burst of searches does not make the OOM killer of
 * the VM take Postgres. The cores are not kept: the engine shares them by time, and a full budget only slows the
 * services.
 */
export const ENGINE_MEMORY_RESERVE_GB = 2;

/** The largest budget that an engine can hold: each of its cores, and its memory less {@link ENGINE_MEMORY_RESERVE_GB}, at least 1 GB. */
export function engineBudgetCeiling(capacity: { readonly cpu: number; readonly memoryGb: number }): MachineBudget {
    return { cpu: capacity.cpu, memoryGb: Math.max(1, capacity.memoryGb - ENGINE_MEMORY_RESERVE_GB) };
}

/**
 * Clamp a resource policy to the capacity of the container engine. The budget comes from the host, but a podman
 * machine or a Docker Desktop VM can be smaller, and a sandbox can never use more than its engine has. A budget
 * above the engine would admit a sandbox that the engine kills for its memory. The budget keeps
 * {@link ENGINE_MEMORY_RESERVE_GB} of the engine for the services, and at least 1 GB. No capacity keeps the policy.
 */
export function clampPolicyToEngine(policy: ResourcePolicy, capacity: { readonly cpu: number; readonly memoryGb: number } | undefined): ResourcePolicy {
    if (capacity === undefined) return policy;
    const ceiling = engineBudgetCeiling(capacity);
    const budget = { cpu: Math.min(policy.budget.cpu, ceiling.cpu), memoryGb: Math.min(policy.budget.memoryGb, ceiling.memoryGb) };
    return {
        perStep: { ...policy.perStep, maxCpu: Math.min(policy.perStep.maxCpu, budget.cpu), maxMemoryGb: Math.min(policy.perStep.maxMemoryGb, budget.memoryGb) },
        budget,
    };
}

/** All-defaults resolved config, used when the `harness` key is absent or when it failed validation. */
function defaultsWith(cfg: z.infer<typeof harnessConfigSchema> | undefined, configError?: { issues: string }): ResolvedHarnessConfig {
    const resourcePolicy = resolvePolicy(cfg);
    return {
        model: cfg?.model ?? null,
        sandboxImage: cfg?.sandboxImage ?? SANDBOX_IMAGE,
        resourcePolicy,
        skillsDir: cfg?.skillsDir ?? (env.isDevelopment ? devSkillsDir : releaseContentDir("skills")),
        configError,
    };
}

/**
 * Resolve the `harness` config key, filling every defaultable field per-field. The raw value comes
 * through lib/config.ts as `unknown` and is validated here: an absent key resolves to all-defaults,
 * while a present-but-invalid key resolves to all-defaults carrying a `configError` that names the
 * offending fields, so boot reports the real problem instead of a misleading "embedding not
 * configured" error.
 */
export function resolveHarnessConfig(): ResolvedHarnessConfig {
    const raw = readConfig().harness;
    if (raw === undefined) return defaultsWith(undefined);
    const parsed = harnessConfigSchema.safeParse(raw);
    if (parsed.success) return defaultsWith(parsed.data);
    const issues = parsed.error.issues.map((i) => `harness.${i.path.join(".")}: ${i.message}`).join("; ");
    return defaultsWith(undefined, { issues });
}

/** The harness provider kinds a direct endpoint can speak. `openai` is the Responses wire of the OpenAI API. */
export type ModelWireProtocol = "anthropic" | "openai" | "openai-compatible";

/** The host of the OpenAI API. Its endpoint speaks the Responses wire, which carries a picture inside a tool result. */
const OPENAI_API_HOST = "api.openai.com";

/**
 * The wire protocol of a direct endpoint whose config names none. The provider `openai` speaks the Responses wire
 * only at the OpenAI API, because a different host under that provider is often a gateway that serves chat
 * completions alone.
 */
export function impliedWireProtocol(provider: string, baseURL: string): ModelWireProtocol {
    if (provider === "anthropic") return "anthropic";
    if (provider === "openai" && URL.canParse(baseURL) && new URL(baseURL).hostname === OPENAI_API_HOST) return "openai";
    return "openai-compatible";
}

/** The facts of a direct connection that name its endpoint. */
export type DirectEndpoint = { readonly provider: string; readonly baseURL: string; readonly protocol?: ModelWireProtocol };

/**
 * True when two direct connections name one endpoint: the same provider, the same base URL in the form of `URL` with no
 * trailing slash (thus the case of the host and a default port do not count), and the same wire protocol, where an
 * absent protocol is the implied one. A writer can save either form of each.
 */
export function sameDirectEndpoint(a: DirectEndpoint, b: DirectEndpoint): boolean {
    return (
        a.provider === b.provider &&
        endpointRoot(a.baseURL) === endpointRoot(b.baseURL) &&
        (a.protocol ?? impliedWireProtocol(a.provider, a.baseURL)) === (b.protocol ?? impliedWireProtocol(b.provider, b.baseURL))
    );
}

/**
 * True when two connections serve the same models: one provider behind the proxy, or one direct endpoint
 * ({@link sameDirectEndpoint}).
 */
export function sameModelConnection(a: ResolvedModelConnection, b: ResolvedModelConnection): boolean {
    if (a.mode === "direct" && b.mode === "direct") return sameDirectEndpoint(a, b);
    return a.mode === b.mode && a.provider === b.provider;
}

/** The canonical text of a base URL: its `URL` form (ASCII, a lowercase host, no default port) with no trailing slash. */
export function endpointRoot(baseURL: string): string {
    return trimTrailing(URL.canParse(baseURL) ? new URL(baseURL).href : baseURL, "/");
}

/**
 * The model roles: `conversation` (chat and its sub-agents), `sandbox` (durable analysis workers), and `observer` (the
 * small model that writes the observation log of a chat). Internal agents — run synthesis, post-step metadata/summary —
 * follow `sandbox`.
 * Derived from the `models.agents` schema keys so the domain type can never drift from the config
 * surface it names.
 */
export type AgentName = keyof NonNullable<z.infer<typeof modelsConfigSchema>["agents"]>;

/**
 * The closed agent set as a runtime list — the source boot iterates for its per-agent resolution. The
 * `satisfies` guard rejects any element that is not a {@link AgentName}, keeping the list honest.
 */
export const AGENT_NAMES = ["conversation", "sandbox", "observer"] as const satisfies readonly AgentName[];

/** The roles that a pin of setup gives one model. The observer keeps its own default, because a pin names a chat model. */
export const PINNED_AGENT_NAMES = ["conversation", "sandbox"] as const satisfies readonly AgentName[];

/**
 * The model role whose model an agent of a catalog role runs on. It follows the backends that the runtime wires: the
 * conversation agent, its planner and analogy agent, and the report thread take the conversation backend
 * (`runtime.ts`, the harness `createConversationAgent` and the report agent of `assembleCoreRuntime`). The step agents,
 * the run agent, and the data profiler take the sandbox backend (`run_deps.ts`, the `dataProfile` bundle).
 */
export function modelRoleOf(role: AgentRole): AgentName {
    switch (role) {
        case "chat":
        case "planner":
        case "analogy":
        case "reporter":
            return "conversation";
        case "executor":
        case "run":
        case "profiler":
            return "sandbox";
        default: {
            const exhaustive: never = role;
            throw new Error(`unhandled agent role: ${String(exhaustive)}`);
        }
    }
}

/**
 * The per-agent choices of `models.agents` as the config states them: a model id, `null` for Auto, or no key. Read a
 * choice through {@link savedModelChoice}, which applies `harness.model` and the mode of the connection.
 */
export type AgentModelOverrides = { readonly [Agent in AgentName]?: string | null };

/**
 * The saved model choice of `agent`: a model id, `null` for Auto, or `undefined` when no choice exists. `harnessModel`
 * is `harness.model`, which stands for each agent with no choice of its own. Only a proxy elects a model, thus `null`
 * under a direct connection is no choice. The setup gate, the boot, and the agent view share this rule.
 *
 * With no model id of its own, the `observer` of a proxy runs the conventional small model of the provider, and the boot
 * checks that the proxy serves it. A direct connection, or a provider with no small model, gives the observer the choice
 * of `conversation`, thus the observer then runs the chat model: a direct endpoint often serves only the models that the
 * person named, and it has no check route.
 */
export function savedModelChoice(
    connection: Pick<ResolvedModelConnection, "mode" | "agents" | "provider">,
    harnessModel: string | null,
    agent: AgentName,
): string | null | undefined {
    const own = connection.agents[agent];
    if (agent === "observer") {
        if (typeof own === "string") return own;
        if (observerFollowsChat(connection)) return savedModelChoice(connection, harnessModel, "conversation");
        return conventionalSmallModel(connection.provider) ?? undefined;
    }
    if (own === undefined || (own === null && connection.mode === "direct")) return harnessModel ?? undefined;
    return own;
}

/** Whether the observer runs the chat model: it has no model of its own, and the connection is direct or the provider has no small model. */
export function observerFollowsChat(connection: Pick<ResolvedModelConnection, "mode" | "agents" | "provider">): boolean {
    return typeof connection.agents.observer !== "string" && (connection.mode === "direct" || conventionalSmallModel(connection.provider) === null);
}

/** The agents with no {@link savedModelChoice}. */
export function agentsWithNoChoice(connection: Pick<ResolvedModelConnection, "mode" | "agents" | "provider">, harnessModel: string | null): AgentName[] {
    return AGENT_NAMES.filter((agent) => savedModelChoice(connection, harnessModel, agent) === undefined);
}

/**
 * True when the setup step `models` is complete: each agent has a saved choice. A `models` or a `harness` block that is
 * not valid hides its choices, and it passes: the boot fails on that block and names the field.
 */
export function modelsChosen(): boolean {
    const connection = resolveModelConnection();
    const harness = resolveHarnessConfig();
    return connection.configError !== undefined || harness.configError !== undefined || agentsWithNoChoice(connection, harness.model).length === 0;
}

/**
 * Persist one agent's model id, or `null` for Auto, to `models.agents.<agent>` in config.json (the pick
 * is durable the instant it is made, independent of when the live runtime applies it). Spread-preserving
 * like `writeDirectConnection` — every other config key, the `models.connection` block, and the OTHER
 * agent's override are kept; only this agent's entry is rewritten. Returns the write Result so the caller
 * (the palette picker) surfaces a failure and does NOT then apply a runtime change config disagrees with.
 */
export function writeAgentModel(agent: AgentName, model: string | null): Result<void, ConfigError> {
    const read = readConfigForWrite();
    if (read.isErr()) return err(read.error);
    const config = read.value;
    // `config.models` is `unknown` in lib/config.ts (validated downstream by resolveModelConnection), so
    // spread both it and its nested `agents` as plain records to preserve the sibling keys this write does
    // not manage (the connection, and the other agent).
    const models = recordOrEmpty(config.models);
    const agents = { ...recordOrEmpty(models.agents), [agent]: model };
    return writeConfig({ ...config, models: { ...models, agents } });
}

/** A reasoning effort an agent can run at: one rung of {@link AGENT_EFFORTS}. */
export type AgentEffort = (typeof AGENT_EFFORTS)[number];

/**
 * The effort of each role when `models.efforts` names none. The conversation agent talks to a person and
 * plans the analysis, thus it reasons deeper. The sandbox agents do many bounded calls, where
 * `medium` costs less for each call. The observer condenses text, and it needs no deep reasoning.
 */
export const DEFAULT_AGENT_EFFORTS: Readonly<Record<AgentName, AgentEffort>> = {
    conversation: "high",
    sandbox: "medium",
    observer: "low",
};

/**
 * Each agent's reasoning effort: `models.efforts.<agent>`, else {@link DEFAULT_AGENT_EFFORTS}. A malformed
 * `models` block gives the defaults. `resolveModelConnection` reports that block, thus this resolver adds
 * no second report.
 */
export function resolveAgentEfforts(): Record<AgentName, AgentEffort> {
    const parsed = modelsConfigSchema.safeParse(readConfig().models ?? {});
    const efforts = parsed.success ? (parsed.data.efforts ?? {}) : {};
    return { ...DEFAULT_AGENT_EFFORTS, ...efforts };
}

/**
 * Persist one agent's model and effort to `models.agents.<agent>` and `models.efforts.<agent>` in ONE write,
 * spread-preserving like {@link writeAgentModel}: each other key of the config, and the selection of each
 * other agent, stay as they are. One write, because a failed second write would leave the model changed
 * and the effort not.
 */
export function writeAgentSelection(agent: AgentName, selection: PutAgentRequest): Result<void, ConfigError> {
    const read = readConfigForWrite();
    if (read.isErr()) return err(read.error);
    const config = read.value;
    // `config.models` is `unknown` in lib/config.ts, thus spread it and its nested `agents` and `efforts` as
    // plain records, the same as `writeAgentModel`.
    const models = recordOrEmpty(config.models);
    const agents = { ...recordOrEmpty(models.agents), [agent]: selection.model };
    const efforts = { ...recordOrEmpty(models.efforts), [agent]: selection.effort };
    return writeConfig({ ...config, models: { ...models, agents, efforts } });
}

/**
 * The model connection resolved to the concrete facts boot consumes. A discriminated union over
 * `mode`: `cliproxy` targets the owned proxy (boot supplies `env.cliproxyApiUrl` + the minted proxy
 * client key), `direct` carries the user's endpoint and wire protocol (secret via
 * `INFLEXA_MODEL_API_KEY`). `provider` is the CONFIGURED vendor slug in both modes — the fact
 * provenance records, never derived from a model id. `agents` carries the per-agent model overrides
 * from `models.agents` verbatim (one shared connection; only the models differ per agent); the RESOLVED per-agent
 * model is computed at boot, where the connection default is knowable. `configError` is set when the
 * `models` block was present but failed validation: boot reports it and falls back to this default
 * connection, exactly as {@link ResolvedHarnessConfig.configError} does for the `harness` block.
 */
export type ResolvedModelConnection =
    | {
          readonly mode: "cliproxy";
          readonly provider: string;
          readonly agents: AgentModelOverrides;
          /** The per-attempt idle bound (ms) the harness provider enforces and advertises. */
          readonly requestTimeoutMs?: number;
          /** The retry limit of the harness envelope. Absent means the harness keeps its default of 10. */
          readonly maxRetries?: number;
          /** The fallback of the Anthropic API. Absent means the harness default, which is on. */
          readonly fallbacks?: "default" | "off";
          readonly configError?: { issues: string };
      }
    | {
          readonly mode: "direct";
          readonly provider: string;
          /** The configured endpoint (required in direct mode). */
          readonly baseURL: string;
          readonly protocol: ModelWireProtocol;
          /**
           * An optional refreshing credential source (`models.connection.auth`) — a named env var or a
           * token-minting command — that supersedes the env-key resolution. Carries only the non-secret
           * name/command/scheme; the token is resolved lazily at the wire, never at boot.
           */
          readonly auth?: ModelAuthConfig;
          /** The configured context window of the models of this endpoint, in tokens. */
          readonly contextWindow?: number;
          /** The openai-compatible endpoint takes a tool message of parts, thus a tool picture reaches the model. */
          readonly supportsMultiPartToolContent?: boolean;
          readonly agents: AgentModelOverrides;
          /** The per-attempt idle bound (ms) the harness provider enforces and advertises. */
          readonly requestTimeoutMs?: number;
          /** The retry limit of the harness envelope. Absent means the harness keeps its default of 10. */
          readonly maxRetries?: number;
          /** The fallback of the Anthropic API. Absent means the harness default, which is on. */
          readonly fallbacks?: "default" | "off";
          readonly configError?: { issues: string };
      };

/**
 * The shared connection's identity — the two facts the TUI surfaces beside the per-agent models:
 * the configured provider slug and the mode. A projection of
 * {@link ResolvedModelConnection} carrying ONLY what the status surface renders (never the baseURL,
 * secret, or agent overrides). Boot-resolved and immutable for the runtime's life — a live agent-model
 * swap never changes the connection (it is shared across agents), so it is seeded once.
 */
export type ModelConnectionIdentity = {
    /** The configured vendor slug (`anthropic`, `openai`, …) — the attested fact, never derived from a model id. */
    readonly provider: string;
    /** Which backend the connection targets: the owned local proxy (`cliproxy`), or a user-supplied endpoint (`direct`). */
    readonly mode: ResolvedModelConnection["mode"];
};

/** The default per-attempt silence bound (20 minutes) for model replies. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20 * 60_000;

/**
 * The zero-config connection: cliproxy mode, provider `anthropic`, no agent overrides, and the default
 * model silence timeout — the default an install without a `models` block boots on, with every role
 * resolving to the one auto-resolved model.
 */
const DEFAULT_MODEL_CONNECTION: ResolvedModelConnection = {
    mode: "cliproxy",
    provider: "anthropic",
    agents: {},
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
};

/**
 * Pick the request bounds from a connection. An absent `requestTimeoutMs` uses
 * {@link DEFAULT_REQUEST_TIMEOUT_MS}. An absent `maxRetries` spreads nothing, so the consumer keeps
 * the harness default. The resolver and boot both spread the result into their provider config.
 */
export function pickRequestBounds(connection: { requestTimeoutMs?: number; maxRetries?: number }): {
    requestTimeoutMs: number;
    maxRetries?: number;
} {
    const bounds: { requestTimeoutMs: number; maxRetries?: number } = {
        requestTimeoutMs: connection.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    };
    if (connection.maxRetries !== undefined) bounds.maxRetries = connection.maxRetries;
    return bounds;
}

/**
 * Resolve the `models.connection` block the boot builds the chat provider from. The raw value comes
 * through lib/config.ts as `unknown` and is validated here (same pattern as {@link resolveHarnessConfig}):
 * an absent block — or a present block with no `connection` — resolves to {@link DEFAULT_MODEL_CONNECTION};
 * a present-but-invalid block resolves to that default carrying a `configError` naming the offending
 * fields, so boot reports the real problem instead of a misleading downstream error. The protocol for a
 * direct endpoint is implied when unset ({@link impliedWireProtocol}): `anthropic` ⇒ the Anthropic wire kind,
 * `openai` at the OpenAI API ⇒ the Responses wire, every other endpoint ⇒ OpenAI-compatible; an explicit
 * `protocol` overrides (e.g. an Anthropic-fronting
 * gateway that speaks OpenAI-compatible). cliproxy has no protocol choice — the proxy always exposes the
 * Anthropic Messages route the chat path targets. The `models.agents` overrides ride through verbatim on
 * every non-error branch — including an `agents`-only block (no `connection`), which resolves to the
 * default connection carrying its agent overrides — so boot can resolve each agent's model. A
 * malformed block drops the overrides with the rest of it (they cannot be trusted past a parse failure).
 */
export function resolveModelConnection(): ResolvedModelConnection {
    const raw = readConfig().models;
    if (raw === undefined) return DEFAULT_MODEL_CONNECTION;
    const parsed = modelsConfigSchema.safeParse(raw);
    if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `models.${i.path.join(".")}: ${i.message}`).join("; ");
        return { ...DEFAULT_MODEL_CONNECTION, configError: { issues } };
    }
    const agents: AgentModelOverrides = parsed.data.agents ?? {};
    const connection = parsed.data.connection;
    if (connection === undefined) return { ...DEFAULT_MODEL_CONNECTION, agents };
    // requestTimeoutMs defaults to 20 minutes when unset; an absent maxRetries leaves the harness default.
    const requestBounds = pickRequestBounds(connection);
    const fallbacks = connection.fallbacks === undefined ? {} : { fallbacks: connection.fallbacks };
    if (connection.mode === "cliproxy") {
        return {
            mode: "cliproxy",
            provider: connection.provider ?? "anthropic",
            agents,
            ...requestBounds,
            ...fallbacks,
        };
    }
    const protocol: ModelWireProtocol = connection.protocol ?? impliedWireProtocol(connection.provider, connection.baseURL);
    // Carry the optional token-free `auth` source verbatim (present only on a well-formed direct block).
    const directOptions: {
        auth?: ModelAuthConfig;
        contextWindow?: number;
        supportsMultiPartToolContent?: boolean;
    } = {};
    if (connection.auth !== undefined) directOptions.auth = connection.auth;
    if (connection.contextWindow !== undefined) directOptions.contextWindow = connection.contextWindow;
    if (connection.supportsMultiPartToolContent !== undefined) directOptions.supportsMultiPartToolContent = connection.supportsMultiPartToolContent;
    return {
        mode: "direct",
        provider: connection.provider,
        baseURL: connection.baseURL,
        protocol,
        agents,
        ...directOptions,
        ...requestBounds,
        ...fallbacks,
    };
}

/**
 * The knowledge plane resolved to the values the boot consumes: the endpoint from the
 * `knowledge` config block and the key from the environment. `null` when no endpoint is
 * configured, which is the default state of the open-source CLI: the harness then attaches
 * no knowledge tool, and a plan validates as it does today. An endpoint without a key
 * resolves to `missing_key`, thus the boot names the variable instead of a silent
 * unauthenticated client.
 */
export type ResolvedKnowledgeConfig =
    { readonly kind: "configured"; readonly baseUrl: string; readonly apiKey: string } | { readonly kind: "missing_key"; readonly baseUrl: string } | null;

export function resolveKnowledgeConfig(): ResolvedKnowledgeConfig {
    const baseUrl = readConfig().knowledge?.baseUrl?.trim();
    if (!baseUrl) return null;
    const apiKey = resolveKnowledgeApiKey();
    if (!apiKey) return { kind: "missing_key", baseUrl };
    return { kind: "configured", baseUrl, apiKey };
}
