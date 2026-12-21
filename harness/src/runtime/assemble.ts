/**
 * `assembleCoreRuntime` — the one host-neutral assembly point.
 *
 * Collapses the two halves of composition into a single call: it registers the
 * durable workflows with the DBOS engine AND builds the conversation agent over
 * the registered callables. Both an embedder's cloud root and the cloud-free
 * root drive the same body, supplying their own seam realizations — the wiring
 * order here is the single source of truth for both.
 *
 * Registration order is load-bearing. The child sandbox-step workflow registers
 * first because the parent's child dispatch closes over its registered callable;
 * `buildExecuteAnalysis` therefore receives that callable rather than a
 * pre-built deps bundle. Every workflow lands under one `launchDbos`
 * `applicationVersion` stamp because all registration happens in this one call,
 * before launch — a blue/green drain treats them as a single cohort.
 */

import { err, ok, type Result, type ResultAsync } from "neverthrow";

import { createConversationAgent, type ConversationAgentDeps } from "../agents/conversation-agent.js";
import { createReportSessionAgent } from "../agents/report-session-agent.js";
import { approvePlan, type ApprovePlanInput, type ApprovePlanRefusal, type PlanApproval } from "../app/approve-plan.js";
import { retryRun, type RetryRunInput, type RetryRunRefusal, type RunRetry } from "../app/retry-run.js";
import { registerChatTurns, type ChatTurns, type OnTurnStarted } from "../app/chat-turn-workflow.js";
import type { CredentialFor } from "../loop/turn-credentials.js";
import type { ObserverModel } from "../loop/compaction.js";
import { createSignalListener, type SignalListener } from "../inbox/signals.js";
import { defaultKindRegistry } from "../inbox/kinds.js";
import { createThreadWatches } from "../app/thread-stream.js";
import { createAgentInstances } from "../agents/instances.js";
import { registerRunAgentTurns, type RunAgentDeps } from "../agents/run-agent-turn.js";
import { decisionsOf, type RunDecision } from "../state/run-decisions.js";
import { answerRunAsk, openRunAsksOf, openRunAsksOfRuns, type RunAsk, type RunAskAnswerOutcome, type RunAskReply } from "../agents/run-asks.js";
import { createWork, type WorkSurface } from "../app/work.js";
import { createRunCanceler, type RunCanceler } from "../execution/run-canceler.js";
import { createReportSessionRuntime, type ReportSessionRuntime } from "../app/report-session-runtime.js";
import { createNoopUsageRecorder } from "../billing/noop-usage-recorder.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import type { ReferenceDownloadOptions, ResolveRefStores } from "../config/environment-stores.js";
import type { ResolveProjectView } from "../workspace/project-view.js";
import type { ResourcePolicy } from "../config/resource-limits.js";
import { registerSubAgent, type SubAgentPauses, type SubAgentRegistrar } from "../loop/sub-agent.js";
import { workPause } from "../workflows/pause.js";
import { hasBrowserUrl, type ChromeConfig } from "../lib/chrome.js";
import { createStaticEyes, type AcquireEyes } from "../lib/eyes.js";
import { unwrapOrThrow, type DomainError } from "../lib/result.js";
import type { ThreadType } from "../memory/thread-store.js";
import { registerExecuteAnalysis, type ExecuteAnalysisDeps, type ExecuteAnalysisInput, type ExecuteAnalysisResult } from "../workflows/execute-analysis.js";
import type { SandboxClient } from "../sandbox/client.js";
import { createSandboxLeases } from "../sandbox/leases.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { dbosClientFor } from "../execution/dbos-workflow-purger.js";
import { registerSandboxStep, type SandboxStepDeps, type SandboxStepInput, type SandboxStepResult } from "../workflows/sandbox-step.js";
import { registerDataProfileWorkflow, stopDataProfile, type DataProfileDeps, type DataProfileWorkflowInput } from "../tasks/data-profile.js";
import { moveFileIndexToProject, registerFileIndexMove, type FileIndexProjectMove, type FileIndexProjectMoveRefusal } from "../tasks/file-index-move.js";
import {
    reconcileIndexRootProfiles,
    registerIndexRootProfileWorkflow,
    removeIndexRootProfiles,
    triggerIndexRootProfile,
    type IndexRootProfileRemovalRefusal,
    type IndexRootProfileTrigger,
    type IndexRootProfileTriggerParams,
    type IndexRootProfileTriggerRefusal,
    type IndexRootProfileWorkflowInput,
} from "../tasks/index-root-profile.js";
import type { DbError } from "../lib/db-result.js";
import { createCitationResolver, type CitationResolverConfig } from "../citations/resolve.js";
import type { CitationResolver } from "../citations/types.js";
import type { AgentSession } from "../auth/types.js";
import { createThreadStore } from "../memory/thread-store.js";
import type { MemoryPort } from "../memory/port.js";
import { createPostgresMemory } from "../memory/postgres-memory.js";
import { createArtifactReadStore, createProductionResolver, type OpenArtifact } from "../report-model/production-resolver.js";
import { configureHostWorkers } from "../lib/host-workers.js";
import type { ReferenceResolver, ReportResolverScope } from "../report-model/reference-resolver.js";
import { createReportVersionStore } from "../state/report-versions.js";
import { createToolOutputStore } from "../state/tool-outputs.js";
import type { ProvenanceSeam } from "../provenance/seam.js";
import { withSessionLedger, type SyncSessionFile } from "../workspace/session-files.js";
import { createAskGateway, type AskGateway } from "../tools/approval/gateway.js";
import type { MakeSessionPagePublisher, ResolvePageAsset, ResolvePageUrl } from "../tools/report-session/index.js";
import type { ReportHostOrigin } from "../contracts/report-selection.js";
import type { CatalogServices, McpServerFailure } from "../catalog/equip.js";
import type { GithubCloneLimits } from "../tools/research/clone-github-repo.js";
import type { RunModels } from "../catalog/snapshot.js";
import type { AgentCatalogs, CatalogOwner } from "../catalog/types.js";
import type { TurnAgent } from "../agents/turn-agent.js";
import { createMcpConnections } from "../mcp/connections.js";
import type { WebSearchEngine } from "../tools/research/web-search.js";

/** Registered child sandbox-step callable the parent's child dispatch closes over. */
export type SandboxStepCallable = (input: SandboxStepInput) => Promise<SandboxStepResult>;

/**
 * Deps bundles for the durable workflows. `executeAnalysis` is a builder
 * because its `sandboxStepCallable` is the registered sandbox-step callable,
 * which does not exist until registration runs inside `assembleCoreRuntime`.
 *
 * Each bag omits `usageRecorder` for the same reason `ConversationAssemblyDeps`
 * does: the recorder is resolved once below and stamped onto every bag this
 * call registers, so one runtime reports to one ledger. Leaving it settable
 * here would let an embedder wire a recorder the workflows use and the
 * conversation agent does not — a half-wired ledger that reads as a complete
 * one. The protection has to hold on both sides of the assembly, not just the
 * conversation side. Each bag omits `toolOutputStore` for the same reason: each
 * loop must keep its texts in the one store that each read tool reads. The
 * `executeAnalysis` bag omits `workingMemory`, because the step seeds must read
 * the same memory that the conversation agent writes.
 */
export type CoreWorkflowDeps = {
    readonly sandboxStep: Omit<
        SandboxStepDeps,
        "usageRecorder" | "services" | "toolOutputStore" | "runAuthorizer" | "leases" | "askGateway" | "agentDeps" | "instances"
    > & {
        readonly agentDeps: Omit<SandboxStepDeps["agentDeps"], "referenceDownloads">;
    };
    readonly buildExecuteAnalysis: (sandboxStep: SandboxStepCallable) => Omit<ExecuteAnalysisDeps, "memory" | "runItems" | "catalogs">;
    readonly dataProfile: Omit<DataProfileDeps, "usageRecorder" | "toolOutputStore" | "leases" | "services" | "referenceDownloads" | "profileItems">;
};

/** The sandboxes of the runtime. The assembly builds the one sandbox module over the client. */
export type CoreSandboxDeps = {
    /** The backend client that the embedder made. Only the sandbox module calls it. */
    readonly client: SandboxClient;
    /** How long a lease can go unused before it loses its machine. Absent: 15 minutes. */
    readonly idlePeriodMs?: number;
};

/** The registered, callable workflow handles. */
export type RegisteredWorkflows = {
    readonly executeAnalysis: (input: ExecuteAnalysisInput) => Promise<ExecuteAnalysisResult>;
    readonly sandboxStep: SandboxStepCallable;
    readonly dataProfile: (input: DataProfileWorkflowInput) => Promise<void>;
    readonly indexRootProfile: (input: IndexRootProfileWorkflowInput) => Promise<void>;
};

/**
 * Conversation-agent deps minus the workflow callable, the resource policy, the
 * usage recorder, the report-session anchor, the eyes, the tool output store, and the
 * file sync. `assembleCoreRuntime` supplies each of those itself. Thus a caller cannot wire
 * one of these values:
 *
 * - a stale callable
 * - a policy that diverges from the one the workflows see
 * - a recorder that only half the agent tree reports to
 * - an anchor over a different session runtime
 * - a seam that only half the agent tree looks through
 * - a store that only half the agent tree keeps its texts in
 * - a file sync that only half the agent tree writes through
 *
 * The assembly resolves the eyes one time, from `CoreRuntimeDeps.eyes` and the
 * chrome config. A caller that bound the eyes here would give the conversation
 * agent a seam that the report agent never sees.
 */
export type ConversationAssemblyDeps = Omit<
    ConversationAgentDeps,
    | "executeAnalysisWorkflow"
    | "usageRecorder"
    | "services"
    | "anchorReportSession"
    | "eyes"
    | "toolOutputStore"
    | "registerSubAgent"
    | "syncSessionFile"
    | "referenceDownloads"
    | "inbox"
    | "instances"
    | "resolveProjectView"
    | "runModels"
    | "runAgent"
    | "memory"
> & {
    /** The web-search engine of the host. The `web-search` connector uses it when its settings name no endpoint. */
    readonly webSearch?: WebSearchEngine;
    /** The small model that writes the observation log of each chat thread, next to the chat model. */
    readonly observer: ObserverModel;
};

/**
 * The factory that gives the reference resolver of one report tool call. The harness wires the production
 * realization, and an embedder can bind its own at its composition root.
 */
export type { ReportResolverScope } from "../report-model/reference-resolver.js";
export type MakeReportReferenceResolver = (scope: ReportResolverScope) => Promise<ReferenceResolver>;

export type McpRuntimeOptions = {
    /** `refuse`: the host runs no local (stdio) MCP server of a catalog. */
    readonly stdio: "allow" | "refuse";
    /** Absent: `DEFAULT_MCP_MAX_CONNECTIONS`. */
    readonly maxConnections?: number;
};

export type CoreRuntimeDeps = {
    /**
     * The read view of a session: the sources of its project and the other analyses that its person can read. The
     * harness ships no realization: each embedder gives the view of its own project model and access control.
     */
    readonly resolveProjectView: ResolveProjectView;
    /**
     * The agent catalogs of the host: one catalog for each owner, with the agents, the skills, the templates, the
     * connector settings, the MCP servers, and the credentials of that owner. The harness reads a catalog when it uses
     * it, thus a change reaches the next plan, run, or turn.
     */
    readonly catalogs: AgentCatalogs;
    /**
     * The MCP policy of the host. `stdio: "refuse"` drops each local (`stdio`) server with the gap `stdio_refused`, thus
     * no tenant code runs in the process of the host. `maxConnections` bounds the idle connections of the pool.
     */
    readonly mcp: McpRuntimeOptions;
    /** Lower limits of the GitHub clone than the defaults of the harness. */
    readonly githubClone?: Partial<GithubCloneLimits>;
    readonly conversation: ConversationAssemblyDeps;
    readonly workflows: CoreWorkflowDeps;
    readonly sandbox: CoreSandboxDeps;
    /**
     * Host resource policy — the per-step ceilings and the budget of the sandbox lease grant.
     */
    readonly resourcePolicy?: ResourcePolicy;
    /**
     * LLM usage-accounting seam. Resolved once here and stamped onto the
     * conversation agent and every workflow deps bag this call registers, so
     * one runtime reports to one ledger. Omitted falls back to
     * `createNoopUsageRecorder()`.
     */
    readonly usageRecorder?: UsageRecorder;
    /**
     * The memory in MiB that the heavy workers of the process can hold together: the decode workers and the script
     * VMs, each outside the main heap. The harness fits its slots in it, with at least one of each kind. A host sizes
     * its main heap cap beside it. A decode worker can pass its slot by the memory that it allocates in one sample of
     * its memory thread (10 ms, up to about 115 MiB in a probe) before it ends, and a script worker can pass its slot
     * by the buffers that its channel and its two isolates hold for one message (675 MiB peak for one 62 MiB UTF-16
     * nested result plus 160 MiB in the VM, and up to about 1050 MiB under repeated 62 MiB results in a Node probe,
     * +51 to +425 MiB over the 624 MiB slot), thus a host keeps those margins for each slot in the memory of its
     * container. Absent, the harness keeps `DEFAULT_HOST_WORKER_MEMORY_MIB`.
     */
    readonly hostWorkerMemoryMib?: number;
    /** Harness-owned citation capability configuration; no ambient lookup occurs. */
    readonly citationResolverConfig?: CitationResolverConfig;
    /**
     * The byte cap on the in-process host read of a report reference. A file over the
     * cap falls through, and its reference fails as `extraction-unavailable`. Absent, the resolver uses its 16 MiB
     * default. The embedder tunes it here, thus a host changes it with no harness change.
     */
    readonly reportHostReadCapBytes?: number;
    /**
     * The report reference resolver of an embedder. A managed host reads its pinned
     * artifacts from its own store, thus it binds a realization of the seam here and the
     * report tools resolve through it. Absent, the harness wires the production resolver
     * over the workspace tree, which is the whole OSS path. A bound
     * factory replaces that wiring, thus `reportHostReadCapBytes` then governs nothing.
     */
    readonly makeReportReferenceResolver?: MakeReportReferenceResolver;
    /**
     * The page-asset lookup of the report preview. The preview tool stages the chart
     * runtime and the fonts beside the page, and it names each source by its module
     * specifier. Absent, the tool resolves each specifier against the installation of the
     * harness, which is the npm path and the whole OSS path. An embedder that ships the
     * bytes packed, for example a compiled single-file binary with no `node_modules` tree,
     * materializes them to disk and binds its own lookup here.
     */
    readonly resolveReportPageAsset?: ResolvePageAsset;
    /**
     * The hosted view of a report-session page. A managed host that serves the session URL
     * space binds its publisher factory here, and the preview tool of the report agent then
     * attaches the minted URL beside the page path. The factory binds one analysis and the
     * auth of the tool call, like `makeReportReferenceResolver`, thus a host that mints under
     * the credential of the caller binds it with no ambient state. Absent, the tool attaches
     * nothing and the page path stays the whole result, which is the whole local path.
     */
    readonly makeSessionPagePublisher?: MakeSessionPagePublisher;
    /**
     * The origin of the host app that frames a report-session page. The page posts each text selection to
     * this origin alone (`contracts/report-selection.ts`). Absent, the page holds no selection script.
     */
    readonly reportHostOrigin?: ReportHostOrigin;
    /**
     * The page-URL formation of the report-session eyes. A managed host whose browser cannot
     * reach the workspace tree binds a resolver that names a served URL for the look, and the
     * args carry the auth of the tool call beside the page identity. Absent, the eyes tool
     * navigates through a `file://` URL of the page path.
     */
    readonly resolveReportPageUrl?: ResolvePageUrl;
    /**
     * The eyes of a report session — where a browser comes from for one look at the rendered
     * page. A host with no standing sidecar starts a browser for one look. Thus it binds its own
     * realization here, and the harness keeps every page behavior. Absent, the assembly wraps a
     * chrome config that names a browser into the static realization. Thus a composition that
     * names a standing sidecar changes nothing. A composition with neither route has no eyes, and
     * the eyes tool of a report session then reports that condition.
     */
    readonly eyes?: AcquireEyes;
    /**
     * The provenance seam. Each act of a session — the creation of the session, the block operations, the
     * title, the derivation, the preview, and the record — rides the session emit as one typed event, and
     * the embedder lands the events in the record of the analysis that it owns. The emit is
     * fire-and-forget: it gives no result, a throw of the realization reaches the log alone, and an unbound
     * member emits nothing. Thus a composition that binds none behaves the same as one that never had the
     * seam.
     *
     * The document read gives the signed document of the analysis back, as opaque text. The preview of a
     * report session carries a frozen copy into the page, and the page then shows the chain of a grounded
     * block with no host and no network. The harness parses nothing. Absence is a normal result: an unbound
     * member, and a bound member that holds no document for the analysis, both give a page with no
     * provenance and no other change.
     *
     * Each member is optional alone, thus a composition binds the members that it records.
     *
     * The assembly reaches two consumers with the seam: the report agent, and the conversation agent, whose
     * start tool passes it to the spawn. The creation of a conversation thread rides `prepareChatTurn`,
     * which an embedder calls on its own. Thus that composition binds the seam there as well.
     */
    readonly provenance?: ProvenanceSeam;
    /**
     * The host copy of each file that a chat thread or a report session writes outside a run. A host that keeps the
     * files of an analysis in its own store binds it, and each write reaches it with its bytes and its owner: the
     * thread for the scratch files of a session, and the analysis for a `write_file` or `edit_file` write. Absent,
     * the files stay in the workspace tree, with a row of the artifact ledger, which is the whole local path.
     */
    readonly syncSessionFile?: SyncSessionFile;
    /**
     * The credential of a chat turn that this process did not open, for example a turn that a recovery runs after a
     * restart. The workflow input of a turn holds no credential. Absent, or `undefined` for a turn: the turn pauses
     * with the cause `credential` before its next model call, until a resume gives a credential.
     */
    readonly credentialFor?: CredentialFor;
    /** The hook at the start of each chat turn. Absent: each turn starts. */
    readonly onTurnStarted?: OnTurnStarted;
    /** The delays of the timer of an outage, for each kind of work. Absent: the default of the pause. */
    readonly pauseRetryDelaysMs?: readonly number[];
    /**
     * The downloads of reference data. The assembly gives the one value to the conversation agent and to each step
     * agent, thus a planner never tells a step that it can download when the step cannot. Absent, no agent can download.
     */
    readonly referenceDownloads?: ReferenceDownloadOptions;
    /**
     * Per-session reference store resolver. When set here, the assembly threads it to the conversation agent,
     * step agents, data profiler, and `referenceDownloads` (unless overridden there).
     */
    readonly resolveRefStores?: ResolveRefStores;
    /** The wait of an ask of a run agent with a fallback before the fallback applies, in seconds. Absent: 24 hours. */
    readonly runAskFallbackSeconds?: number;
    /** Optional swappable memory port realization. Omitted defaults to `createPostgresMemory`. */
    readonly memory?: MemoryPort;
};

/**
 * The refusal a thread type carries no agent yet. `report` is a valid
 * `ThreadType` with no registered agent until its builder plugs in at assembly,
 * so resolution has to have a typed way to say "not that one" without throwing.
 * The channel is permanent, not interim: `ThreadType` grows over the product's
 * life, and a bare-`AgentDefinition` return would force every future member to
 * register an agent in the same commit that adds the member.
 */
export type UnregisteredThreadType = {
    readonly type: "unregistered_thread_type";
    readonly threadType: ThreadType;
};

// `UnregisteredThreadType` is a `DomainError` (string `type`) — the compile-time
// check keeps its refusal inside the cross-subsystem error vocabulary.
type _AssertDomainError = UnregisteredThreadType extends DomainError ? true : never;
const _assertDomainError: _AssertDomainError = true;

/**
 * How a thread's type selects the agent that runs its turns. Resolution is a
 * synchronous record lookup, so the channel is plain `Result`, never
 * `ResultAsync`: a registered type resolves to its assembled singleton, an
 * unregistered one refuses on the error channel.
 */
export type ThreadAgentResolver = {
    forThread(type: ThreadType): Result<TurnAgent, UnregisteredThreadType>;
};

/**
 * Wrap a type→agent registry as the resolution surface. Held apart from
 * `assembleCoreRuntime` so the resolution contract — a registered type resolves
 * to the very object the registry holds, an unregistered one refuses — is
 * exercisable without the DBOS registration `assembleCoreRuntime` performs.
 *
 * The registry holds assembled singletons, so `forThread` returns the same
 * `AgentDefinition` object on every call for a given type: construction-time
 * captures (an embedder's delegating provider handles, closure-wired tools)
 * stay valid across every turn.
 */
export function createThreadAgentResolver(registry: Partial<Record<ThreadType, TurnAgent>>): ThreadAgentResolver {
    return {
        forThread: (type) => {
            const agent = registry[type];
            if (agent === undefined) {
                const refusal: UnregisteredThreadType = { type: "unregistered_thread_type", threadType: type };
                return err(refusal);
            }
            return ok(agent);
        },
    };
}

export type CoreRuntime = {
    /**
     * Thread→agent resolution — the only way to reach an assembled agent by
     * thread type. Holds the singletons this call built; `conversation` resolves
     * to the assembled conversation agent, every not-yet-registered type refuses
     * on the `Result` channel.
     */
    readonly agents: ThreadAgentResolver;
    /**
     * The turn-start anchor of a report session. A serving path runs it at the
     * turn start, thus a report tool call never arrives before the session state
     * exists. The gateway stays behind the tool boundary, thus the runtime exposes
     * the anchor operation alone here, and a later change wires it at the turn start.
     */
    readonly reportSession: Pick<ReportSessionRuntime, "ensureSessionState">;
    readonly workflows: RegisteredWorkflows;
    readonly citationResolver: CitationResolver;
    /**
     * The tool-approval gateway over the pool of the runtime: the one realization of `ctx.ask`. A host answers,
     * lists, and sweeps the asks through it.
     */
    readonly askGateway: AskGateway;
    /**
     * The chat turns of the runtime: `open` starts the workflow of a turn, `read` gives its frames, `stop` ends it,
     * and `answer` answers one of its asks. The turn makes its model, its usage recorder, and its approval binding
     * from the runtime, thus a host gives only the session and the user input.
     */
    readonly chatTurns: ChatTurns;
    /**
     * The durable work of an analysis: `list` gives each active turn, run, and data profile with its waits, `stop`
     * ends one work in each state, and `resume` and `hold` reach the waits of one work. Only a client resumes paused work.
     */
    readonly work: WorkSurface;
    /** The run canceler of `work`. It also ends the sandbox leases of the canceled workflows at once. */
    readonly runCanceler: RunCanceler;
    /** Close the connection of each MCP server. The shutdown of the boot calls it. */
    readonly closeMcpConnections: () => Promise<void>;
    /** Close the listener of the signals across processes, when a turn opened it. The shutdown of the boot calls it. */
    readonly closeSignals: () => Promise<void>;
    /**
     * The background calls of this process. The boot sweeps the calls with no process after the launch and on a timer,
     * and its shutdown waits for the calls of this process up to the drain period.
     */
    readonly backgroundCalls: {
        readonly sweep: () => Promise<number>;
        readonly drain: (timeoutMs: number) => Promise<void>;
        /** Claim each thread whose items wait for a wake turn. Gives the count of the threads. */
        readonly wakeWaiting: () => Promise<number>;
    };
    /** The last start failures of the MCP servers: of one owner, or of each owner. Both are by server name. */
    readonly mcpServerFailures: {
        readonly of: (owner: CatalogOwner) => ReadonlyMap<string, McpServerFailure>;
        readonly all: () => ReadonlyMap<string, McpServerFailure>;
    };
    /**
     * The runs of the runtime: the decisions of a run in their order, the open asks of the run agents of an analysis,
     * and the answer of a person to one of them. The first answer wins.
     */
    readonly runs: {
        readonly decisionsOf: (runId: string) => Promise<RunDecision[]>;
        readonly openAsksOf: (analysisId: string) => Promise<RunAsk[]>;
        /** The open asks of the run agents of some runs, over the analyses, in one read. */
        readonly openAsksOfRuns: (runIds: readonly string[]) => Promise<RunAsk[]>;
        /** The answer of the launcher of the run, in the session of that person. Another person gets `refused`. */
        readonly answerAsk: (input: {
            readonly session: AgentSession;
            readonly runId: string;
            readonly askId: string;
            readonly reply: RunAskReply;
        }) => Promise<RunAskAnswerOutcome>;
    };
    /**
     * Trigger the profile of an index root after a change of its staged files that a person made (contract H2). `auth` is
     * the auth of the background work of the embedder for the index root. A profile that runs gets one more attempt, and
     * an index root with no staged file completes empty with no workflow.
     */
    readonly triggerIndexRootProfile: (params: IndexRootProfileTriggerParams) => ResultAsync<IndexRootProfileTrigger, IndexRootProfileTriggerRefusal>;
    /**
     * Remove the profiles of the index roots that the embedder deletes (contract H2): each running profile is cancelled, and
     * the rows of the index roots in the file index and their profile rows go. At most `INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS` ids
     * in one call: more gives `invalid` and removes nothing.
     */
    readonly removeIndexRootProfiles: (params: { readonly indexRootIds: readonly string[] }) => ResultAsync<void, IndexRootProfileRemovalRefusal>;
    /**
     * Fail each running index root profile whose workflow ended, or never started. The embedder runs it at its start, after
     * the recovery of DBOS. Gives the ids of the index roots that it failed.
     */
    readonly reconcileIndexRootProfiles: () => ResultAsync<string[], DbError>;
    /**
     * Move an analysis in the file index to a project at once, for an embedder that moves the analysis to another
     * project outside a turn. One statement changes the record of the project of the analysis, and no row of the index.
     * Gives `true` when the project of the analysis changed, and `false` when the analysis has that project already. An
     * unsafe id, or the reserved id of an analysis, gives `invalid` and moves nothing.
     */
    readonly moveFileIndexToProject: (move: FileIndexProjectMove) => ResultAsync<boolean, FileIndexProjectMoveRefusal>;
    /**
     * Approve a stored plan by its id and start its run with no model call. It runs over the deps that
     * reach the `execute_analysis` tool of the conversation agent, thus the approval and the tool launch
     * a plan the same way.
     */
    readonly approvePlan: (input: ApprovePlanInput) => ResultAsync<PlanApproval, ApprovePlanRefusal>;
    /**
     * Retry a failed run directly with the same stored plan and the caller's authorization, linking the new run
     * to the failed run via `cortex_runs.retried_from_run_id`.
     */
    readonly retryRun: (input: RetryRunInput) => ResultAsync<RunRetry, RetryRunRefusal>;
    /** The memory module port wired across conversation turns, tools, report seeds, and run workflows. */
    readonly memory: MemoryPort;
};

/**
 * The eyes of the composition, or none.
 *
 * A seam that the embedder bound answers first. Otherwise a chrome config that names a browser
 * becomes the static realization. Thus a composition with a standing sidecar keeps its endpoint,
 * and it changes nothing. A config that names no browser gives no eyes at all, and the eyes tool
 * then gives the no-browser outcome.
 *
 * `createStaticEyes` refuses a config with no endpoint, thus the gate on the config runs before
 * the construction. The resolution stays apart from `assembleCoreRuntime`, the same as the thread
 * resolver above. Thus a test drives the precedence with no DBOS registration.
 */
export function resolveCompositionEyes(seam: AcquireEyes | undefined, chrome: ChromeConfig): AcquireEyes | undefined {
    if (seam !== undefined) return seam;
    if (hasBrowserUrl(chrome)) return createStaticEyes(chrome);
    return undefined;
}

export function assembleCoreRuntime(deps: CoreRuntimeDeps): CoreRuntime {
    const { conversation, workflows: wf } = deps;
    const usageRecorder = deps.usageRecorder ?? createNoopUsageRecorder();
    const citationResolver = createCitationResolver({ ...deps.citationResolverConfig });

    // A bundled host embeds the worker entry of `run_script`, and each decode worker starts from the same entry.
    const workerBudget = configureHostWorkers({ memoryMib: deps.hostWorkerMemoryMib, entry: conversation.scriptRuntime?.workerUrl });
    const workerLog = (conversation.logger ?? createNoopLogger()).named("host-workers");
    workerLog.info("the heavy workers are sized", { ...workerBudget, givenMib: deps.hostWorkerMemoryMib });
    if (deps.hostWorkerMemoryMib !== undefined && workerBudget.memoryMib > deps.hostWorkerMemoryMib) {
        workerLog.warn("the worker memory holds less than one decode and one script slot; the slots can use more", {
            givenMib: deps.hostWorkerMemoryMib,
            memoryMib: workerBudget.memoryMib,
        });
    }

    const toolOutputStore = createToolOutputStore(conversation.pool);
    const syncSessionFile = withSessionLedger(
        { pool: conversation.pool, embedding: conversation.embedding, logger: conversation.logger ?? createNoopLogger() },
        deps.syncSessionFile,
    );
    // One view of the catalog for each agent of the runtime: the same connectors, credentials, and MCP servers.
    const mcp = createMcpConnections({ logger: conversation.logger, maxConnections: deps.mcp.maxConnections });
    const services: CatalogServices = {
        catalogs: deps.catalogs,
        connectorBase: {
            citationResolver,
            toolOutputStore,
            webSearch: conversation.webSearch,
            logger: conversation.logger,
            githubClone: {
                resolveWorkspaceRoot: conversation.resolveWorkspaceRoot,
                syncSessionFile,
                provenance: deps.provenance,
                limits: deps.githubClone,
            },
        },
        mcp,
        resolve: { stdio: deps.mcp.stdio },
    };
    const pauseRetryDelaysMs = deps.pauseRetryDelaysMs;
    // Each child of a sub-agent pauses with the work of its caller, thus a resume of the turn or of the run ends its wait.
    const subAgentPauses: SubAgentPauses = ({ runSession, ...work }, waiter, emit) =>
        workPause({
            pool: conversation.pool,
            ...work,
            waiter,
            emit,
            retryDelaysMs: pauseRetryDelaysMs,
            run: runSession === undefined ? undefined : { session: runSession, authorizer: conversation.runAuthorizer },
            logger: conversation.logger,
        }).afterFailure;
    const registerPausingSubAgent: SubAgentRegistrar = (name, body, options) => registerSubAgent(name, body, subAgentPauses, options);

    // One sandbox module for each runtime: one budget, one lease workflow, and one reconciler.
    const leases = createSandboxLeases({
        pool: conversation.pool,
        client: deps.sandbox.client,
        resourcePolicy: deps.resourcePolicy,
        resolveWorkspaceRoot: conversation.resolveWorkspaceRoot,
        resolveProjectView: deps.resolveProjectView,
        runAuthorizer: conversation.runAuthorizer,
        idlePeriodMs: deps.sandbox.idlePeriodMs,
        pauseRetryDelaysMs,
        logger: conversation.logger,
        dbosClient: () => dbosClientFor(conversation.pool, conversation.logger ?? createNoopLogger()),
    });

    const askGateway = createAskGateway({ pool: conversation.pool });
    const inboxKinds = defaultKindRegistry();
    // The chat turns register after the workflows, thus a run reaches the wake of a thread through this reference.
    const threadWaker: { wake?: (threadId: string) => Promise<void> } = {};
    const wake = async (threadId: string): Promise<void> => await threadWaker.wake?.(threadId);
    // The listener holds one connection of the pool, thus it opens at the first use in the process and not at the assembly.
    let signalListener: SignalListener | undefined;
    const signals = (): SignalListener => (signalListener ??= createSignalListener(conversation.pool, { logger: conversation.logger }));
    const threadWatches = createThreadWatches(signals);
    const instances = createAgentInstances({ pool: conversation.pool, kinds: inboxKinds, watches: threadWatches, wake, logger: conversation.logger });
    const referenceDownloads: ReferenceDownloadOptions | undefined =
        deps.referenceDownloads === undefined
            ? undefined
            : {
                  ...deps.referenceDownloads,
                  resolveRefStores: deps.referenceDownloads.resolveRefStores ?? deps.resolveRefStores,
              };
    const sandboxStep = registerSandboxStep({
        ...wf.sandboxStep,
        agentDeps: {
            ...wf.sandboxStep.agentDeps,
            resolveRefStores: deps.resolveRefStores ?? wf.sandboxStep.agentDeps.resolveRefStores,
            referenceDownloads,
        },
        askGateway,
        leases,
        services,
        usageRecorder,
        toolOutputStore,
        pauseRetryDelaysMs,
        runAuthorizer: conversation.runAuthorizer,
        instances,
    });
    const executeAnalysisDeps = wf.buildExecuteAnalysis(sandboxStep);
    // The model of each agent of a run, as the host serves it now. A launch keeps them in the setup of the run.
    const runModels: RunModels = { executor: wf.sandboxStep.model, run: executeAnalysisDeps.synthesisModel };
    const memory =
        deps.memory ??
        createPostgresMemory({
            pool: conversation.pool,
            embedding: conversation.embedding,
            observer: conversation.observer,
            resolveWorkspaceRoot: conversation.resolveWorkspaceRoot,
            usageRecorder,
            logger: conversation.logger,
        });
    const executeAnalysis = registerExecuteAnalysis({
        runItems: { kinds: inboxKinds, wake },
        ...executeAnalysisDeps,
        catalogs: deps.catalogs,
        memory,
        pauseRetryDelaysMs,
    });
    // The run agent of each run: its wake turns run under the session of the run, and its pause is a pause of the run.
    const runAgentDeps: RunAgentDeps = {
        pool: conversation.pool,
        kinds: inboxKinds,
        watches: threadWatches,
        instances,
        wake,
        askFallbackSeconds: deps.runAskFallbackSeconds,
        provider: executeAnalysisDeps.provider,
        embedding: executeAnalysisDeps.embedding,
        model: executeAnalysisDeps.synthesisModel,
        services,
        workspaceFs: conversation.workspaceFs,
        resolveWorkspaceRoot: conversation.resolveWorkspaceRoot,
        toolOutputStore,
        scriptRuntime: conversation.scriptRuntime,
        usageRecorder,
        logger: conversation.logger,
        pauseOf: (run, emit) =>
            workPause({
                pool: conversation.pool,
                workId: run.runId,
                workKind: "run",
                waiter: { kind: "synthesis" },
                analysisId: run.analysisId,
                userId: run.session.identity.user,
                emit,
                retryDelaysMs: pauseRetryDelaysMs,
                run: { session: run.session, authorizer: conversation.runAuthorizer },
                logger: conversation.logger,
            }).afterFailure,
    };
    const runAgentTurns = registerRunAgentTurns(runAgentDeps);
    const dataProfile = registerDataProfileWorkflow({
        ...wf.dataProfile,
        resolveRefStores: deps.resolveRefStores ?? wf.dataProfile.resolveRefStores,
        leases,
        services,
        usageRecorder,
        toolOutputStore,
        pauseRetryDelaysMs,
        profileItems: { pool: conversation.pool, kinds: inboxKinds, wake },
    });
    const indexRootProfile = registerIndexRootProfileWorkflow({
        ...wf.dataProfile,
        resolveRefStores: deps.resolveRefStores ?? wf.dataProfile.resolveRefStores,
        leases,
        services,
        usageRecorder,
        toolOutputStore,
        pauseRetryDelaysMs,
        resolveProjectView: deps.resolveProjectView,
        runLauncher: conversation.runLauncher,
    });
    const fileIndexMove = registerFileIndexMove({
        pool: conversation.pool,
        embedding: conversation.embedding,
        runAuthorizer: conversation.runAuthorizer,
        logger: conversation.logger,
    });

    // The session runtime binds the per-session state to the thread behind the
    // tool boundary, thus one instance serves every report thread. It comes before
    // the conversation agent, because `start_report_session` takes its anchor
    // operation and pins the snapshot of a new session at the spawn.
    // The runtime takes the same root resolver as the session tools, because the pin reads the citation
    // evidence out of the run tree of the analysis.
    const reportSession = createReportSessionRuntime({
        pool: conversation.pool,
        resolveWorkspaceRoot: conversation.resolveWorkspaceRoot,
        logger: conversation.logger,
    });

    // The eyes of the composition resolve one time here. Thus the agent that looks at a page and
    // the tool that starts a session read one answer. No tool reads the precedence again.
    const eyes = resolveCompositionEyes(deps.eyes, conversation.chrome);

    const conversationAgent = createConversationAgent({
        ...conversation,
        executeAnalysisWorkflow: executeAnalysis,
        anchorReportSession: reportSession.ensureSessionState.bind(reportSession),
        usageRecorder,
        toolOutputStore,
        services,
        runModels,
        eyes,
        // The start tool passes it to the spawn, which emits the creation of a
        // report session. The same seam reaches the report agent below.
        provenance: deps.provenance,
        syncSessionFile,
        registerSubAgent: registerPausingSubAgent,
        resolveRefStores: deps.resolveRefStores ?? conversation.resolveRefStores,
        referenceDownloads,
        inbox: { kinds: inboxKinds, watches: threadWatches },
        instances,
        resolveProjectView: deps.resolveProjectView,
        runAgent: runAgentDeps,
        memory,
    });

    // The report agent is a singleton over the conversation deps, the same way the
    // session runtime is. Its preview tool writes the page into the analysis tree
    // and returns the path, thus the page write reaches no host seam.
    const reportVersionStore = createReportVersionStore({ pool: conversation.pool, logger: conversation.logger });
    const reportThreads = createThreadStore(conversation.pool);

    // The read cache of the production report path, with one view for each analysis. A preview
    // and the record that follows it are two tool calls over one draft, thus they meet the
    // same artifacts. The store carries the streamed hash and the parsed rows between them,
    // thus one unchanged file costs one hash and one parse.
    const reportArtifactReads = createArtifactReadStore();

    // The reference resolver of the report path, and its production wiring. A resolver reads
    // the pinned artifacts of one analysis, thus the factory binds one analysis and one caller
    // for each tool call. The cap gates the host read, and the resolver defaults it to 16 MiB.
    const makeProductionReportResolver = (scope: ReportResolverScope): Promise<ReferenceResolver> => {
        const openArtifact: OpenArtifact = async (path, use) => {
            const opened = await conversation.workspaceFs.readAccess.open(scope.session, path, { kind: "file" }, ({ handle, stats, target }) =>
                use({ handle, stats, key: target.canonical }),
            );
            if (opened.isErr()) return { kind: "absent" };
            return opened.value.kind === "ok"
                ? { kind: "ok", value: opened.value.value }
                : opened.value.kind === "out_of_scope"
                  ? { kind: "refused" }
                  : { kind: "absent" };
        };
        return Promise.resolve(
            createProductionResolver({
                openArtifact,
                readCache: reportArtifactReads.forAnalysis(scope.analysisId),
                cap: deps.reportHostReadCapBytes,
            }),
        );
    };
    const makeReportResolver = deps.makeReportReferenceResolver ?? makeProductionReportResolver;

    const reportAgent = createReportSessionAgent({
        model: conversation.model,
        pool: conversation.pool,
        embedding: conversation.embedding,
        workspaceFs: conversation.workspaceFs,
        gateway: reportSession.gateway,
        resolveWorkspaceRoot: conversation.resolveWorkspaceRoot,
        store: reportVersionStore,
        derivations: reportSession.derivations,
        threads: reportThreads,
        chrome: conversation.chrome,
        makeResolver: makeReportResolver,
        eyes,
        resolvePageAsset: deps.resolveReportPageAsset,
        makeSessionPages: deps.makeSessionPagePublisher,
        hostOrigin: deps.reportHostOrigin,
        resolvePageUrl: deps.resolveReportPageUrl,
        provenance: deps.provenance,
        syncSessionFile,
        logger: conversation.logger,
        toolOutputStore,
        scriptRuntime: conversation.scriptRuntime,
        services,
    });

    // The single registration point for every typed agent. A future thread type's
    // agent plugs in here at assembly with no embedder change. `conversation` is
    // required at the type level because boot resolves it unconditionally
    // (`boot.ts` backfill). `report` is required now that its agent registers here,
    // so a dropped registration fails tsc, and it does not surface only as a
    // resolution refusal. The `Partial` over the rest keeps the compiler honest
    // about a type that has no agent yet.
    const agents: Record<"conversation" | "report", TurnAgent> & Partial<Record<ThreadType, TurnAgent>> = {
        conversation: conversationAgent,
        report: reportAgent,
    };
    const agentResolver = createThreadAgentResolver(agents);
    const {
        background: callsOfProcess,
        wakeWaiting,
        wakeThread,
        ...chatTurns
    } = registerChatTurns({
        signals,
        inboxKinds,
        watches: threadWatches,
        pool: conversation.pool,
        logger: conversation.logger,
        provenance: deps.provenance,
        resolveProjectView: deps.resolveProjectView,
        agents: agentResolver,
        provider: conversation.provider,
        observer: conversation.observer,
        usageRecorder,
        askGateway,
        credentialFor: deps.credentialFor,
        onTurnStarted: deps.onTurnStarted,
        pauseRetryDelaysMs,
        runAgentTurns,
        moveFileIndexToScope: fileIndexMove.moveToScope,
        memory,
    });

    threadWaker.wake = wakeThread;

    const runCanceler = createRunCanceler({
        pool: conversation.pool,
        runCharge: executeAnalysisDeps.runCharge,
        runAuthorizer: conversation.runAuthorizer,
        // The end of a canceled run goes where the run engine emits the rest of the run.
        provenance: executeAnalysisDeps.provenance,
        logger: conversation.logger,
        releaseLeasesOf: (workflowIds) => leases.releaseOwnedBy(workflowIds),
        runItems: { kinds: inboxKinds, wake },
    });

    return {
        agents: agentResolver,
        runCanceler,
        closeMcpConnections: () => mcp.close(),
        backgroundCalls: { sweep: () => callsOfProcess.sweep(), drain: (timeoutMs) => callsOfProcess.drain(timeoutMs), wakeWaiting },
        closeSignals: async () => {
            await signalListener?.close();
        },
        mcpServerFailures: { of: mcp.failuresOf, all: mcp.allFailures },
        askGateway,
        chatTurns,
        work: createWork({
            pool: conversation.pool,
            runAuthorizer: conversation.runAuthorizer,
            logger: conversation.logger,
            stopTurn: (turnId) => chatTurns.stop(turnId),
            stopCall: (callId) => chatTurns.stopCall(callId),
            runCanceler,
            stopProfile: async (analysisId, workflowId) => {
                await stopDataProfile(
                    { pool: conversation.pool, logger: conversation.logger, notifyDataProfileSettled: wf.dataProfile.notifyDataProfileSettled },
                    analysisId,
                    workflowId,
                );
                // A canceled body runs no teardown, thus the lease of the profile ends here and not at its owner check.
                await leases.releaseOwnedBy([workflowId]).catch((failure: unknown) => {
                    const logger = conversation.logger ?? createNoopLogger();
                    logger.error("the sandbox lease of a stopped profile did not end", { analysisId, ...logger.errorFields(failure) });
                });
            },
        }),
        reportSession: { ensureSessionState: reportSession.ensureSessionState.bind(reportSession) },
        workflows: {
            executeAnalysis,
            sandboxStep,
            dataProfile,
            indexRootProfile,
        },
        triggerIndexRootProfile: (params) =>
            triggerIndexRootProfile(
                {
                    pool: conversation.pool,
                    logger: conversation.logger,
                    runAuthorizer: conversation.runAuthorizer,
                    runLauncher: conversation.runLauncher,
                    resolveProjectView: deps.resolveProjectView,
                    workflow: indexRootProfile,
                },
                params,
            ),
        removeIndexRootProfiles: (params) =>
            removeIndexRootProfiles(
                { pool: conversation.pool, logger: conversation.logger, releaseLeasesOf: (workflowIds) => leases.releaseOwnedBy(workflowIds) },
                params,
            ),
        reconcileIndexRootProfiles: () => reconcileIndexRootProfiles(conversation.pool),
        moveFileIndexToProject: (move) => moveFileIndexToProject(conversation.pool, move),
        citationResolver,
        memory,
        runs: {
            decisionsOf: async (runId) => unwrapOrThrow(await decisionsOf(conversation.pool, runId)),
            openAsksOf: async (analysisId) => unwrapOrThrow(await openRunAsksOf(conversation.pool, analysisId)),
            openAsksOfRuns: async (runIds) => unwrapOrThrow(await openRunAsksOfRuns(conversation.pool, runIds)),
            answerAsk: async (input) => unwrapOrThrow(await answerRunAsk(conversation.pool, inboxKinds, input)),
        },
        approvePlan: (input) =>
            approvePlan(
                {
                    pool: conversation.pool,
                    services,
                    executeAnalysisWorkflow: executeAnalysis,
                    runAuthorizer: conversation.runAuthorizer,
                    runLauncher: conversation.runLauncher,
                    extendAnalysisFarm: conversation.extendAnalysisFarm,
                    logger: conversation.logger,
                    provenance: deps.provenance,
                    runModels,
                    moveFileIndexToScope: fileIndexMove.moveToScope,
                },
                input,
            ),
        retryRun: (input) =>
            retryRun(
                {
                    pool: conversation.pool,
                    services,
                    executeAnalysisWorkflow: executeAnalysis,
                    runAuthorizer: conversation.runAuthorizer,
                    runLauncher: conversation.runLauncher,
                    extendAnalysisFarm: conversation.extendAnalysisFarm,
                    logger: conversation.logger,
                    runModels,
                    moveFileIndexToScope: fileIndexMove.moveToScope,
                },
                input,
            ),
    };
}
