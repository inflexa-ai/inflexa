import { join } from "node:path";
import type { ScriptRuntime } from "@inflexa-ai/harness/tools/script/run-script.js";
import {
    createNoopRunCharge,
    runStepDir,
    type ChatProvider,
    type CoreWorkflowDeps,
    type EmbeddingProvider,
    type ExecuteAnalysisDeps,
    type ExtendAnalysisFarm,
    type KnowledgeClient,
    type Logger,
    type Pool,
    type ResolveProjectView,
    type ResolveWorkspaceRoot,
    type ResourceCoordinates,
    type RunAuthorizer,
    type SandboxClient,
    type SandboxStepInput,
    type WorkspaceFilesystem,
} from "@inflexa-ai/harness";

import { provenanceSeam, type SwappableSandboxEmitters } from "./prov_bridge.ts";
import { emitRunObservation } from "./run_bridge.ts";

/**
 * One user-facing agent's chat backend: the {@link ChatProvider} instance
 * bound to that agent's resolved model over the SHARED connection, plus the bare model id. Two agents
 * with the same resolved model share ONE instance (the boot builds one provider per DISTINCT model);
 * roles with different models carry different instances differing only in the bound wire model.
 */
export type AgentBackend = {
    /** Chat provider bound to `model`. */
    readonly provider: ChatProvider;
    /**
     * This agent's RESOLVED model id (config agent override → `harness.model` → connection default),
     * never a config `null`. Kept BARE (it is the id sent on every API call); the provenance identity
     * composes it with {@link RunEngineComposition.modelProvider}.
     */
    readonly model: string;
};

/**
 * The already-constructed backends the run-engine dep bundles draw from. The boot builds each shared
 * instance ONCE — one sandbox client, one workspace filesystem, one embedding-provider instance — and
 * threads them here so the sandbox-step child and the execute-analysis parent close over the SAME
 * backends the data-profile workflow uses. The chat provider is NO LONGER shared: it splits per
 * user-facing agent — the run-engine bundles draw {@link
 * RunEngineComposition.sandbox}; {@link RunEngineComposition.conversation} rides here so boot has one
 * carrier for all model roles + their handles. Kept separate from the two per-seam extras
 * (`sandboxStepCallable`, `runAuthorizer`) that only the parent needs.
 */
export type RunEngineComposition = {
    /** App pool over the provisioned Postgres — shared with the harness ledger queries. */
    readonly pool: Pool;
    /**
     * The harness `Logger` seam realized over the cli's pino (see `runtime.ts`).
     * Carried on the composition because the harness's deps accept it OPTIONALLY:
     * a bundle assembled without it type-checks and then discards every
     * diagnostic it makes — including a failed step's only account of its cause.
     */
    readonly logger: Logger;
    /** Real embedding-provider INSTANCE (not the config shape the profile path passes). */
    readonly embedding: EmbeddingProvider;
    readonly sandboxClient: SandboxClient;
    readonly workspaceFs: WorkspaceFilesystem;
    /** The workspace-root seam realization (analysis id → `<anchor>/.inflexa/analyses/<slug>`). */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** The view port of the project (`project-view`), which the parent workflow reads for the project map of its steps. */
    readonly resolveProjectView: ResolveProjectView;
    /** The conversation agent's backend — drives the chat agent and its sub-agents; not read by the run-engine bundles. */
    readonly conversation: AgentBackend;
    /** The sandbox agent's backend — drives step agents, data profile, run synthesis, and post-step metadata. */
    readonly sandbox: AgentBackend;
    /**
     * The vendor slug naming every agent's provider (`anthropic`, `openai`, …) — an open vocabulary,
     * the model connection's CONFIGURED provider fed by boot (one connection across
     * agents), never derived from a model id. A separate FACT beside each agent's `model`, never a
     * combined string, so the composition holds no redundant field to drift; boot composes the
     * `{provider}/{model}` provenance name from this slug and the sandbox agent's model when it builds
     * {@link sandboxEmitters}.
     */
    readonly modelProvider: string;
    /**
     * The sandbox agent's provenance emitters as STABLE delegating handles. The run-engine
     * bundles inject `sandboxEmitters.artifactRegistry` / `sandboxEmitters.emitProvenance` verbatim
     * rather than constructing emitters themselves, so the registered workflows hold ONE identity for
     * the runtime's life. A live sandbox-model switch calls {@link SwappableSandboxEmitters.swap}, which
     * re-points only the cli-owned inner behind these handles — no consumer-held field is mutated, so
     * the swap lands no matter when a consumer reads its deps fields.
     */
    readonly sandboxEmitters: SwappableSandboxEmitters;
    /**
     * Absolute reference-store path — the same bytes sandboxes mount at `/mnt/refs`.
     * Passed unconditionally: the store may be populated mid-session by a reference
     * download, and the tool re-reads it per call, so a boot-time existence gate here
     * would freeze the cold-start state for the process lifetime.
     */
    readonly refStorePath: string;
    /**
     * Host path of the farm `inflexa.lock` of each analysis, resolved with the resource of the
     * session. The tool re-reads the file per call, thus a farm that a link extended mid-session
     * answers the next call.
     */
    readonly farmLockFile: (resource: ResourceCoordinates) => string;
    /**
     * Host path of the image inventory record at the store root, which the catalog build packs
     * beside the graph. Passed unconditionally, exactly as {@link RunEngineComposition.refStorePath}
     * is: the tool re-reads the file per call, so a catalog download that lands mid-session reaches
     * the next call. A store that carries no record merges nothing, and the inventory then reports
     * the farm tracks alone.
     */
    readonly imagePackagesFile: string;
    /**
     * The farm-extension seam realization. Bound here so the sandbox agents, the
     * conversation agent, and the pre-launch link pass of `execute_analysis` all
     * link through ONE seam against one store root.
     */
    readonly extendAnalysisFarm: ExtendAnalysisFarm;
    /**
     * The knowledge plane client, when the `knowledge` config block names an endpoint and the
     * environment holds the key. Absent, no template step can run its template and the
     * planner gets no knowledge tool: the default state of the open-source CLI.
     */
    readonly knowledge?: KnowledgeClient;
    /** Where the VM of `run_script` comes from in a compiled binary, for the lookups of a step agent. Absent from source. */
    readonly scriptRuntime?: ScriptRuntime;
};

/**
 * Assemble the {@link SandboxStepDeps} the child workflow registers with. The
 * composition's stable delegating artifact registry ({@link
 * RunEngineComposition.sandboxEmitters}) is the only run-specific realization;
 * everything else is a straight pass-through of the shared backends. The harness
 * builds each step agent from the agent catalog and from `agentDeps`. `resolveStepDir` follows the harness's own path
 * convention (`workspace/paths.ts`) resolved to an ABSOLUTE path under the
 * analysis's workspace root.
 *
 * The injected registry emits `prov.command_executed` / `prov.file_written` /
 * `prov.input_used` events, each stamped with the composed `{provider}/{model}` name (never
 * `prov.step_completed` — that comes from the scheduler settlement via the
 * emitter half of the holder — and never a `cortex_artifacts` write: the harness
 * owns that ledger AROUND the seam, and writes the returned external id back onto
 * its own row), so a registered step's outputs land in the analysis's signed
 * tsprov document. It is the SAME stable object the switch re-points on a live
 * model change, so the registered workflow observes the swap without re-registration.
 *
 * The return type is the assembly cohort's slot, which OMITS `usageRecorder` and
 * `citationResolver`: `assembleCoreRuntime` builds one of each and stamps it onto
 * every workflow bag it registers (see `runtime.ts` boot), so an embedder that
 * supplied either here would only have it overwritten — the bag type forbids them
 * to keep those single-sourced at the one assembly point.
 */
export function buildSandboxStepDeps(comp: RunEngineComposition): CoreWorkflowDeps["sandboxStep"] {
    return {
        pool: comp.pool,
        logger: comp.logger,
        provider: comp.sandbox.provider,
        embedding: comp.embedding,
        artifactRegistry: comp.sandboxEmitters.artifactRegistry,
        workspaceFs: comp.workspaceFs,
        resolveWorkspaceRoot: comp.resolveWorkspaceRoot,
        model: comp.sandbox.model,
        agentDeps: {
            provider: comp.sandbox.provider,
            pool: comp.pool,
            logger: comp.logger,
            toolchainSource: comp.sandboxClient.toolchainSource,
            workspaceFs: comp.workspaceFs,
            embedding: comp.embedding,
            model: comp.sandbox.model,
            refStorePath: comp.refStorePath,
            farmLockFile: comp.farmLockFile,
            imagePackagesFile: comp.imagePackagesFile,
            extendAnalysisFarm: comp.extendAnalysisFarm,
            templateSource: comp.knowledge,
            scriptRuntime: comp.scriptRuntime,
        },
        resolveStepDir: async (input: SandboxStepInput) => join(await comp.resolveWorkspaceRoot(input.analysisId), runStepDir(input.runId, input.stepId)),
    };
}

/**
 * Assemble the {@link ExecuteAnalysisDeps} the parent workflow registers with.
 * `sandboxStepCallable` MUST be the callable returned by registering the child
 * first (the parent's dispatch closes over it). `synthesisModel` follows the
 * SANDBOX agent (run synthesis is an internal agent that aliases `sandbox`),
 * `runCharge` is the harness no-op bracket. Synthesis is selected per durable
 * workflow input, defaulting to enabled for legacy planned runs.
 *
 * `provenance` is the ONE seam that the boot installed, over the composition's stable
 * delegating run-lifecycle emitter, so the run's start/terminal boundaries land as
 * `prov.run_started` / `prov.run_completed` in the signed document — including on a DBOS
 * recovery boot, where body re-execution re-fires it. The run emit inside it is the SAME
 * stable function the switch re-points on a live model change, so the registered parent
 * workflow observes the swap without re-registration. The body reads that member alone;
 * the other two ride along because the seam is one type. With no installed seam the field
 * is absent, which the harness reads as absence and never as an error.
 *
 * `templateSource` is the knowledge client that the step agents and the planner draw: the parent
 * reads the template contract of a template step through it at dispatch and binds the plan
 * settings to the render. Absent, the seed says the contract was not retrieved.
 */
export function buildExecuteAnalysisDeps(
    comp: RunEngineComposition,
    sandboxStepCallable: ExecuteAnalysisDeps["sandboxStepCallable"],
    runAuthorizer: RunAuthorizer,
): ReturnType<CoreWorkflowDeps["buildExecuteAnalysis"]> {
    const templateSourceOption: { templateSource?: KnowledgeClient } = {};
    if (comp.knowledge) templateSourceOption.templateSource = comp.knowledge;
    return {
        pool: comp.pool,
        provider: comp.sandbox.provider,
        embedding: comp.embedding,
        sandboxStepCallable,
        resolveWorkspaceRoot: comp.resolveWorkspaceRoot,
        resolveProjectView: comp.resolveProjectView,
        synthesisModel: comp.sandbox.model,
        runCharge: createNoopRunCharge(),
        runAuthorizer,
        ...templateSourceOption,
        provenance: provenanceSeam(),
        // The run-observation seam, injected beside the provenance one and sharing nothing with it.
        // Unlike the run emit this is NOT a swappable delegating handle: it binds no model and no
        // boot-resolved state, so a live model switch has nothing to re-point here.
        observeRun: emitRunObservation,
    };
}
