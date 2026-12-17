import { existsSync } from "node:fs";
import { join } from "node:path";
import { ok, err, ResultAsync, type Result } from "neverthrow";
import {
    bootHarness,
    singleCatalog,
    createAskGateway,
    createConfiguredAiSdkProvider,
    createHttpKnowledgeClient,
    createKnowledgeRecommendTool,
    createDbosRunLauncher,
    createLocalRunAuthorizer,
    createPool,
    createSandboxClient,
    createWorkspaceFilesystem,
    makeLocalAuth,
    PAGE_ASSETS,
    registerNotificationSweep,
    sweepEphemeralWorkflows,
    IMAGE_PACKAGES_FILE,
    type AgentSession,
    type AiSdkProviderConfig,
    type AskGateway,
    type McpServerFailure,
    backfillMessageIds,
    type ChatProvider,
    type ConversationAssemblyDeps,
    type CoreRuntime,
    type CoreWorkflowDeps,
    createSearxngEngine,
    type AgentCatalog,
    type DataProfileTriggerDeps,
    type EmbeddingProvider,
    type ExecuteAnalysisInput,
    type ExecuteAnalysisResult,
    type MakeSessionPagePublisher,
    type PackageQuery,
    type PackageRequestOutcome,
    type Pool,
    type RegisterNotificationSweepDeps,
    type ResolvePageAsset,
    type RunAuthorizer,
    type ChatTurns,
    type RunCanceler,
    type WorkSurface,
    type RunLauncher,
    type ThreadAgentResolver,
    type ResourceCoordinates,
} from "@inflexa-ai/harness";

import { ensureRuntime, readConfig, resolveRefsDir, type RefsDirError } from "../../lib/config.ts";
import {
    ContainerRuntimeError,
    engineCapacity,
    resolveEngineSocket,
    resolveSandboxExecutor,
    type ContainerRuntime,
    type DetectedExecutor,
    type EngineCapacity,
} from "../../lib/container.ts";
import { env, KNOWLEDGE_API_KEY_VAR, modelApiKeyRefusalReason, providerApiKeyVar, resolveModelApiKey, type ModelApiKeyRefusal } from "../../lib/env.ts";
import { createCredentialSource, credentialErrorMessage, type Credential, type CredentialSource } from "../../lib/credential.ts";
import { acquireInstanceLock, HARNESS_RUNTIME_LOCK_KEY, instanceLockPath, releaseInstanceLock } from "../../lib/lock.ts";
import { harnessLogger } from "../../lib/log.ts";
import { onShutdown } from "../../lib/shutdown.ts";
import { withinDeadline } from "../../lib/timer.ts";
import { notifyProfileSettledActivity } from "../analysis/activity.ts";
import { resolveWorkspaceRootPort } from "../analysis/output.ts";
import { analysisFarmPath, linkPackagesIntoFarm, resolveAnalysisFarm } from "../libs/composition.ts";
import { resolveProjectViewPort } from "../project/project.ts";
import { readPoolInventorySections } from "../libs/packages.ts";
import { classifyPoolMiss } from "../libs/store_flight.ts";
import { resolveEmbedder, type EmbeddingResolveError } from "../embedding/resolve.ts";
import { ensurePostgresReady } from "../infra/postgres.ts";
import type { PostgresConnection, PostgresError } from "../infra/postgres_types.ts";
import { checkModelAccess, modelMatchesProvider, readApiKey, resolveModelId, type ChatSetupError, type ModelAccess } from "../proxy/models.ts";
import {
    clampPolicyToEngine,
    resolveHarnessConfig,
    resolveKnowledgeConfig,
    resolveModelConnection,
    resolveAgentEfforts,
    pickRequestBounds,
    type ResolvedHarnessConfig,
    type ResolvedModelConnection,
    type AgentEffort,
    type AgentName,
    type ModelConnectionIdentity,
    agentsWithNoChoice,
    observerFollowsChat,
    savedModelChoice,
} from "./config.ts";
import { probeContextWindow, probedContextWindow, type ContextWindow } from "./model_listing.ts";
// The error type comes from the module that holds the extract, and never from the module that binds the
// embedded pack. That binding is the release-gated dynamic `import("./content.ts")` in the boot body
// below, thus a dev run keeps the pack out of its module graph.
import type { ContentError } from "./content_extract.ts";
import { createEphemeralEyes } from "./eyes.ts";
import { createRunInflexaTool } from "./inflexa_tool.ts";
import { createLaunchDirTool } from "./launch_dir_tool.ts";
import { createManageSourcesTool, DEFAULT_MANAGE_SOURCES_TOOL_OPTS } from "./sources_tool.ts";
import { createProvenanceSeam, createSwappableSandboxEmitters, installProvenanceSeam } from "./prov_bridge.ts";
import { buildExecuteAnalysisDeps, buildSandboxStepDeps, type RunEngineComposition, type AgentBackend } from "./run_deps.ts";
import { createUsageRecorder } from "./usage_recorder.ts";
// The QuickJS VM of `run_script`. A compiled binary has no node_modules on disk, thus it embeds this wasm, and the build
// embeds the worker entry of the harness (scripts/build.ts). A source run gives no runtime, and the VM loads from
// node_modules.
import quickjsWasm from "@inflexa-ai/harness/tools/script/quickjs.wasm" with { type: "file" };
import type { ScriptRuntime } from "@inflexa-ai/harness/tools/script/run-script.js";
import { clearAgentSwitch, createSwappableProvider, currentAgentModels, installAgentSwitch, type AgentSelection } from "./agent_switch.ts";
import { messageOf } from "../../lib/cause.ts";
import { createFileCatalog } from "../customization/catalog.ts";
import { createCredentialReader, modelKeySourceOpts, readModelKeyAccount } from "../customization/credentials.ts";
import { createMcpOAuthProvider, createMcpTokenStore } from "../customization/mcp_tokens.ts";

// The embedded-harness composition root. Boots lazily on the first profile
// trigger (never from a passive flow — no-litter policy) and holds a process
// singleton: workflow deps are closed over at registration and DBOS forbids
// re-registering a name, so there is exactly one runtime per process, one
// workspace-root resolver, one registration cohort.
//
// The ordered, effectful tail of boot — init state → assert the connection
// budget → assemble the workflow cohort → run the embedder's
// pre-launch hook → launch DBOS — is the harness's own `bootHarness`. This root
// resolves the host-specific inputs (Postgres, providers, models, the instance
// lock) and hands them to `bootHarness`, which owns the sequencing
// invariant: registration happens BEFORE `launchDbos`, because `DBOS.launch()`
// runs recovery synchronously and resolves in-flight workflows by their
// registered name, so a workflow not registered at launch cannot be reclaimed.
// The CLI's host-specific pre-launch work (the ephemeral sweep, the agent-switch
// install, the sandbox-hygiene crons) rides `bootHarness`'s `beforeLaunch` hook,
// which runs after registration and before launch.

/**
 * Ready-to-use deps for the analysis-run trigger flow (`inflexa run`). Mirrors
 * {@link DataProfileTriggerDeps}: it carries the pool (dedup pre-check, run
 * reservation, and status ledger reads), the registered parent workflow, the
 * DBOS launch seam, and the run-authorization seam — everything the replicated
 * `executePlan` flow needs, and nothing that would require it to reach into the
 * durability engine directly.
 */

// `declare const` lets TypeScript see the global that the build bakes (scripts/build.ts). It is safe, because the one
// read is behind `typeof`: a source run, where no define runs, reads `"undefined"` and not a ReferenceError.
declare const __INFLEXA_CODEMODE_WORKER__: string | undefined;

/** The embedded VM files of `run_script` in a compiled binary, and nothing in a source run. */
function codemodeRuntime(): ScriptRuntime | undefined {
    if (typeof __INFLEXA_CODEMODE_WORKER__ === "undefined") return undefined;
    return { wasmPath: quickjsWasm, workerUrl: __INFLEXA_CODEMODE_WORKER__ };
}

export type RunTriggerDeps = {
    /** App pool — dedup pre-check, run reservation, status/step ledger reads. */
    readonly pool: Pool;
    /** The registered `executeAnalysis` parent workflow — launched under `workflowId = runId`. */
    readonly executeAnalysis: (input: ExecuteAnalysisInput) => Promise<ExecuteAnalysisResult>;
    /** DBOS launch seam — starts `executeAnalysis` fire-and-forget under the caller-chosen run id. */
    readonly runLauncher: RunLauncher;
    /** Local run-authorization seam — mints/revokes the durable `RunSession` at the async edge. */
    readonly runAuthorizer: RunAuthorizer;
    /** The one catalog of the install, which the launch snapshots into the setup of the run. */
    readonly catalog: AgentCatalog;
    /** The model of the step agents and of the run agent, which the setup of the run keeps. */
    readonly model: string;
};

/** The booted runtime — everything the launch command needs to trigger and observe runs. */
export type HarnessRuntime = {
    /**
     * The conversation agent's backend — the model id + chat-provider instance the chat turn drives.
     * {@link AgentBackend.provider} is the provider of {@link HarnessRuntime.chatTurns}, thus a turn
     * never re-resolves the model or key; the boot store surfaces {@link AgentBackend.model}.
     */
    readonly conversation: AgentBackend;
    /**
     * The sandbox agent's backend — the model id + chat-provider instance the run engine (step agents,
     * data profile, and synthesis) drives.
     */
    readonly sandbox: AgentBackend;
    /** App pool over the provisioned Postgres — shared with the harness ledger queries. */
    readonly pool: Pool;
    /**
     * The tool-approval gateway of the core runtime, the same one that the chat turn asks
     * through ({@link HarnessRuntime.chatTurns}). On the handle so a TUI surface answers and
     * enumerates pending asks through that realization — never a second gateway built ad
     * hoc from the pool.
     */
    readonly askGateway: AskGateway;
    /** The last start failure of each MCP server, by name. */
    readonly mcpServerFailures: () => ReadonlyMap<string, McpServerFailure>;
    /** Ready-to-use deps for `triggerDataProfile`. */
    readonly triggerDeps: DataProfileTriggerDeps;
    /** Ready-to-use deps for the analysis-run trigger flow. */
    readonly runTriggerDeps: RunTriggerDeps;
    /**
     * Type-keyed resolution over the agents `assembleCoreRuntime` built — the only
     * way the chat path reaches an assembled agent by thread type. `forThread`
     * refuses an unregistered type on the `Result` channel rather than throwing, so
     * a `ThreadType` the product added but has not yet wired an agent for is a
     * handled outcome, not a crash. The handle carries it because the turn engine
     * resolves per turn from the thread's type (known only once `prepareChatTurn`
     * has read the thread), and the resolved agents are built over the same
     * registered workflow callables the trigger deps expose, so a conversation
     * agent's `execute_analysis` tool launches the identical `executeAnalysis` parent.
     */
    readonly agents: ThreadAgentResolver;
    /**
     * Approve a stored plan by its id and start its run with no model call. It is the harness
     * function that `assembleCoreRuntime` binds over the deps of the conversation agent, thus an
     * approval launches a plan through the same run launcher as the `execute_analysis` tool.
     */
    readonly approvePlan: CoreRuntime["approvePlan"];
    /**
     * The chat turns of the runtime, as `assembleCoreRuntime` registered them: `open` starts the workflow
     * of a turn, `read` gives its frames, `stop` ends it, `answer` answers one of its asks, and `outcome`
     * gives how it ended. The turn records to the same ledger as each workflow.
     */
    readonly chatTurns: ChatTurns;
    /**
     * The durable work of the runtime: `list` gives the active turns, runs, and data profiles of an analysis with
     * their waits, and `resume` ends each wait of one work. Only a client resumes paused work, through the local server.
     */
    readonly work: WorkSurface;
    /** The reads of the runs: the decisions of a run agent and of its steps. */
    readonly runs: CoreRuntime["runs"];
    /** The run canceler of the core runtime. It ends the sandbox leases of a canceled run at once. */
    readonly runCanceler: RunCanceler;
    /** The profile of a source (contract H2): the trigger after a change of its staged files, the removal at its delete, and the reconcile at the start. */
    readonly sourceProfiles: Pick<CoreRuntime, "triggerIndexRootProfile" | "removeIndexRootProfiles" | "reconcileIndexRootProfiles">;
    /** Moves the rows of an analysis in the file index to its new project, for a move outside a turn. */
    readonly moveFileIndexToProject: CoreRuntime["moveFileIndexToProject"];
    /**
     * The shared connection's identity (provider slug + mode) the runtime booted on — the fact the TUI
     * status surface renders beside the per-agent models. Stamped once
     * at boot from the resolved connection and never changed by a live agent-model swap (the connection
     * is shared across agents, so a swap changes only a model), so the boot store can seed it a single
     * time at the ready edge.
     */
    readonly connection: ModelConnectionIdentity;
};

const RESTART_AFTER_EXPORT =
    "The background server keeps the environment of its start. Thus after the export, run `inflexa server stop`. The next inflexa command in that shell starts a server that reads the key.";

/** Why the runtime could not boot — each variant maps to one actionable user message. */
export type HarnessBootError =
    | { type: "harness_config_invalid"; issues: string }
    | { type: "model_connection_invalid"; issues: string }
    | { type: "embedding_unresolved"; cause: EmbeddingResolveError }
    | { type: "embedding_probe_failed"; detail: string }
    | { type: "embedding_dimension_mismatch"; expected: number; actual: number }
    | { type: "content_materialize_failed"; cause: ContentError }
    | { type: "skills_dir_missing"; path: string | null }
    | { type: "refs_dir_invalid"; cause: RefsDirError }
    | { type: "proxy_key_missing"; cause: ChatSetupError }
    | { type: "model_api_key_missing"; providerVar: string }
    | { type: "model_api_key_unusable"; cause: ModelApiKeyRefusal }
    | { type: "model_unresolved"; cause: ChatSetupError }
    | { type: "model_provider_mismatch"; provider: string; model: string }
    | { type: "model_required"; agents: readonly AgentName[] }
    | { type: "sandbox_engine_unresolved"; message: string }
    | { type: "postgres_unavailable"; cause: PostgresError }
    /** `holderHost` is set when the holder runs on a different host that shares this data folder. */
    | { type: "runtime_already_active"; holderPid: number; holderHost?: string }
    | { type: "runtime_boot_failed"; cause: unknown };

/**
 * Each {@link HarnessBootError} variant as one actionable line that names the remedy.
 *
 * Lives beside the union it exhausts. The `never` guard in the default branch turns a forgotten
 * variant into a compile error, and that guard only earns its keep while the mapping cannot drift
 * away from the union it mirrors — a variant and its message are one edit, not two.
 *
 * Every boot entry point renders through this one mapping: the TUI boot store and the dev
 * `chat`/`profile`/`run` commands all share the same prerequisites, so a divergent second phrasing
 * of "your proxy is unreachable" would be a difference with no cause behind it.
 */
export function describeBootError(e: HarnessBootError): string {
    switch (e.type) {
        case "harness_config_invalid":
            return `Your \`harness\` config has an invalid field — ${e.issues}. Fix it in config.json and re-run.`;
        case "model_connection_invalid":
            return `Your \`models.connection\` config is invalid — ${e.issues}. Fix it in config.json and re-run.`;
        case "embedding_unresolved":
            return ["Profiling's vector indexing requires an embedder, and none could be resolved from the `embedding` config key.", e.cause.message].join(
                "\n",
            );
        case "embedding_probe_failed":
            return [
                `The configured embedder failed a probe embedding (${e.detail}) — profiling would otherwise fail after the sandbox run already spent its work.`,
                "For `local` mode, re-run `inflexa setup --embeddings local`; for `api-key` mode, check `embedding.apiKey` and `embedding.baseURL` in config.json.",
            ].join("\n");
        case "embedding_dimension_mismatch":
            return [
                `The configured embedding model returns ${e.actual}-dimensional vectors, but the embedder is declared as ${e.expected}-dimensional (\`embedding.dimensions\`).`,
                `Set \`embedding.dimensions\` to ${e.actual} in config.json so the vector indexes are sized to what the model actually emits.`,
            ].join("\n");
        case "skills_dir_missing":
            return `Skills directory not found${e.path ? ` at ${e.path}` : ""}. Set \`harness.skillsDir\` in config.json (a checkout's \`skills/\` tree).`;
        case "refs_dir_invalid":
            return `The \`refs.dir\` path "${e.cause.value}" is relative. The path must be absolute, or start with \`~/\`. Fix it in config.json and re-run.`;
        case "content_materialize_failed":
            return [
                `Could not unpack the bundled skills and report page assets into ${env.contentDir} (${e.cause.type}).`,
                "Ensure the data directory is writable, or point `harness.skillsDir` at your own tree in config.json.",
            ].join("\n");
        case "proxy_key_missing":
            return "Proxy client key not found — run `inflexa setup` to provision the proxy first.";
        case "model_api_key_missing":
            return [
                `A direct model connection needs its API key, but neither \`INFLEXA_MODEL_API_KEY\` nor \`${e.providerVar}\` (the provider-conventional variable) is set.`,
                `Export one (e.g. \`export ${e.providerVar}=…\`) — the key is read from the environment only, never from ${env.configPath}.`,
                RESTART_AFTER_EXPORT,
            ].join("\n");
        case "model_api_key_unusable":
            return [
                `A direct model connection cannot use its API key: ${modelApiKeyRefusalReason(e.cause)}.`,
                `Export the key again with no such character. ${RESTART_AFTER_EXPORT}`,
            ].join("\n");
        case "model_unresolved":
            // `cooling_down` is a temporary all-credential block the proxy recovers from on its own —
            // rendering it as "unreachable" would send the user chasing a container that is fine.
            if (e.cause.type === "cooling_down")
                return "The proxy is briefly refusing your provider credential after upstream errors (it recovers on its own) — wait a moment and retry.";
            return e.cause.type === "no_models"
                ? "The proxy lists no models — authenticate a provider via `inflexa setup`, or set `harness.model` in config.json."
                : `The proxy is unreachable (${e.cause.type === "proxy_unreachable" ? e.cause.detail : e.cause.type}) — is the container running? Try \`inflexa setup\`.`;
        case "model_provider_mismatch":
            return [
                `The proxy's auto-resolved model "${e.model}" does not match the configured provider "${e.provider}", but the chat route is built for that provider.`,
                `Authenticate the "${e.provider}" account via \`inflexa setup\`, or set \`harness.model\` (a model that provider serves) or \`models.connection.provider\` in config.json.`,
            ].join("\n");
        case "model_required":
            return [
                `A direct model connection needs an explicit model for the ${e.agents.join(" and ")} agent${e.agents.length > 1 ? "s" : ""} — there is no proxy \`/models\` to auto-resolve one from.`,
                "Set `harness.model` in config.json (applies to the chat and sandbox roles, and to an observer that follows the chat model), or `models.agents.<role>` per role, to the model id your endpoint serves.",
            ].join("\n");
        case "sandbox_engine_unresolved":
            // The message was built at resolution time against the pinned runtime AND
            // host platform (start the podman machine on macOS; enable `podman.socket`
            // on Linux; or the container-runtime remediation when no runtime resolved),
            // so it already names the exact command to run — surface it verbatim.
            return e.message;
        case "postgres_unavailable":
            return e.cause.message;
        case "runtime_already_active":
            // One DBOS engine with the executor "local" for each machine. The local server holds it, thus the
            // holder is usually the server, and a dev `run --plan` meets this while a server runs. The message
            // cannot tell the two holders apart: this module does not read the discovery file of the client.
            if (e.holderHost !== undefined) {
                return (
                    `Inflexa on the host ${e.holderHost} (pid ${e.holderPid}) holds the harness runtime of this data folder, and only one host can run it.\n` +
                    `  Stop Inflexa on ${e.holderHost} (\`inflexa server stop\` there). If that host is gone, remove the lock file ${instanceLockPath(HARNESS_RUNTIME_LOCK_KEY)}.`
                );
            }
            return (
                `Another \`inflexa\` process (pid ${e.holderPid}) is already running the harness runtime, and only one can run on a machine.\n` +
                "  If it is the Inflexa server (`inflexa server status` shows its pid), stop it with `inflexa server stop`. Otherwise wait for that process to end.\n" +
                `  The lock file is ${instanceLockPath(HARNESS_RUNTIME_LOCK_KEY)}. If no such process runs, remove that file.`
            );
        case "runtime_boot_failed":
            return `Harness runtime failed to boot: ${messageOf(e.cause)}`;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled boot error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** Why the embedding probe failed — a failed/hung embed call vs. a working-but-wrong-width model. */
export type EmbeddingProbeError = { kind: "embed_failed"; detail: string } | { kind: "dimension_mismatch"; expected: number; actual: number };

/** Ceiling on the probe embed. Generous for both realizations: an endpoint round-trip and the local GGUF's one-time model load. */
const PROBE_TIMEOUT_MS = 15_000;

/**
 * Boot-time probe of the resolved embedder. Embeddings are consumed LATE in
 * the profile workflow — after the sandbox agent already spent its LLM budget —
 * and a broken embedder AND a wrong-width model are both fatal there: the
 * per-analysis pgvector index is sized to `provider.dimensions`, so vectors of
 * any other width are rejected at the upsert. One real embed up front converts
 * both expensive late failures into free early ones.
 *
 * The probe goes through the very provider instance the workflow will use —
 * mode-agnostic by construction: for `api-key` it is the real endpoint
 * round-trip; for `local` it loads the GGUF and warms the provider's cached
 * runtime (same process), so the cost is not wasted.
 */
async function probeEmbeddingProvider(provider: EmbeddingProvider): Promise<Result<void, EmbeddingProbeError>> {
    // A minimal local session: the probe is identity-less work and no request
    // headers hook is wired, but the provider (correctly) refuses calls without
    // a session.
    const probeSession: AgentSession = {
        identity: { user: "local", org: "local" },
        scope: { kind: "analysis", analysisId: "embedding-boot-probe", projectId: "embedding-probe" },
        provenance: { agentId: "embedding-boot-probe", callPath: ["embedding-boot-probe"] },
        auth: makeLocalAuth(),
    };
    const checked: Promise<Result<void, EmbeddingProbeError>> = provider.embed(["ping"], probeSession).match(
        (vectors): Result<void, EmbeddingProbeError> => {
            const actual = vectors[0]?.length ?? 0;
            return actual === provider.dimensions ? ok(undefined) : err({ kind: "dimension_mismatch", expected: provider.dimensions, actual });
        },
        (e): Result<void, EmbeddingProbeError> => err({ kind: "embed_failed", detail: e.message }),
    );
    // `EmbeddingProvider.embed` takes no AbortSignal, so a hung call can only be
    // raced, not cancelled — the loser is abandoned, which is fine at boot: on
    // timeout we fail the boot, and on success the process runs long past it.
    const outcome = await withinDeadline(checked, PROBE_TIMEOUT_MS);
    if (outcome.kind === "timeout") {
        return err({
            kind: "embed_failed",
            detail: `no embedding after ${PROBE_TIMEOUT_MS / 1000}s`,
        });
    }
    return outcome.value;
}

/**
 * The pinned container runtime plus the Docker-API socket the sandbox client dials
 * for it. `socketPath` is the socket of the current Docker context or the Podman
 * compat socket, and `undefined` when dockerode keeps its default resolution.
 * `detected` is the executor fact of that engine.
 */
export type ResolvedSandboxEngine = {
    readonly runtime: ContainerRuntime;
    readonly socketPath: string | undefined;
    /** The cores and the memory of the engine. Absent when the engine gave no figures: the budget then keeps the host. */
    readonly capacity?: EngineCapacity;
    readonly detected: DetectedExecutor;
};

/**
 * Pin the container runtime and resolve the Docker-API socket the sandbox client
 * dials for it. `ensureRuntime` probes and may PIN on first use — sanctioned here
 * because boot is a deliberate trigger, the same class as a `sandbox pull`
 * transfer, and it never prompts. The resolved socket is per-boot state (the
 * macOS compat socket moves across machine restarts), so it is returned, never
 * persisted.
 */
async function resolveSandboxEngineOnce(): Promise<Result<ResolvedSandboxEngine, ContainerRuntimeError>> {
    const rtResult = await ensureRuntime();
    if (rtResult.isErr()) return err(rtResult.error);
    const runtime = rtResult.value;
    const socket = await resolveEngineSocket(runtime);
    if (socket.isErr()) return err(socket.error);
    const detected = await resolveSandboxExecutor(runtime);
    if (detected.isErr()) return err(new ContainerRuntimeError(detected.error.message));
    return ok({ runtime, socketPath: socket.value, capacity: await engineCapacity(runtime), detected: detected.value });
}

/**
 * The boot sequence's effectful seams, injectable so the sequencing test runs
 * offline (no Postgres, no proxy, no DBOS). Production callers pass nothing.
 */
export type BootSeams = {
    /**
     * Resolve the pinned container runtime and its sandbox-engine socket. The real
     * seam pins via `ensureRuntime` (which may pin on first use) then resolves the
     * socket off the runtime descriptor; injected so the sequencing test stays
     * offline (no runtime binaries spawned).
     */
    readonly resolveSandboxEngine: () => Promise<Result<ResolvedSandboxEngine, ContainerRuntimeError>>;
    readonly ensurePostgres: () => Promise<Result<PostgresConnection, PostgresError>>;
    /** Construct the sandbox client — a seam so boot tests can inspect the engine config it is wired with. */
    readonly createSandbox: typeof createSandboxClient;
    readonly readKey: () => Promise<Result<string, ChatSetupError>>;
    /**
     * The `direct`-connection secret from the environment, resolved for the connection's configured
     * provider (INFLEXA_MODEL_API_KEY, else the provider-conventional variable); `undefined` when the
     * whole chain resolves nothing, and a refusal for a key that a header cannot carry. Real: {@link resolveModelApiKey}.
     */
    readonly readModelApiKey: (provider: string) => Result<string | undefined, ModelApiKeyRefusal>;
    /** The value of the model key account of the credential store ({@link modelKeySourceOpts}). Real: the read of the store. */
    readonly readStoredModelKey: () => Promise<string | undefined>;
    readonly resolveModel: (apiKey: string) => Promise<Result<string, ChatSetupError>>;
    /** Whether the proxy serves a model. Real: {@link checkModelAccess}. */
    readonly checkModelAccess: (apiKey: string, modelId: string) => Promise<ModelAccess>;
    /** Read the context window of a model, for the provider build to read through {@link probedContextWindow}. Real: {@link probeContextWindow}. */
    readonly probeContextWindow: (model: string) => Promise<ContextWindow>;
    readonly resolveEmbedding: () => Result<EmbeddingProvider, EmbeddingResolveError>;
    /**
     * The harness-owned boot sequence: init state → assert the connection
     * budget → `assembleCoreRuntime` (child-before-parent registration
     * of all five durable workflows) → the embedder's `beforeLaunch` hook →
     * launch DBOS; returns a `{ runtime, shutdown }` handle. The register-before-
     * launch ordering invariant lives in the harness, not here — this root only
     * supplies the deps and the pre-launch hook.
     */
    readonly boot: typeof bootHarness;
    /**
     * Cancel this executor's legacy PENDING `ephemeral:*` rows BEFORE launch.
     * No current workflow registers that prefix; this is an upgrade migration
     * for rows created by older releases.
     */
    readonly sweepEphemeral: typeof sweepEphemeralWorkflows;
    /**
     * Expire asks orphaned by a prior process, run inside `bootHarness`'s
     * `beforeLaunch` hook after state init has created the ask ledger — so a
     * crash-abandoned pending row is marked expired before any new turn can pend
     * one. A seam, like {@link BootSeams.sweepEphemeral}, purely so the offline boot
     * test drives `beforeLaunch` with no live ledger; the real pass is one
     * {@link AskGateway.sweepExpired} query.
     */
    readonly sweepAsks: (gateway: AskGateway) => Promise<number>;
    /**
     * Record the message ids of the history rows that an earlier release wrote, run inside `bootHarness`'s
     * `beforeLaunch` hook after state init has created the tables. A seam, like {@link BootSeams.sweepAsks},
     * purely so the offline boot test drives `beforeLaunch` with no live ledger. Real: {@link backfillMessageIds}.
     */
    readonly backfillMessageIds: typeof backfillMessageIds;
    /** Register the stale-notification sweep scheduled workflow. */
    readonly registerNotificationSweep: (deps: RegisterNotificationSweepDeps) => void;
    readonly probeEmbedding: typeof probeEmbeddingProvider;
};

const realSeams: BootSeams = {
    resolveSandboxEngine: resolveSandboxEngineOnce,
    ensurePostgres: ensurePostgresReady,
    createSandbox: createSandboxClient,
    readKey: readApiKey,
    readModelApiKey: resolveModelApiKey,
    readStoredModelKey: readModelKeyAccount,
    resolveModel: resolveModelId,
    checkModelAccess: (apiKey, modelId) => checkModelAccess(apiKey, modelId, AbortSignal.timeout(ELECTION_TIMEOUT_MS)),
    probeContextWindow: (model) => probeContextWindow(model),
    resolveEmbedding: () => resolveEmbedder(readConfig()),
    boot: bootHarness,
    sweepEphemeral: sweepEphemeralWorkflows,
    sweepAsks: (gateway) => gateway.sweepExpired(),
    backfillMessageIds,
    registerNotificationSweep,
    probeEmbedding: probeEmbeddingProvider,
};

let active: HarnessRuntime | null = null;

// The in-flight boot, memoized so concurrent same-process callers share ONE attempt. `active` only
// covers a COMPLETED boot; this covers the window between the first call and that completion.
let booting: Promise<Result<HarnessRuntime, HarnessBootError>> | null = null;

/** The booted runtime, if any — passive callers (status views) may read, never boot. */
export function activeHarnessRuntime(): HarnessRuntime | null {
    return active;
}

/** Test hook: drop the singleton without shutting anything down. Test-only. */
export function __resetHarnessRuntimeForTest(): void {
    active = null;
    booting = null;
    // Detach any switch controller a prior boot test installed, so its bus subscription + gauge state do
    // not leak into the next test.
    clearAgentSwitch();
}

/**
 * Boot (or return) the embedded harness runtime. Idempotent per process, guarded on two levels: a
 * COMPLETED boot short-circuits on {@link active}; an IN-FLIGHT boot is memoized on `booting` so
 * overlapping same-process callers share the one attempt (its registration cohort and its lock
 * acquisition) rather than racing a second DBOS registration. `booting` clears when the attempt settles
 * — a success is thereafter served by `active`, a failure is free to retry. The heavy lifting lives in
 * {@link bootHarnessRuntimeOnce}.
 */
export function bootHarnessRuntime(
    options: {
        seams?: Partial<BootSeams>;
        config?: ResolvedHarnessConfig;
        connection?: ResolvedModelConnection;
        efforts?: Readonly<Record<AgentName, AgentEffort>>;
        /**
         * The hosted view of a report page. Only a host that serves the page passes it, the local server. A
         * runtime that no server holds binds none, because a grant would name a page that no route serves.
         */
        makeSessionPagePublisher?: MakeSessionPagePublisher;
        /** Queue the pass of a source that the agent attached. Only the local server passes it, because only it holds the queues of the sources. */
        queueSourcePass?: (sourceId: string) => void;
    } = {},
): Promise<Result<HarnessRuntime, HarnessBootError>> {
    if (active) return Promise.resolve(ok(active));
    if (booting) return booting;
    const attempt = bootHarnessRuntimeOnce(
        { ...realSeams, ...options.seams },
        options.config ?? resolveHarnessConfig(),
        options.connection ?? resolveModelConnection(),
        options.efforts ?? resolveAgentEfforts(),
        options.makeSessionPagePublisher,
        options.queueSourcePass,
    );
    booting = attempt;
    void attempt.finally(() => {
        booting = null;
    });
    return attempt;
}

/**
 * The `fetch` shape the harness provider config accepts (its `FetchLike`). Redeclared here because the
 * harness does not export the alias; assigning our function to `config.fetch` structurally checks it.
 */
type InjectingFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The apiKey handed to the AI SDK when a credential SOURCE is configured: never sent (the injecting fetch
 * overwrites the auth header per request), but the SDK requires a non-empty string and the token is minted
 * lazily, not known here. See {@link buildAuthInjectingFetch}.
 */
const CREDENTIAL_PLACEHOLDER_API_KEY = "inflexa-credential-source-placeholder";

/** The chat credential of a connection: the key that the SDK sends, and the source that an injecting fetch reads, when one is configured. */
export type ChatCredential = { readonly apiKey: string; readonly source?: CredentialSource };

/**
 * Resolve the chat credential of a connection. cliproxy discovers the minted proxy client key. direct reads a
 * configured credential source, else the env key of its provider, and never touches the proxy.
 */
export async function resolveChatCredential(
    connection: ResolvedModelConnection,
    seams: Pick<BootSeams, "readKey" | "readModelApiKey" | "readStoredModelKey">,
): Promise<Result<ChatCredential, HarnessBootError>> {
    if (connection.mode === "cliproxy") {
        const keyResult = await seams.readKey();
        return keyResult.isErr() ? err({ type: "proxy_key_missing", cause: keyResult.error }) : ok({ apiKey: keyResult.value });
    }
    if (connection.auth !== undefined)
        return ok({
            apiKey: CREDENTIAL_PLACEHOLDER_API_KEY,
            source: createCredentialSource(connection.auth, modelKeySourceOpts(connection, seams.readStoredModelKey)),
        });
    const read = seams.readModelApiKey(connection.provider);
    if (read.isErr()) return err({ type: "model_api_key_unusable", cause: read.error });
    const key = read.value;
    // Name the provider-conventional variable tried alongside the override, so the failure names both env vars.
    if (key === undefined)
        return err({
            type: "model_api_key_missing",
            providerVar: providerApiKeyVar(connection.provider),
        });
    return ok({ apiKey: key });
}

/**
 * The model resolver of each agent. An agent runs the model of its {@link savedModelChoice}. Auto, and no choice under
 * a cliproxy connection, run the auto-resolved id of the proxy (the `/models` ranking). direct has no such id, thus an
 * agent with no choice resolves to `model_required`.
 *
 * The cliproxy auto-default is memoized: when several agents fall through to it (the common no-`agents`
 * config), the proxy's `/models` is hit ONCE and the provider-family guard runs once. The guard applies ONLY
 * to that auto-resolved id — an explicit agent override or `harness.model` is trusted (it may be a proxy alias
 * resolving to the right family). `modelMatchesProvider` reads the family table provider→family ONLY (a sanity
 * check, never id→provider identity); with the default provider `anthropic` only Claude-family ids pass. The
 * PROMISE is memoized, thus agents that resolve concurrently still share the one fetch.
 */
export function createAgentModelResolver(
    connection: ResolvedModelConnection,
    configModel: string | null,
    apiKey: string,
    resolveModel: BootSeams["resolveModel"],
): (agent: AgentName) => Promise<Result<string, HarnessBootError>> {
    let cliproxyAutoDefault: Promise<Result<string, HarnessBootError>> | null = null;
    return async (agent) => {
        const choice = savedModelChoice(connection, configModel, agent);
        if (typeof choice === "string") return ok(choice);
        if (connection.mode === "direct") return err({ type: "model_required", agents: [agent] });
        cliproxyAutoDefault ??= electProxyModel(connection.provider, apiKey, resolveModel);
        return cliproxyAutoDefault;
    };
}

/** The model that the proxy elects, when it is a model of `provider`. */
async function electProxyModel(provider: string, apiKey: string, resolveModel: BootSeams["resolveModel"]): Promise<Result<string, HarnessBootError>> {
    const elected = await resolveModel(apiKey);
    if (elected.isErr()) return err({ type: "model_unresolved", cause: elected.error });
    const model = elected.value;
    return modelMatchesProvider(provider, model) ? ok(model) : err({ type: "model_provider_mismatch", provider, model });
}

/** Upper bound on an election for a choice of a person, who waits for the answer. */
const ELECTION_TIMEOUT_MS = 10_000;

/** What {@link electAutoModel} reads from the proxy. Tests replace each one. */
export type ElectionOpts = { readonly readKey: BootSeams["readKey"]; readonly resolveModel: BootSeams["resolveModel"] };

/** The production {@link ElectionOpts}. */
export const DEFAULT_ELECTION_OPTS: ElectionOpts = {
    readKey: readApiKey,
    resolveModel: (apiKey) => resolveModelId(apiKey, AbortSignal.timeout(ELECTION_TIMEOUT_MS)),
};

/**
 * The model that an Auto agent runs now: the election of the proxy, with the process cache and the provider check of
 * the boot. A switch to Auto on a live runtime needs the id before it saves the choice.
 */
export async function electAutoModel(opts: ElectionOpts = DEFAULT_ELECTION_OPTS): Promise<Result<string, HarnessBootError>> {
    const key = await opts.readKey();
    if (key.isErr()) return err({ type: "proxy_key_missing", cause: key.error });
    return electProxyModel(resolveModelConnection().provider, key.value, opts.resolveModel);
}

/**
 * The harness provider config of one agent selection over a resolved connection. cliproxy resolves to the
 * Anthropic kind at the owned proxy URL with the proxy client key. direct resolves to the configured protocol
 * kind at the configured endpoint. The harness owns the transport lift for a long request, thus the CLI adds
 * no wrapper of its own: it supplies the connection values and the auth-injecting `fetch` only.
 */
export function agentProviderConfig(args: {
    readonly connection: ResolvedModelConnection;
    readonly selection: AgentSelection;
    readonly apiKey: string;
    readonly fetch?: ReturnType<typeof buildAuthInjectingFetch>;
}): AiSdkProviderConfig {
    const { connection, apiKey, fetch } = args;
    const { model, effort } = args.selection;
    // The request bounds the harness enforces and advertises: the per-attempt idle guard and the retry
    // limit. The helper spreads a field only when it is present, so an absent config field yields an
    // absent provider field, and the harness then keeps its own default.
    const requestBounds = pickRequestBounds(connection);
    const fallbacks = connection.fallbacks === undefined ? {} : { fallbacks: connection.fallbacks };
    // `imageToolResults` is a fact about the endpoint, thus each arm states its own value. The proxy
    // sends each request to the account that `inflexa setup` authenticated. A Claude account gets the
    // Messages body with no translation, thus an image block inside a `tool_result` reaches the model.
    // An account of a different vendor gets a translated body, and that wire carries no picture inside a
    // tool result. Without the picture, the report agent cannot see the page that it renders. A direct
    // endpoint with the Anthropic protocol speaks the Messages wire, which renders an image block
    // inside a `tool_result`, and the Responses wire of the `openai` protocol renders one inside a
    // function-call output. The chat-completions wire carries a tool result as text, unless the
    // connection states that the endpoint takes a tool message of parts. The harness then sets the
    // capability from that flag.
    if (connection.mode === "cliproxy") {
        return {
            kind: "anthropic",
            baseURL: env.cliproxyApiUrl,
            apiKey,
            model,
            reasoning: effort,
            capabilities: { toolCalling: true, imageToolResults: connection.provider === "anthropic" },
            ...requestBounds,
            ...fallbacks,
        };
    }
    // A direct endpoint can serve a model with a small window. The configured value wins over the probed one.
    const window = connection.contextWindow ?? probedContextWindow(model);
    const contextWindow = window === undefined ? {} : { contextWindow: window };
    return connection.protocol === "anthropic"
        ? {
              kind: "anthropic",
              baseURL: connection.baseURL,
              apiKey,
              model,
              reasoning: effort,
              fetch,
              capabilities: { toolCalling: true, imageToolResults: true, ...contextWindow },
              ...requestBounds,
              ...fallbacks,
          }
        : connection.protocol === "openai"
          ? {
                kind: "openai",
                baseURL: connection.baseURL,
                apiKey,
                model,
                reasoning: effort,
                fetch,
                capabilities: { toolCalling: true, imageToolResults: true, ...contextWindow },
                ...requestBounds,
            }
          : {
                kind: "openai-compatible",
                name: connection.provider,
                baseURL: connection.baseURL,
                apiKey,
                model,
                reasoning: effort,
                fetch,
                supportsMultiPartToolContent: connection.supportsMultiPartToolContent,
                capabilities: { toolCalling: true, ...contextWindow },
                ...requestBounds,
            };
}

/**
 * Apply a resolved credential to an outgoing request's headers per scheme, replacing whatever the AI SDK
 * derived from the placeholder apiKey. Each branch strips the OTHER scheme's placeholder header so a stale
 * one never rides along: `bearer` deletes the SDK's `x-api-key` and sets `Authorization: Bearer` (this is
 * what delivers a bearer over the anthropic wire); `x-api-key` deletes the SDK's `Authorization` and sets
 * the header the Anthropic Messages API reads (an openai-compatible endpoint derives a Bearer placeholder).
 */
function applyCredential(headers: Headers, cred: Credential): void {
    if (cred.scheme === "bearer") {
        headers.delete("x-api-key");
        headers.set("authorization", `Bearer ${cred.token}`);
    } else {
        headers.delete("authorization");
        headers.set("x-api-key", cred.token);
    }
}

/**
 * Build the `fetch` the CLI passes as the harness provider's `config.fetch` when a credential source is
 * configured. Per request it resolves the (cached) credential, rewrites the auth header per scheme, and
 * calls `underlying`. On an HTTP 401 it force-refreshes and retries EXACTLY once; a second 401 or a refresh
 * failure surfaces unchanged. A resolution failure REJECTS the fetch (its throwing contract). The harness logs
 * the rejection, and the turn gets only the kind of the failure. `underlying` is injectable for tests.
 */
export function buildAuthInjectingFetch(source: CredentialSource, underlying: InjectingFetch = fetch): InjectingFetch & Pick<typeof fetch, "preconnect"> {
    const attempt = (input: string | URL | Request, init: RequestInit | undefined, cred: Credential): Promise<Response> => {
        // A fresh Headers per attempt, seeded from the ORIGINAL init, so a retry never inherits the prior
        // attempt's rewrite — each attempt applies the (possibly refreshed) credential from a clean base.
        const headers = new Headers(init?.headers);
        applyCredential(headers, cred);
        return underlying(input, { ...init, headers });
    };
    const inject = async (input: string | URL | Request, init: RequestInit | undefined): Promise<Response> => {
        const first = await source.get();
        // A failed credential resolution can only surface through fetch's throwing contract. The harness logs this
        // message, thus it holds no output of a helper command.
        if (first.isErr()) throw new Error(`model credential unavailable: ${credentialErrorMessage(first.error, "hide")}`);
        const response = await attempt(input, init, first.value);
        if (response.status !== 401) return response;
        const refreshed = await source.forceRefresh();
        // Refresh failed ⇒ return the original 401 so the SDK surfaces the auth rejection, not the refresh error.
        if (refreshed.isErr()) return response;
        return attempt(input, init, refreshed.value);
    };
    // The harness `config.fetch` option is `typeof fetch`, whose Bun declaration carries a required
    // `preconnect` member, so the wrapper carries the member of the global fetch.
    return Object.assign(inject, { preconnect: fetch.preconnect });
}

/** The user of the run session of the profile of a source: no person runs it. */
export const SOURCE_PROFILE_USER = "inflexa-source-profile";

/** The local run authorizer, with the user {@link SOURCE_PROFILE_USER} for a source scope. */
export function cliRunAuthorizer(): RunAuthorizer {
    const local = createLocalRunAuthorizer();
    return {
        ...local,
        authorize: (input) =>
            local.authorize(input).map((session) => (input.scope.kind === "index_root" ? { ...session, identity: { user: SOURCE_PROFILE_USER, org: "local" } } : session)),
    };
}

/**
 * The id of the package farm of a resource: the analysis id, or `source-{id}` for a source. The channels share the package
 * store, but each channel has its own database, thus a source id of one channel never names a source of the other.
 */
export function farmIdOf(resource: ResourceCoordinates): string {
    switch (resource.resourceType) {
        case "analysis":
            return resource.resourceId;
        case "index_root":
            return `source-${resource.resourceId}`;
        default: {
            const exhaustive: never = resource.resourceType;
            throw new Error(`unhandled resource type: ${String(exhaustive)}`);
        }
    }
}

/**
 * The page-asset lookup of the report preview, bound over the materialized assets directory.
 *
 * A compiled binary carries no `node_modules` tree, thus the module resolution that the preview tool does
 * by default finds no source. The materialization stages each manifest file under one directory by its own
 * name, thus the lookup maps a specifier onto its staged file. The manifest of the harness is the single
 * source of the pair, thus no file name lives here.
 */
export function makeReportPageAssetLookup(assetsDir: string): ResolvePageAsset {
    const stagedBySpecifier = new Map<string, string>();
    for (const asset of PAGE_ASSETS) {
        stagedBySpecifier.set(asset.specifier, asset.file);
    }
    return (specifier: string): string => {
        const file = stagedBySpecifier.get(specifier);
        // A throw, and not a Result: the preview tool wraps each call to this seam in its own guard, and it
        // turns the throw into a typed outcome of the tool. Thus the throw is the protocol of the seam. A
        // specifier that the manifest does not carry is a fault of the build, not a condition of the run.
        if (file === undefined) throw new Error(`unknown report page asset specifier: ${specifier}`);
        return join(assetsDir, file);
    };
}

/**
 * One outcome of the farm-extension seam, with the host remedy of a pool miss
 * on it. Every other outcome rides through untouched.
 *
 * The harness names no remedy by design, thus the launch refusal renders what
 * this wrapper writes. A host row wins: an acquisition that already runs is the
 * true state of the query, and "launch again when it lands" is the whole
 * answer. The classification takes the QUERY and not the spelling, because a
 * Python flight for `seurat` must not answer an R miss of `Seurat`.
 *
 * An unknown name carries the store-add ask, and the suggestion of the
 * resolution leads it. The seam sets that suggestion when exactly one R
 * identity of the pool folds onto the query: the pool holds the package under
 * another spelling, thus an acquisition would be wasted work.
 */
export function withPoolMissRemedy(outcome: PackageRequestOutcome, query: PackageQuery): PackageRequestOutcome {
    if (outcome.kind !== "absent") return outcome;
    const classified = classifyPoolMiss(query);
    const ask = outcome.acquisitionPossible ? `the pool does not hold it — run \`inflexa store add ${outcome.spelling}\` to acquire it` : undefined;
    const unknown = [outcome.detail, ask].filter((part) => part !== undefined).join("; ");
    const detail = classified ?? (unknown === "" ? undefined : unknown);
    return detail === undefined ? outcome : { ...outcome, detail };
}

/**
 * One boot attempt, run under the {@link bootHarnessRuntime} in-flight guard.
 * This root resolves the host-specific inputs — prerequisites → Postgres
 * readiness → providers/models → instance lock → pool — then
 * hands them to the harness's `bootHarness` (via the `boot` seam), which owns the
 * ordered tail: init state → connection budget → assemble the
 * cohort → the embedder's `beforeLaunch` hook (ephemeral sweep, agent-switch
 * install, sandbox-hygiene crons) → DBOS launch. The shutdown hook is registered
 * once, on success, and drives the boot handle's graceful-shutdown sequence.
 */
async function bootHarnessRuntimeOnce(
    seams: BootSeams,
    cfg: ResolvedHarnessConfig,
    connection: ResolvedModelConnection,
    efforts: Readonly<Record<AgentName, AgentEffort>>,
    makeSessionPagePublisher: MakeSessionPagePublisher | undefined,
    queueSourcePass: ((sourceId: string) => void) | undefined,
): Promise<Result<HarnessRuntime, HarnessBootError>> {
    const logger = harnessLogger("harness");

    // A `harness` config block that was present but failed validation: report the
    // offending fields, not a misleading downstream error. Checked first so a bad
    // `skillsDir` type never surfaces as "embedding not configured".
    if (cfg.configError) return err({ type: "harness_config_invalid", issues: cfg.configError.issues });
    // Likewise a malformed `models.connection` block: report it rather than booting
    // against the silently-substituted default connection.
    if (connection.configError) return err({ type: "model_connection_invalid", issues: connection.configError.issues });

    // A release binary ships skills/assets embedded, not on disk: materialize them (idempotent) to
    // the hash-keyed content dir that cfg.skillsDir already resolves to in a release build,
    // BEFORE the prerequisite gates below, so those gates find a populated tree. Gated to release — a dev
    // run resolves the skills to the repo checkout and must not touch the embedded archive. The dynamic import
    // keeps content.ts (and its embedded pack, absent from a dev checkout) out of a dev module graph.
    //
    // The extract is the one proof that the assets are on disk, thus the returned path is what the boot
    // binds the page-asset lookup over. It stays null in a dev run, where the harness installation on disk
    // answers each specifier and the preview tool needs no bound lookup.
    let assetsDir: string | null = null;
    if (!env.isDevelopment) {
        const { ensureBundledContent } = await import("./content.ts");
        const materialized = ensureBundledContent();
        if (materialized.isErr()) return err({ type: "content_materialize_failed", cause: materialized.error });
        assetsDir = materialized.value.assetsDir;
    }

    // Prerequisites that no amount of booting can heal — checked before any
    // side effect so a misconfigured run costs nothing. The embedder comes from
    // the top-level `embedding` config key (the single embedding surface,
    // written by `inflexa setup --embeddings`), never from the chat proxy: the
    // proxy fronts OAuth chat providers and serves no embeddings route.
    if (cfg.skillsDir === null || !existsSync(cfg.skillsDir)) {
        return err({ type: "skills_dir_missing", path: cfg.skillsDir });
    }
    const builtinSkillsDir = cfg.skillsDir;
    const refsDirResult = resolveRefsDir();
    if (refsDirResult.isErr()) return err({ type: "refs_dir_invalid", cause: refsDirResult.error });
    const refsDir = refsDirResult.value;
    const embedderResult = seams.resolveEmbedding();
    if (embedderResult.isErr()) return err({ type: "embedding_unresolved", cause: embedderResult.error });
    const embedding = embedderResult.value;

    // The chat credential is mode-specific: cliproxy discovers the minted proxy client key (and contacts the
    // proxy for auto-resolve below); direct reads the env key OR a configured credential source, and NEVER
    // touches the proxy. Resolved before the probe so a missing credential fails as cheaply as before.
    //
    // Precedence in direct mode (spec): a configured `auth` block WINS — resolved lazily at the wire via the
    // injecting fetch, so `providerApiKey` is a placeholder and boot does not run the command (setup probed it).
    // Otherwise the static env key ({@link resolveModelApiKey}, via the injectable seam) is passed as `apiKey`
    // exactly as before — the AI SDK sends it as the wire's conventional header, no injecting fetch — and its
    // absence fails boot up front.
    const credential = await resolveChatCredential(connection, seams);
    if (credential.isErr()) return err(credential.error);
    const providerApiKey = credential.value.apiKey;
    const credentialSource = credential.value.source;

    // Probe the resolved embedder before anything expensive: embeddings are
    // consumed LATE in the profile workflow (after the sandbox agent spent its
    // LLM budget) and a broken embedder is fatal there, so one real embed is
    // verified while failure is still free.
    const probeResult = await seams.probeEmbedding(embedding);
    if (probeResult.isErr()) {
        const e = probeResult.error;
        return e.kind === "dimension_mismatch"
            ? err({ type: "embedding_dimension_mismatch", expected: e.expected, actual: e.actual })
            : err({ type: "embedding_probe_failed", detail: e.detail });
    }

    // Direct mode has no auto-default: any agent lacking BOTH its own override and `harness.model` is
    // unresolvable. Enumerate them into ONE actionable `model_required` naming every failing agent,
    // before touching the proxy — direct users name the model their endpoint serves.
    if (connection.mode === "direct") {
        const unresolved = agentsWithNoChoice(connection, cfg.model);
        if (unresolved.length > 0) return err({ type: "model_required", agents: unresolved });
    }

    const resolveAgentModel = createAgentModelResolver(connection, cfg.model, providerApiKey, seams.resolveModel);

    const conversationResolved = await resolveAgentModel("conversation");
    if (conversationResolved.isErr()) return err(conversationResolved.error);
    const sandboxResolved = await resolveAgentModel("sandbox");
    if (sandboxResolved.isErr()) return err(sandboxResolved.error);
    const observerResolved = await resolveAgentModel("observer");
    if (observerResolved.isErr()) return err(observerResolved.error);
    const conversationModel = conversationResolved.value;
    const sandboxModel = sandboxResolved.value;
    let observerModel = observerResolved.value;
    // The default of a proxy observer is a guess from the provider. Only a definite `not_found` moves it, as in the election.
    const observerDefault = connection.mode === "cliproxy" && typeof connection.agents.observer !== "string" && !observerFollowsChat(connection);
    if (observerDefault && (await seams.checkModelAccess(providerApiKey, observerModel)) === "not_found") {
        logger.warn("the proxy does not serve the small model of the provider, thus the observer runs the chat model", {
            observerModel,
            chatModel: conversationModel,
        });
        observerModel = conversationModel;
    }
    // Only a chat thread compacts, thus only the window of the chat model caps the hard cap. A model switch probes in the
    // agents route, before the rebuild of the provider.
    await seams.probeContextWindow(conversationModel);

    // Resolve the pinned container runtime and the Docker-API socket the sandbox
    // client will dial, BEFORE Postgres (which is provisioned on that same runtime)
    // and every durable side effect. A stopped podman machine then fails boot for
    // free with an actionable message instead of surfacing as an opaque dockerode
    // ECONNREFUSED mid-run. The image transfers and the `ensureSandboxImage` gate
    // resolve the engine through this same pin, so pull, gate, and create target
    // ONE engine by construction.
    const engineResult = await seams.resolveSandboxEngine();
    if (engineResult.isErr()) return err({ type: "sandbox_engine_unresolved", message: engineResult.error.message });
    const { runtime: pinnedRuntime, socketPath: engineSocketPath, detected } = engineResult.value;
    const resourcePolicy = clampPolicyToEngine(cfg.resourcePolicy, engineResult.value.capacity);
    if (detected.executor.kind === "rootless-podman" && detected.executor.keepId === "unsupported") {
        logger.warn(
            `Podman ${detected.podmanVersion ?? "(no version)"} is older than 4.3 and has no keep-id user mapping, thus a sandbox runs as uid 1000 with a world-writable step tree and cannot read a file that only you can read — upgrade Podman to 4.3 or later`,
            { podmanVersion: detected.podmanVersion },
        );
    } else if (detected.executor.kind === "rootless-podman" && detected.executor.keepId === "user") {
        logger.warn(
            `Podman ${detected.podmanVersion ?? "(no version)"} does not keep your supplementary groups for a sandbox: its Docker-compat API reads no container annotation before Podman 5.1, thus a sandbox under rootless Podman cannot read the data of a project group — use Podman 5.1 or later, or rootful Docker`,
            { podmanVersion: detected.podmanVersion },
        );
    } else if (detected.executor.kind === "rootless-podman" && detected.ociRuntime !== "crun") {
        logger.warn(
            'the OCI runtime of rootless Podman is not crun, thus a sandbox gets no supplementary group of the user and cannot read the data of a project group — set runtime = "crun" in containers.conf',
            { ociRuntime: detected.ociRuntime },
        );
    }

    const pgResult = await seams.ensurePostgres();
    if (pgResult.isErr()) return err({ type: "postgres_unavailable", cause: pgResult.error });
    const conn = pgResult.value;

    // The `inflexa.lock` of the farm of each analysis — the inventory of what a sandbox
    // of that analysis can import. One runtime serves each analysis of the machine, thus
    // the harness resolves the path with the resource of each session. The tool
    // re-reads the file per call, so a farm that grows mid-session reaches the next call.
    const farmLockFile = (resource: ResourceCoordinates): string => join(analysisFarmPath(env.packageStoreDir, farmIdOf(resource)), "inflexa.lock");

    // The image inventory record the catalog build packs at the store root, beside the graph.
    // The path is static, thus the boot stats nothing: the tool re-reads the file per call, so a
    // catalog download that lands mid-session reaches the next call, and a store from before the
    // record merges nothing and leaves the report on the farm tracks alone.
    const imagePackagesFile = join(env.packageStoreDir, IMAGE_PACKAGES_FILE);

    // Serialize the DBOS-owning section: every process launches DBOS as executor
    // "local", so a second concurrent boot's launch-time recovery would adopt and
    // re-run this one's in-flight workflows. A stable executor id is required for
    // crash recovery (a killed run resumes on the next boot), so we exclude
    // concurrent runtimes with an advisory lock rather than randomizing the id; a
    // hard-killed prior holder's lock is reclaimed by pid, so it never wedges boot.
    const lock = acquireInstanceLock(HARNESS_RUNTIME_LOCK_KEY);
    if (!lock.acquired) {
        return err(
            lock.holderHost === undefined
                ? { type: "runtime_already_active", holderPid: lock.holderPid }
                : { type: "runtime_already_active", holderPid: lock.holderPid, holderHost: lock.holderHost },
        );
    }

    // Registration + launch throw on failure (DBOS SDK contract) — bridge to
    // Result and release the runtime lock so a failed boot leaves nothing held.
    let pool: Pool | null = null;
    try {
        pool = createPool({
            host: conn.host,
            port: String(conn.port),
            database: conn.database,
            user: conn.user,
            password: conn.password,
            sslMode: "disable",
        });

        const resolveWorkspaceRoot = resolveWorkspaceRootPort;
        const resolveProjectView = resolveProjectViewPort;

        // Shared backends built ONCE so the profile workflow, the sandbox-step
        // child, the execute-analysis parent, and the conversation agent all close
        // over the SAME instances — EXCEPT the chat
        // provider, which splits per user-facing agent below. The embedding provider is
        // NOT built here — it was resolved up-front (`embedding`, via the
        // resolveEmbedding seam) and is threaded through unchanged, so every path shares
        // the one resolved instance. `cfg.skillsDir` is non-null
        // here — the pre-flight above returned if it was null.
        //
        // One provider instance per DISTINCT resolved agent model over the SHARED
        // connection: the wire model is baked into each `ChatProvider`
        // at construction (`bind` takes no model), so roles on different
        // models mean distinct instances — while coincident roles share one inner
        // referentially, which is the common no-`agents` config (one provider). One
        // construction path for both connection modes: the
        // resolved connection + a bound model becomes an `AiSdkProviderConfig`. cliproxy
        // resolves to the Anthropic kind at the owned proxy URL with the proxy client key
        // — the kind/baseURL/apiKey/model shape of the `anthropic` arm of the harness's
        // `AiSdkProviderConfig`, so the proxy path takes the bare-Anthropic connection
        // route through the harness. The capabilities are per-arm (below). direct resolves
        // to the configured protocol kind at the configured endpoint with the env secret.
        // The auth-injecting fetch, present only when the connection gives a credential source. One
        // instance serves each per-model provider over this connection. Thus each agent shares the same
        // cached token and the same refresh. cliproxy and the static env key install nothing, because the
        // SDK sends that key as it is.
        const authFetch = credentialSource !== undefined ? buildAuthInjectingFetch(credentialSource) : undefined;
        const providerConfigFor = (selection: AgentSelection): AiSdkProviderConfig =>
            agentProviderConfig({
                connection,
                selection,
                apiKey: providerApiKey,
                fetch: authFetch,
            });
        // The logger is what makes the retry envelope visible. It backs off up to 10 times
        // at up to 30s a wait, so a provider outage shows up as minutes of apparent silence
        // inside one tool call — indistinguishable, without these records, from a model
        // thinking hard about a hard question.
        const buildProvider = (selection: AgentSelection): ChatProvider => createConfiguredAiSdkProvider({ config: providerConfigFor(selection), logger });
        // Coincident role selections share one INNER instance. The effort is part of the key, because
        // the provider bakes it in at construction. Each role still gets
        // its own swappable handle below, so switching one never repoints another.
        const providerBySelection = new Map<string, ChatProvider>();
        const innerFor = (selection: AgentSelection): ChatProvider => {
            const key = `${selection.model} ${selection.effort}`;
            const existing = providerBySelection.get(key);
            if (existing) return existing;
            const created = buildProvider(selection);
            providerBySelection.set(key, created);
            return created;
        };
        const conversationSelection: AgentSelection = {
            model: conversationModel,
            effort: efforts.conversation,
        };
        const sandboxSelection: AgentSelection = { model: sandboxModel, effort: efforts.sandbox };
        const observerSelection: AgentSelection = { model: observerModel, effort: efforts.observer };
        const conversationInner = innerFor(conversationSelection);
        const sandboxInner = innerFor(sandboxSelection);
        const observerInner = innerFor(observerSelection);
        // Each agent gets its OWN swappable handle even when the inners coincide, so a later switch of one
        // agent re-points only that agent. The handle is the stable reference every
        // consumer captures — the run-engine deps bundles, the conversation agent's sub-agents, and the
        // chat-turn deps — so swapping its inner at the idle transition reaches them all at once.
        const conversationProvider = createSwappableProvider(conversationInner);
        const sandboxProvider = createSwappableProvider(sandboxInner);
        const observerProvider = createSwappableProvider(observerInner);
        const conversationBackend: AgentBackend = {
            provider: conversationProvider,
            model: conversationModel,
        };
        const sandboxBackend: AgentBackend = { provider: sandboxProvider, model: sandboxModel };
        // Docker resolves to no socket path. For a docker pin the key stays absent, so dockerode keeps its
        // default socket resolution (including any DOCKER_HOST the user relies on).
        const engineOptions: { engineSocketPath?: string } = {};
        // Pull (`ensureSandboxImage`) and create must target the SAME engine, so dial the socket resolved
        // for the pinned runtime.
        if (engineSocketPath !== undefined) engineOptions.engineSocketPath = engineSocketPath;
        const sandboxClient = seams.createSandbox({
            // Podman speaks the Docker API, so the harness's dockerode-based `docker`
            // backend drives it unchanged — the only divergence is the *socket* it
            // dials (supplied below), not the backend kind. (`k8s` is a managed-embedder
            // concern, never selected here.)
            env: { backend: "docker", namespace: "" },
            // The runtime image bakes no R library and no Python library (the multi-arch
            // image resolves the host arch at pull time, so no container platform is
            // forced). The packages come from the store binds below.
            image: cfg.sandboxImage,
            // The store root passes for EVERY sandbox, exactly as `refStorePath` below
            // does. No configuration value suppresses it: a sandbox with no store mounted
            // can import nothing, thus there is no state in which withholding the root is
            // correct. The root is the fixed CLI-owned `env.packageStoreDir`, so the
            // store commands write where boot reads. The harness bind-mounts it read-only
            // at `/mnt/libs`, and it re-checks the store at every sandbox creation.
            libStorePath: env.packageStoreDir,
            // The farm-source seam: the harness learns the farm of a sandbox only
            // through this call, at every `createSandbox`. A missing farm is the
            // pre-release discriminator, and the resolver is the heal backstop: it
            // composes the FULL farm from the catalog closure, thus a pre-release
            // analysis keeps the everything-available reach of the old images.
            farmSource: {
                kind: "per-analysis",
                resolve: (resource) => resolveAnalysisFarm(env.packageStoreDir, farmIdOf(resource)),
            },
            // The published image owns the interpreters, conda, and Node. The declared
            // value keys the resolver env and the orient-core prompt text of the harness.
            toolchainSource: "image",
            // Pass the configured store location unconditionally: the sandbox backend
            // re-checks this path's existence at every sandbox creation and mounts it
            // only when it is a real directory then. So a store installed mid-session
            // (e.g. a reference download during a chat) reaches the next sandbox with no
            // restart. A boot-time existence gate here would freeze the cold-start state
            // for the whole process lifetime and defeat that re-check.
            refStorePath: refsDir,
            resourceLimits: resourcePolicy.perStep,
            // The docker backend's diagnostics (lib-store degradation, recovery
            // adoption) are observable only through this seam — unset, they fall to
            // the harness's noop logger and vanish.
            logger,
            // The engine runs on this machine, thus the CLI detects the executor fact here. The harness
            // selects the workload user from it.
            executor: detected.executor,
            ...engineOptions,
        });
        const workspaceFs = createWorkspaceFilesystem({ resolveWorkspaceRoot, resolveProjectView });
        // One authorizer instance, shared by the parent workflow's terminal revoke,
        // the run-trigger flow's async-edge authorize, AND the conversation agent's
        // execute_analysis tool (the local realization is stateless, so
        // sharing is purely to avoid duplication).
        const runAuthorizer = cliRunAuthorizer();
        // One launcher instance, shared by the conversation agent's execute_analysis
        // tool (wired through the conversation bundle) and the file-replay run
        // trigger (`runTriggerDeps`) — same reasoning as the shared authorizer: a
        // single seam realization drives every durable-run launch on this analysis.
        const runLauncher = createDbosRunLauncher({ pool, logger });
        // The ask-expiry sweep runs in `beforeLaunch` below, once state init has created the ledger.
        // The core runtime and its gateway do not exist before the boot returns, thus the sweep takes a
        // gateway of its own. The gateway keeps no state outside the ledger, thus the rows that this
        // sweep expires are the rows that the gateway of the runtime reads.
        const sweepGateway = createAskGateway({ pool });
        // ONE usage recorder for the whole runtime, handed to `assembleCoreRuntime` below, which stamps
        // it onto the conversation agent, every workflow deps bag it registers, and the chat-turn deps
        // (`CoreRuntime.chatTurns`). There is no per-turn or per-call construction: a second instance
        // would be a second writer of the same table with nothing to gain from the split.
        const usageRecorder = createUsageRecorder();

        // ONE holder of the sandbox agent's provenance emitters, stamped WITH the boot `{provider}/{model}`
        // name and injected as STABLE delegating handles into the run-engine deps bundles below. The
        // registered workflows hold these identities for the runtime's life; a live sandbox-model switch
        // re-points only the cli-owned inner behind them via `emitters.swap`, so
        // no harness-held object is mutated and the swap lands regardless of the workflows' read discipline.
        const emitters = createSwappableSandboxEmitters(`${connection.provider}/${sandboxModel}`);
        // The ONE provenance seam of this boot: the run emit is the holder's stable handle, the
        // session emit names the model that drove each act, and the read gives the recorded document
        // back. The conversation agent is the one that drives a report session, thus the source reads
        // the agent switch AT ACT TIME: a live model change re-stamps every later act, the way a swap
        // re-stamps the sandbox emitters. The boot model answers while the switch names nothing, thus
        // an act that lands before the first swap still names the model that did it. The provider slug
        // is the connection's, and a swap changes only the model half.
        const provenance = createProvenanceSeam({
            emitters,
            sessionModel: () => `${connection.provider}/${currentAgentModels().conversation || conversationModel}`,
        });
        // Install it before the cohort assembles. The run-engine deps read the installed seam as they
        // are built, and the chat turn reads it at each turn, thus one object answers each surface and
        // a created session carries one claim whichever surface drives it.
        installProvenanceSeam(provenance);

        // The knowledge plane. The config names the endpoint and the environment holds the key,
        // which is the license. An endpoint without a key is a configuration fault that the boot
        // names once and then runs without the service, because a client with no key would only
        // fail every call with a 401. Absent, the harness sees no client, attaches no knowledge
        // tool, and runs from the prose skills as it does today.
        const knowledgeConfig = resolveKnowledgeConfig();
        if (knowledgeConfig?.kind === "missing_key") {
            logger.warn("the knowledge endpoint is configured but the key is absent; the run continues without the knowledge service", {
                baseUrl: knowledgeConfig.baseUrl,
                variable: KNOWLEDGE_API_KEY_VAR,
            });
        }
        const knowledge =
            knowledgeConfig?.kind === "configured"
                ? createHttpKnowledgeClient({
                      baseUrl: knowledgeConfig.baseUrl,
                      apiKey: knowledgeConfig.apiKey,
                  })
                : undefined;

        const composition: RunEngineComposition = {
            pool,
            logger,
            embedding,
            sandboxClient,
            workspaceFs,
            resolveWorkspaceRoot,
            resolveProjectView,
            // Both user-facing agents carried on the one composition. The run-engine
            // bundles draw `sandbox`; `conversation` rides so boot has a single carrier for the
            // conversation assembly and the handle. Each carries its resolved model bare (the API
            // model param); the prov-bridge emitters compose the `{provider}/{model}` provenance name
            // from the sandbox agent's model and the CONFIGURED provider slug below.
            conversation: conversationBackend,
            sandbox: sandboxBackend,
            // The connection's configured provider slug — the attested fact provenance records,
            // shared across agents, never derived from a model id.
            modelProvider: connection.provider,
            // The stable delegating sandbox emitters the run-engine bundles inject.
            sandboxEmitters: emitters,
            refStorePath: refsDir,
            farmLockFile,
            imagePackagesFile,
            // The farm-extension seam, which gives each sandbox agent the `link_packages`
            // tool. It links from the pool of the same store root that `farmSource`
            // reads, thus a step reaches a package that the plan did not name. It
            // acquires nothing: this call runs in the harness host process, and an
            // acquisition is a host action behind its own approval.
            extendAnalysisFarm: (id, queries) => ResultAsync.fromSafePromise(linkPackagesIntoFarm(env.packageStoreDir, id, queries)),
            knowledge,
            scriptRuntime: codemodeRuntime(),
        };

        // Registration cohort — ONE pre-launch call. `assembleCoreRuntime`
        // registers all five durable workflows and builds the conversation agent over
        // the registered callables. Child-before-parent ordering is the harness's
        // invariant now: `buildExecuteAnalysis` receives the registered sandbox-step
        // callable, an ordering its builder API makes a type error to violate — the
        // cli no longer hand-maintains a mirror of it. Everything lands before `launch`,
        // the invariant that matters: recovery resolves in-flight workflows by
        // registered name, so nothing the cli can trigger may register after.
        const workflows: CoreWorkflowDeps = {
            sandboxStep: buildSandboxStepDeps(composition),
            buildExecuteAnalysis: (sandboxStep) => buildExecuteAnalysisDeps(composition, sandboxStep, runAuthorizer),
            // The data-profile deps stay an inline bundle: every field is a shared
            // backend plus the shared authorizer, so there is no reusable builder to
            // extract (unlike the two run-engine bundles). Data profiling is a SANDBOX-agent
            // activity, so it takes the sandbox provider + model.
            dataProfile: {
                provider: sandboxProvider,
                pool,
                workspaceFs,
                resolveWorkspaceRoot,
                model: sandboxModel,
                runAuthorizer,
                embedding,
                refStorePath: refsDir,
                farmLockFile,
                imagePackagesFile,
                // The same farm-extension realization as the step agents (the
                // composition bundle above): the profiler meets the farm at its
                // emptiest, and `link_packages` is how it reads an input whose
                // reader the farm does not hold yet. The link runs without an
                // ask — the analysis consent covered the store at setup.
                extendAnalysisFarm: (id, queries) => ResultAsync.fromSafePromise(linkPackagesIntoFarm(env.packageStoreDir, id, queries)),
                notifyDataProfileSettled: notifyProfileSettledActivity,
                scriptRuntime: codemodeRuntime(),
            },
        };
        // The conversation agent's dep surface minus the three fields
        // `assembleCoreRuntime` injects itself (both workflow callables + the resource
        // policy). Every non-chat backend is the shared instance; the chat provider +
        // model are the CONVERSATION agent's. `chrome: {}` is the honest local default —
        // it names no browser endpoint, thus a report session reports the absent
        // browser instead of a failed connection.
        // The same tools for each turn, thus the tools of a conversation do not change.
        const hostTools = [
            createRunInflexaTool(),
            createLaunchDirTool(),
            createManageSourcesTool(
                queueSourcePass === undefined ? DEFAULT_MANAGE_SOURCES_TOOL_OPTS : { ...DEFAULT_MANAGE_SOURCES_TOOL_OPTS, queuePass: queueSourcePass },
            ),
            // Conversation-scoped orientation tool: no claim shelf (conversation agent has no `knowledge_claims`,
            // per spec) and no snapshot pin (hostTools spans multiple analyses/turns), while binding the store paths
            // so package and reference availability join cleanly per analysis.
            ...(knowledge
                ? [
                      createKnowledgeRecommendTool({
                          client: knowledge,
                          farmLockFile,
                          imagePackagesFile,
                          refStorePath: refsDir,
                          readPoolInventory: () => readPoolInventorySections(env.packageStoreDir),
                      }),
                  ]
                : []),
        ];
        const conversation: ConversationAssemblyDeps = {
            // Reaches every conversation tool that takes a logger — the planner of `start_agent` above all,
            // which drives a whole sub-agent loop outside any workflow: no ledger row, no
            // durable stream, so its records are the only account of an invocation that
            // outlives the turn. Omitted, it resolves to `createNoopLogger()` and a planner
            // that failed reports nothing at all.
            logger,
            provider: conversationProvider,
            observer: { provider: observerProvider, model: observerModel },
            pool,
            embedding,
            workspaceFs,
            model: conversationModel,
            resolveWorkspaceRoot,
            runAuthorizer,
            runLauncher,
            // The planner of `start_agent` gains the two knowledge tools when the client is bound.
            knowledge,
            // The web-search engine over the SearXNG service the CLI's compose stack runs, so
            // `web_search` attaches. The URL is a derived stack constant the CLI owns — no
            // config field and no environment variable, the same rule as the proxy endpoint.
            webSearch: createSearxngEngine({ baseUrl: env.searxngBaseUrl }),
            // Gives the planner reference discovery over the same store the sandbox
            // mounts, so a plan can name what this install actually holds.
            refStorePath: refsDir,
            // The farm lock stays the fallback; the POOL reader below is what this
            // agent answers from. Its question is "what does the store hold", and
            // the farm of a new analysis is empty — a farm view here would read
            // every pool package as absent, and the agent would ask for held ones.
            farmLockFile,
            imagePackagesFile,
            readPoolInventory: () => readPoolInventorySections(env.packageStoreDir),
            // The link seam of the conversation side: the pre-launch pass of
            // `execute_analysis` links the packages of the plan through it, and the
            // `link_packages` tool of the agent exists because it is bound. A pool
            // miss gains the host classification — in flight, failed with the
            // recorded reason, or unknown with the store-add remedy — thus the
            // launch refusal tells the agent what to do instead of a bare "the
            // pool does not hold". The harness names no remedy by design, and the
            // spec puts the exact command on this wrapper. A host row beats the
            // resolution: an acquisition that already runs is the true state, and
            // a spelling suggestion under it would send the agent sideways.
            extendAnalysisFarm: (id, queries) =>
                // The seam answers one outcome for each query, in the order of
                // the queries, thus the index pairs them.
                ResultAsync.fromSafePromise(linkPackagesIntoFarm(env.packageStoreDir, id, queries)).map((outcomes) =>
                    outcomes.map((outcome, index) => {
                        const query = queries[index];
                        return query === undefined ? outcome : withPoolMissRemedy(outcome, query);
                    }),
                ),
            chrome: {},
            // Host-supplied conversation tools: drive the local `inflexa` CLI as a subprocess
            // (run_inflexa), see candidate files in the launch folder (list_launch_dir), and list or
            // attach the sources of the project in-process (manage_sources), whose approval shows the
            // real path and the copy warning.
            // `knowledge_recommend` rides the same host tools when the knowledge plane is bound, thus the
            // conversation agent can orient a method question before it plans, with no harness change.
            scriptRuntime: codemodeRuntime(),
            hostTools: () => hostTools,
        };
        // Re-point the sandbox agent's provenance emitters when its model switches live.
        // The run-engine bundles injected the holder's STABLE `artifactRegistry` / `emitProvenance`
        // handles, so the harness holds ONE identity for each for the runtime's life; a swap replaces only
        // the cli-owned inner those handles delegate to, rebuilt WITH the new `{provider}/{model}` name
        // stamped at construction. Correctness is therefore independent of when or how often
        // the registered workflows read their deps fields — a field snapshotted at registration still sees
        // the swap — so no harness read-discipline assumption is load-bearing here. In-flight work, excluded
        // by the idle gate, keeps the emitters it started with; the conversation agent needs no equivalent
        // because chat turns write the Solid store, never the provenance bus.
        const swapSandboxEmitters = (name: `${string}/${string}`): void => emitters.swap(name);

        // Host-specific pre-launch work, run by `bootHarness` AFTER it registers
        // the workflow cohort and BEFORE `DBOS.launch()`:
        //   1. Cancel this executor's stale PENDING `ephemeral:*` rows. The assemble
        //      step makes a prior crash's row re-dispatchable by launch-time
        //      recovery; the only race-free cancel point is a direct system-DB
        //      UPDATE that lands before launch — which `beforeLaunch` guarantees.
        //      This is a legacy upgrade migration only; no current workflow registers that prefix.
        //   2. Expire asks orphaned by a prior process. State init (which `bootHarness`
        //      runs before this hook) has created the ledger, so a crash-abandoned
        //      pending row is marked expired before any new turn can pend one.
        //   3. Record the message ids of the history rows that an earlier release wrote. No turn of
        //      this process writes before launch, and the instance lock keeps a second process away.
        //      A failure only logs: the read of a message falls back to the envelopes of its thread,
        //      and the next boot continues from the stored cursor.
        //   4. Install the live-switch controller. Its run-bus subscription must be
        //      attached when launch-time recovery re-emits `run_started` for
        //      reclaimed runs, or the gauge would miss them and let a switch land
        //      mid-recovery.
        //   5. Register the sandbox-hygiene crons (reaper tears down orphaned
        //      containers, sweep clears stale notification rows) — the embedder's
        //      duty, acting only on rows/containers the harness created.
        // Every pool read uses `composition.pool` (typed `Pool`), not the
        // `Pool | null` local whose narrowing this deferred closure does not preserve.
        const beforeLaunch = async (): Promise<void> => {
            await seams.sweepEphemeral({ pool: composition.pool, logger, executorId: "local" });
            await seams.sweepAsks(sweepGateway);
            const backfill = await seams.backfillMessageIds(composition.pool);
            if (backfill.isErr()) {
                const { type, op, cause } = backfill.error;
                logger.warn("the message id backfill failed; the boot continues and a message read falls back to the thread envelopes", {
                    type,
                    op,
                    ...logger.errorFields(cause),
                });
            }
            installAgentSwitch({
                swappable: {
                    conversation: conversationProvider,
                    sandbox: sandboxProvider,
                    observer: observerProvider,
                },
                rebuildProvider: buildProvider,
                swapSandboxEmitters,
                connection,
                initialSelections: {
                    conversation: conversationSelection,
                    sandbox: sandboxSelection,
                    observer: observerSelection,
                },
            });
            seams.registerNotificationSweep({ pool: composition.pool, logger });
        };

        // A runtime that no server holds binds no publisher, and its core bag then has no such key.
        const sessionPageOptions: { makeSessionPagePublisher?: MakeSessionPagePublisher } = {};
        if (makeSessionPagePublisher) sessionPageOptions.makeSessionPagePublisher = makeSessionPagePublisher;

        // The agent catalog of the user: the agent files, the built-in and the custom skills, and the `agents`, `mcp`,
        // `connectors`, and `credentials` blocks of the config, read again at each use.
        const catalog = createFileCatalog({
            builtinSkillsDir,
            userSkillsDir: env.userSkillsDir,
            agentsDir: env.agentsDir,
            templatesDir: env.templatesDir,
            credentials: createCredentialReader(),
            mcpAuth: (server, url) => createMcpOAuthProvider({ server, url, store: createMcpTokenStore() }),
        });
        // Hand the harness the resolved inputs and let it own the ordered boot
        // tail — init state → assert the connection budget →
        // assemble the durable cohort → `beforeLaunch` → launch — plus the
        // graceful-shutdown handle wired to close this pool.
        const booted = await seams.boot({
            // Inflexa local has one person, thus a session that the person opened and never wrote in is theirs.
            ownerOfOwnerlessThreads: "local",
            // `usageRecorder` rides on `core` rather than inside either deps bag because
            // `assembleCoreRuntime` owns the stamping: both bag types OMIT the field precisely so an
            // embedder cannot half-wire a ledger the workflows report to and the conversation agent
            // does not. One supply point here is the whole guarantee.
            // The page-asset lookup rides on `core` for the same reason: one supply point for the whole
            // runtime. It is present in a release build only, where the extract above staged the bytes.
            core: {
                resolveProjectView,
                // Inflexa local has one library, thus each owner of the harness reads the same catalog.
                catalogs: singleCatalog(catalog),
                // A local install runs the MCP servers of its own person, thus a local (stdio) server is permitted.
                mcp: { stdio: "allow" },
                conversation,
                workflows,
                // The one backend client of the runtime. The harness builds its sandbox module over it: the leases,
                // the lease workflow, and the reconciler.
                sandbox: { client: sandboxClient, idlePeriodMs: env.sandboxIdlePeriodMs },
                resourcePolicy,
                usageRecorder,
                resolveReportPageAsset: assetsDir ? makeReportPageAssetLookup(assetsDir) : undefined,
                ...sessionPageOptions,
                // The eyes of a report session. A spawn refuses outright without them, thus this binding is
                // what makes the report path exist here at all. The realization runs on the same pinned
                // runtime that the sandbox uses, thus one boot names one container engine.
                eyes: createEphemeralEyes({ runtime: pinnedRuntime }),
                // The one provenance seam of the signed document: the run emit, the session emit that
                // records each act of a session on the bus, and the read that gives the recorded
                // document back for the page of a preview. It is the SAME object that the install
                // above published, because the chat turn reads that object for the creation of a
                // conversation thread and this bag does not reach that call.
                provenance,
                // One person owns a local install, and the local credential holds no secret, thus a turn
                // that a recovery runs after a restart gets the same credential as a new turn.
                credentialFor: () => makeLocalAuth(),
                // The conversation agent and each step agent get `download_ref`. It writes into the same store
                // that `refStorePath` reads, and `refs.autoApproveHosts` adds to the default hosts of the harness.
                referenceDownloads: { storePath: refsDir, autoApproveHosts: readConfig().refs?.autoApproveHosts ?? [] },
            },
            pool: composition.pool,
            dbos: {
                dbHost: conn.host,
                dbPort: String(conn.port),
                dbName: conn.database,
                dbUser: conn.user,
                dbPassword: conn.password,
                dbSslMode: "disable",
                appName: "inflexa",
                executorId: "local",
                // The SDK's info-level launch banner would interleave with the
                // profile command's clack output; warnings still surface.
                logLevel: "warn",
            },
            // Local single-pod CLI: no `DB_POOL_MAX` override, so the guard reads
            // the default app-pool size.
            connectionBudget: {},
            logger,
            beforeLaunch,
            // The CLI owns its OWN OpenTelemetry (`lib/otel.ts`); the harness must
            // NOT double-init — its `initOtel` prints a console banner that would
            // corrupt the TUI. Telemetry init/flush stay CLI-side, so they are
            // no-ops here (the boot handle's default).
            initTelemetry: () => {},
            // The CLI owns process exit (`lib/shutdown.ts` flushes logs/otel then
            // exits), so the harness shutdown must not call `process.exit`.
            exit: () => {},
        });
        const core = booted.runtime;

        const runtime: HarnessRuntime = {
            conversation: conversationBackend,
            sandbox: sandboxBackend,
            pool,
            askGateway: core.askGateway,
            mcpServerFailures: () => core.mcpServerFailures.all(),
            triggerDeps: { pool, runAuthorizer, runLauncher, workflow: core.workflows.dataProfile },
            runTriggerDeps: {
                pool,
                executeAnalysis: core.workflows.executeAnalysis,
                runLauncher,
                runAuthorizer,
                catalog,
                model: sandboxModel,
            },
            agents: core.agents,
            approvePlan: core.approvePlan,
            chatTurns: core.chatTurns,
            work: core.work,
            runs: core.runs,
            runCanceler: core.runCanceler,
            sourceProfiles: {
                triggerIndexRootProfile: core.triggerIndexRootProfile,
                removeIndexRootProfiles: core.removeIndexRootProfiles,
                reconcileIndexRootProfiles: core.reconcileIndexRootProfiles,
            },
            moveFileIndexToProject: core.moveFileIndexToProject,
            // The connection's identity the boot resolved — surfaced by the status UI, immutable across
            // live role-model swaps (the connection is shared by all roles, so a swap changes only a
            // model), so `provider`/`mode` are read straight off the connection.
            connection: { provider: connection.provider, mode: connection.mode },
        };
        active = runtime;

        onShutdown(async () => {
            // The harness's graceful-shutdown handle drives the durability-ordered
            // teardown: mark draining, shut DBOS down, then close the pool. `exit` is a no-op — the CLI owns
            // process exit.
            await booted.shutdown("cli-shutdown");
            // CLI-owned teardown the harness has no slot for: detach the live-switch
            // controller (its bus subscription + gauge) and release the machine-wide
            // runtime lock so the next boot can acquire it.
            clearAgentSwitch();
            releaseInstanceLock(HARNESS_RUNTIME_LOCK_KEY);
            active = null;
        });

        return ok(runtime);
    } catch (cause) {
        if (pool) {
            await pool.end().catch(() => {
                // Already failing boot; pool-drain noise would mask the real cause.
            });
        }
        // `installAgentSwitch` may have run before the throw (it precedes `launch`); detach it so a failed
        // boot leaves no dangling bus subscription behind.
        clearAgentSwitch();
        releaseInstanceLock(HARNESS_RUNTIME_LOCK_KEY);
        return err({ type: "runtime_boot_failed", cause });
    }
}
