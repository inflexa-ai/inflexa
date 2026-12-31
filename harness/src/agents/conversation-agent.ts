/**
 * The conversation agent — the harness composition root.
 *
 * `createConversationAgent` is the one place dependencies are exploded apart
 * (see the harness-durable-runtime spec): it receives the shared deps once — `ChatProvider`, `Pool`,
 * `EmbeddingProvider`, the model id — and hands each tool exactly what it
 * needs. Pure leaf tools take nothing; dependency-bearing tools get their
 * factory inputs. By the time `runLoop` sees a tool it is fully dep-bound;
 * the wiring lines below *are* the dependency graph, made visible.
 *
 * The system prompt is static composition — SOUL kernel + SOUL conversational
 * + the conversation prompt — with no processor pipeline.
 *
 * `execute_analysis` is wired here — it launches the DBOS `executeAnalysis` parent
 * workflow under `workflowId = runId` (the bare run UUID) through the
 * `RunLauncher` and returns the runId. The run puts its events into the inbox of the
 * thread that launched it. `start_report_session` is the one report path.
 * It starts a report thread as a child of the conversation, and the Report
 * Builder composes the report in that thread.
 * The workspace read surface (`read_file`, `grep`, `workspace_search`) is
 * wired here over the `WorkspaceFilesystem` seam, and the write pair
 * (`write_file`, `edit_file`) over the session-scoped `WorkspaceMutator` —
 * confined to the analysis root, with one provenance session event per
 * successful write.
 */

import type { Pool } from "pg";

import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../workflows/execute-analysis.js";
import type { EnsureSessionStateResult } from "../app/report-session-runtime.js";
import type { ToolOutputStore } from "../loop/tool-output.js";
import type { AgentDefinition } from "../loop/types.js";
import type { SubAgentRegistrar } from "../loop/sub-agent.js";
import type { ChatProvider, EmbeddingProvider } from "../providers/types.js";
import type { Tool } from "../tools/define-tool.js";
import { createReadToolOutputTool } from "../tools/read-tool-output.js";
import type { ExtendAnalysisFarm } from "../sandbox/types.js";
import type { AskDataReader } from "../workspace/data-reader.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import type { ResolveWorkspaceRoot } from "../workspace/paths.js";
import type { MemoryPort } from "../memory/port.js";
import { createPostgresMemory } from "../memory/postgres-memory.js";
import { findQuotedUserTurn } from "../memory/postgres-store.js";
import { createEditIntentStore } from "../state/edit-intents.js";
import { composeSystemPrompt } from "./system-prompt.js";
import { renderTurnCap } from "../prompts/briefing.js";

import type { KnowledgeClient } from "../tools/knowledge/index.js";
import { createRenderTemplateTool } from "../tools/knowledge/render-template.js";
import { plannerCatalogOf } from "./sandbox-catalog.js";
import { catalogOf, mcpFailureNotice, requiredRoleSetup, resolveOwned, type CatalogServices } from "../catalog/equip.js";
import { ownerOf, ownersOf } from "../catalog/owner.js";
import type { RunModels } from "../catalog/snapshot.js";
import type { AnalysisOwner, CatalogSession, UserOwner } from "../catalog/types.js";
import { agentOfRole } from "../catalog/resolve.js";
import { createSkillTools } from "../tools/sandbox/skills.js";
import type { TurnAgent, TurnScope } from "./turn-agent.js";

// Dependency-bearing tool factories.
import { createAnalogyRole, createInspectDataProfileTool, createInspectRunTool, createPlannerRole } from "../tools/research/index.js";
import { createAgentTools } from "../tools/agents.js";
import { createSuggestAnswerTool } from "./run-asks.js";
import { createCallLock } from "../loop/call-lock.js";
import {
    createDrawFileRegionTool,
    createEditFileTool,
    createFileStatTool,
    createGrepTool,
    createListFilesTool,
    createReadFileRegionsTool,
    createReadFileTool,
    createSessionWorkspaceMutator,
    createReadPlanTool,
    createWorkspaceSearchTool,
    createWriteFileTool,
    type CanMakeRegion,
} from "../tools/workspace/index.js";
import { createLookTool, createShowTool } from "../tools/display/index.js";
import { createRecallMemoryTool, createRememberTool } from "../tools/memory/index.js";
import type { EnvironmentStorePaths } from "../config/environment-stores.js";
import { createListAvailablePackagesTool } from "../tools/sandbox/list-available-packages.js";
import { createDownloadTool, type DownloadToolBase } from "../tools/downloads/download.js";
import { createExecuteAnalysisTool } from "../tools/execute-analysis.js";
import type { ResolveReportAsset } from "../report-render/assets.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import type { EndDeadRun } from "../execution/run-canceler.js";
import type { RunLauncher } from "../execution/run-launcher.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import type { ProvenanceSeam } from "../provenance/seam.js";
import type { NameSessionFiles, SyncSessionFile } from "../workspace/session-files.js";
import { createStartReportSessionTool } from "../tools/start-report-session.js";
import type { Logger } from "../lib/logger.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { AgentSession } from "../auth/types.js";
import type { CompactionRules } from "../loop/compaction.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { createMeasureGenomeTool } from "../tools/script/measure-genome.js";
import { createMeasureImageTool } from "../tools/script/measure-image.js";
import { createMeasureRowsTool } from "../tools/script/measure-rows.js";
import { createMeasureSignalTool } from "../tools/script/measure-signal.js";
import { createMeasureVolumeTool } from "../tools/script/measure-volume.js";
import type { ScriptRuntime } from "../tools/script/run-script.js";
import { createScriptFileTools } from "../tools/script/file-tools.js";
import { createScriptScratch } from "../tools/script/scratch.js";
import { conversationSessionDir } from "../workspace/paths.js";
import type { ThreadWatches } from "../app/thread-stream.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { createWaitTool } from "../tools/wait.js";
import { createWatchTool } from "../tools/watch.js";
import type { AgentInstances } from "./instances.js";
import { createRunAgentRole, readRunOf, type RunAgentDeps } from "./run-agent-turn.js";
import { resolveProjectViewOf, type ResolveProjectView } from "../workspace/project-view.js";

/** Canonical agent id — the single source of truth. */
export const CONVERSATION_AGENT_ID = "conversation-agent" as const;

/** Runaway guard — heavy tool-driving turns need generous headroom. */
const CONVERSATION_MAX_ITERATIONS = 200;

const CONVERSATION_COMPACTION: CompactionRules = { hardCap: 180_000 };

/**
 * The shared dependencies the composition root explodes apart. The environment
 * store paths give this agent and its planner the same view of what is staged and
 * what is importable that a sandbox agent has — read host-side, so answering
 * "does this environment have X?" costs a lookup rather than a container.
 */
/**
 * What a host tool factory gets for one turn: the session of the turn, and the owner of each level of the
 * customization, as `ownerOf` gives them. A host never builds an owner.
 */
export type HostToolTurn = {
    readonly session: CatalogSession;
    readonly owners: { readonly user: UserOwner; readonly analysis: AnalysisOwner };
};

export type ConversationAgentDeps = EnvironmentStorePaths & {
    /** What the `download` tool needs. The assembly gives it when the host binds a download folder. Absent: no agent downloads. */
    readonly downloads?: DownloadToolBase;
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    /**
     * LLM usage-accounting seam, handed to every loop-driving tool this agent
     * owns so a sub-agent's calls land in the same ledger as the turn's.
     * Omitted falls back to the no-op recorder.
     */
    readonly usageRecorder?: UsageRecorder;
    /** Holds the long tool results. Each loop-driving tool gives the same store to its sub-agent. */
    readonly toolOutputStore: ToolOutputStore;
    /** Finds the files of the picture library for `look` and `show`. It has no default, because only the host knows if its process has an installation. */
    readonly resolveReportAsset: ResolveReportAsset;
    /**
     * The agent catalog. Each turn reads it: the connectors, the skills, and the MCP servers of the agent, the
     * executors of `execute_analysis`, and whether the analogy reasoner is on.
     */
    readonly services: CatalogServices;
    /** The model of the step agents and of the run agent that the host serves now. A launch keeps them in the setup of its run. */
    readonly runModels: RunModels;
    /** The LLM seam every loop-driving tool runs its sub-agent on. */
    readonly provider: ChatProvider;
    /**
     * Makes the function of each sub-agent of the agent: the planner and the analogy reporter. The assembly gives
     * `registerSubAgent`, thus a sub-agent of a turn workflow runs as a child workflow. A test gives `inProcessSubAgent`.
     */
    readonly registerSubAgent: SubAgentRegistrar;
    /** Postgres pool — plan persistence, run inspection, workspace index, working memory. */
    readonly pool: Pool;
    /** Embedding seam — workspace semantic search. */
    readonly embedding: EmbeddingProvider;
    /** Workspace filesystem read seam — `read_file` and `grep`. */
    readonly workspaceFs: WorkspaceFilesystem;
    /** The right of the person to draw a region. It has no default, because only the host knows it. */
    readonly canMakeRegion: CanMakeRegion;
    /** Asks the data reader of the host about a file. Absent: the host has no reader, and the agent has no `measure_` tool. */
    readonly askDataReader?: AskDataReader;
    /** Model id — provenance / metric label; the provider owns the wire model. */
    readonly model: string;
    /**
     * Registered `executeAnalysis` workflow callable — produced by
     * `registerExecuteAnalysis` (wired by `assembleCoreRuntime`). `execute_analysis`
     * launches it through the `RunLauncher` seam to start the run.
     */
    readonly executeAnalysisWorkflow: (input: ExecuteAnalysisInput) => Promise<ExecuteAnalysisResult>;
    /**
     * The anchor operation of the report session runtime — produced by
     * `createReportSessionRuntime` and wired by `assembleCoreRuntime`. The spawn
     * of `start_report_session` runs it after the seed of the child lands, thus
     * the transcript anchor and the data snapshot pin at one moment.
     */
    readonly anchorReportSession: (threadId: string, session: AgentSession) => Promise<EnsureSessionStateResult>;
    /** Workspace-root resolution seam (see workspace/paths.ts). */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /**
     * Async-edge run-authorization seam — injected, not constructed here.
     * `execute_analysis` turns the caller's opaque auth into a
     * durable `RunSession` through it. The managed root injects the platform
     * realization; the OSS root injects the local one.
     */
    readonly runAuthorizer: RunAuthorizer;
    /**
     * Durable-run launch seam — `execute_analysis` starts its
     * workflows through it so the durability engine stays out of the tools.
     */
    readonly runLauncher: RunLauncher;
    /** The end of a run whose workflow ended and whose row did not. `execute_analysis` calls it when such a run holds the slot of its plan. */
    readonly endDeadRun: EndDeadRun;
    /**
     * The knowledge service client, for the planner that `start_agent` starts.
     * Absent, the planner attaches no knowledge tool. The conversation agent
     * itself gets `knowledge_recommend` through `hostTools`, from the embedder.
     */
    readonly knowledge?: KnowledgeClient;
    /**
     * The provenance seam. `start_report_session` hands it to its spawn, which
     * emits the creation of the session at the moment that the child lands.
     * The session-scoped mutator behind `write_file` and `edit_file` emits one
     * `write-file` session event for each successful write.
     */
    readonly provenance?: ProvenanceSeam;
    /** Keeps the facts of the files and the report sessions of a chat. The assembly gives it. Absent on a host with no provenance log. */
    readonly provRecorder?: ProvFactKeeper;
    /**
     * The notice of each file that the agent writes: a derived file or a script of `run_script`, owned by the thread,
     * and a `write_file` or `edit_file` write, owned by the analysis. In the assembled runtime it writes the ledger row,
     * then it gives the host copy. See `SyncSessionFile` and `withSessionItems`.
     */
    readonly syncSessionFile?: SyncSessionFile;
    /** The store of the line that says what a script does, for the script and the files that it made. */
    readonly nameSessionFiles?: NameSessionFiles;
    /**
     * The tools of the host for one turn, after the built-in tools. The harness does not know what they do. Each gets
     * the same `ToolContext` (with `ask`) as a built-in tool. A host that gives a different list in a later turn
     * changes the tools of the conversation, and the prompt cache of the provider misses at that turn.
     */
    readonly hostTools?: (turn: HostToolTurn) => readonly Tool[] | Promise<readonly Tool[]>;
    /** Where the VM of `run_script` comes from. A bundled host gives the embedded paths; see `ScriptRuntime`. */
    readonly scriptRuntime?: ScriptRuntime;
    /**
     * The farm-extension seam of the embedder. When it is bound,
     * `execute_analysis` links the packages of the plan into the farm of the
     * analysis before the launch, and a pool miss refuses the launch. Without
     * it, the link pass returns at once.
     */
    readonly extendAnalysisFarm?: ExtendAnalysisFarm;
    /** The inbox of the threads, which `wait` reads. The assembly gives it. Absent: the agent has no `wait`. */
    readonly inbox?: { readonly kinds: KindRegistry; readonly watches: ThreadWatches };
    /** The cap of one `wait` in seconds. Absent: `WAIT_CAP_SECONDS`. */
    readonly waitCapSeconds?: number;
    /** The agent instances: the planner and the analogy agent of each thread. The assembly gives them. Absent: each call runs a fresh sub-agent. */
    readonly instances?: AgentInstances;
    /** The read view of a session (`CoreRuntimeDeps.resolveProjectView`). The assembly gives it. */
    readonly resolveProjectView: ResolveProjectView;
    /** The run agents of the runs, which `send_to_agent` reaches after their run. The assembly gives them. Absent: no message reaches a run agent after its run. */
    readonly runAgent?: RunAgentDeps;
    /** Optional memory port shared with turns and runs. Defaults to the Postgres realization over `pool`. */
    readonly memory?: MemoryPort;
};

/**
 * The conversation agent. The sub-agent workflows of its tools register one time, when the agent is made. Each turn
 * builds the `AgentDefinition` of the turn from the catalog of the moment, thus a change of the catalog reaches the
 * next turn, and the tools stay the same for the whole turn.
 */
export type ConversationAgent = TurnAgent;

/** The refusal text when a cross-user message to a run agent cannot verify the sender's project read access. */
export const RUN_MESSAGE_REFUSED = "The run of another person cannot take your message because your project access could not be verified.";

/** Verify that a message into a run agent matches its analysis and project scope, and for another user verifies project read access. */
export async function admitCrossUserRunMessage(
    deps: { readonly resolveProjectView: ResolveProjectView; readonly logger: Logger },
    session: AgentSession,
    runId: string,
): Promise<string | undefined> {
    const { session: runSession } = await readRunOf(runId);
    if (
        runSession.scope.kind !== "analysis" ||
        session.scope.kind !== "analysis" ||
        runSession.scope.analysisId !== session.scope.analysisId ||
        runSession.scope.projectId !== session.scope.projectId
    ) {
        return RUN_MESSAGE_REFUSED;
    }
    if (runSession.identity.user === session.identity.user) return undefined;
    const view = await resolveProjectViewOf(deps.resolveProjectView, session, undefined, deps.logger);
    return view.match(
        () => undefined,
        () => RUN_MESSAGE_REFUSED,
    );
}

/** Make the conversation agent with every tool fully dep-bound. */
export function createConversationAgent(deps: ConversationAgentDeps): ConversationAgent {
    const {
        provider,
        pool,
        embedding,
        workspaceFs,
        model,
        executeAnalysisWorkflow,
        runAuthorizer,
        runLauncher,
        hostTools,
        farmLockFile,
        imagePackagesFile,
        readPoolInventory,
        downloads,
        usageRecorder,
        toolOutputStore,
        services,
    } = deps;
    const memory =
        deps.memory ??
        createPostgresMemory({
            pool,
            embedding,
            usageRecorder,
            logger: deps.logger,
        });
    // The write path of this agent: coordinates resolve per call from the
    // session's analysis scope, the write prefix is the analysis root, and
    // every successful write emits a `write-file` provenance session event.
    const mutator = createSessionWorkspaceMutator({
        resolveWorkspaceRoot: deps.resolveWorkspaceRoot,
        provenance: deps.provenance,
        provRecorder: deps.provRecorder,
        syncSessionFile: deps.syncSessionFile,
        logger: deps.logger,
    });

    // The scratch directory of each conversation: the scripts of `run_script`, and the files that they derive.
    const scriptScratch = createScriptScratch({
        resolveWorkspaceRoot: deps.resolveWorkspaceRoot,
        sessionDir: conversationSessionDir,
        provenance: deps.provenance,
        provRecorder: deps.provRecorder,
        syncSessionFile: deps.syncSessionFile,
        nameSessionFiles: deps.nameSessionFiles,
        logger: deps.logger,
    });

    // The direct tool and the script tool are one instance. A file that a script computes then reaches the path
    // that the user names, and its content never passes through the reply of the model.
    const writeFileTool = createWriteFileTool({ mutator });
    const { askDataReader } = deps;
    const readerDeps = askDataReader === undefined ? undefined : { readAccess: workspaceFs.readAccess, askDataReader };
    const readerTools =
        readerDeps === undefined
            ? []
            : [
                  createMeasureRowsTool(readerDeps),
                  createMeasureImageTool(readerDeps),
                  createMeasureSignalTool(readerDeps),
                  createMeasureGenomeTool(readerDeps),
                  createMeasureVolumeTool(readerDeps),
              ];

    // Each sub-agent registers its workflow here, one time, before DBOS launches.
    const plannerRole = createPlannerRole(
        {
            conversation: { provider, model },
            pool,
            usageRecorder,
            toolOutputStore,
            services,
            workspace: { workspaceFs, pool, embedding, logger: deps.logger },
            scriptRuntime: deps.scriptRuntime,
            knowledge: deps.knowledge,
            instances: deps.instances,
            farmLockFile,
            imagePackagesFile,
            readPoolInventory,
            canDownload: downloads !== undefined,
            logger: deps.logger,
        },
        deps.registerSubAgent,
    );
    const analogyRole = createAnalogyRole(
        {
            provider,
            model,
            services,
            usageRecorder,
            toolOutputStore,
            logger: deps.logger,
            scriptRuntime: deps.scriptRuntime,
            instances: deps.instances,
            pool,
        },
        deps.registerSubAgent,
    );
    const runAgentRole = deps.runAgent === undefined ? undefined : createRunAgentRole(deps.runAgent, deps.registerSubAgent);
    // The calls of one reply that start an agent take their place in one order. Refer to `callInstance`.
    const agentCallOrder = createCallLock();
    const waitTool = deps.inbox === undefined ? undefined : createWaitTool({ pool, ...deps.inbox, capSeconds: deps.waitCapSeconds });
    const executeAnalysisDeps = {
        pool,
        services,
        executeAnalysisWorkflow,
        runAuthorizer,
        runLauncher,
        endDeadRun: deps.endDeadRun,
        farmLockFile,
        imagePackagesFile,
        readPoolInventory,
        extendAnalysisFarm: deps.extendAnalysisFarm,
        logger: deps.logger,
        runModels: deps.runModels,
    };

    const forTurn = async (turn: TurnScope): Promise<AgentDefinition> => {
        // The chat and the analogy agent come from the catalog of the thread owner. The executors that an ad hoc run can
        // take come from the catalog of the analysis, because a run belongs to the analysis.
        const personal = catalogOf(services, ownerOf("chat", turn.session), turn.session);
        const analysis = catalogOf(services, ownerOf("executor", turn.session), turn.session);
        const [resolved, resolvedAnalysis] = await Promise.all([resolveOwned(personal), resolveOwned(analysis)]);
        const { agent: chat, equipment } = await requiredRoleSetup(services, personal, resolved, "chat");
        const turnHostTools = hostTools === undefined ? [] : await hostTools({ session: turn.session, owners: ownersOf(turn.session) });
        const analogyOn = agentOfRole(resolved, "analogy") !== undefined;
        // The agents of this conversation: a new one with `start_agent`, and a message to one with `send_to_agent`.
        const agentTools = createAgentTools({
            roles: [plannerRole, ...(analogyOn ? [analogyRole] : []), ...(runAgentRole === undefined ? [] : [runAgentRole])],
            instances:
                deps.instances === undefined
                    ? undefined
                    : {
                          instances: deps.instances,
                          pool,
                          admitToRun: (session, runId) =>
                              admitCrossUserRunMessage(
                                  { resolveProjectView: deps.resolveProjectView, logger: deps.logger ?? createNoopLogger() },
                                  session,
                                  runId,
                              ),
                      },
            order: agentCallOrder,
        });

        // The lookups and the light work on tables run in a script (`run_script`). Each tool asks no approval.
        const scriptTools: Tool[] = [
            // Tables of the workspace in, derived files and chart files out.
            ...createScriptFileTools({
                workspaceFs,
                scratch: scriptScratch,
            }),
            writeFileTool,
            ...readerTools,
            // The attached connectors: by default the identifier, annotation, network, structure, literature, web,
            // compound, target, variant, safety, trial, and dataset lookups.
            ...equipment.connectorTools,
            ...equipment.mcp.script,
        ];

        const tools: Tool[] = [
            ...(downloads === undefined ? [] : [createDownloadTool({ ...downloads, githubToken: equipment.githubToken })]),
            // What the STORE holds, pool-scope where the embedder binds the reader:
            // the ask flow of this agent marks the packages the pool does not hold,
            // and the farm of a new analysis is empty — a farm view here would read
            // every pool package as absent. The farm-lock fallback keeps a host
            // with no pool reader on the old answer.
            createListAvailablePackagesTool({
                farmLockFile,
                imagePackagesFile,
                readPoolInventory,
            }),
            // Execution.
            createInspectRunTool(pool),
            ...(waitTool === undefined ? [] : [waitTool, createWatchTool(pool)]),
            // The dataset's own record. No file backs it — the DB row is the only copy.
            createInspectDataProfileTool(pool, workspaceFs.readAccess),
            ...agentTools,
            // The run agent asks the person. The chat helps on request with a suggestion that the person sends.
            ...(deps.instances === undefined ? [] : [createSuggestAnswerTool({ pool })]),
            createExecuteAnalysisTool(executeAnalysisDeps, plannerCatalogOf(resolvedAnalysis)),
            // The one report path. The tool starts a report thread as a child of the
            // conversation, and the user composes the report there with the Report
            // Builder.
            createStartReportSessionTool({
                pool,
                anchorSession: deps.anchorReportSession,
                provenance: deps.provenance,
                provRecorder: deps.provRecorder,
                memory,
                logger: deps.logger,
            }),
            // Display.
            createLookTool({ pool, workspaceFs, resolveAsset: deps.resolveReportAsset, askDataReader }),
            createShowTool({ pool, workspaceFs, resolveAsset: deps.resolveReportAsset, askDataReader }),
            createReadPlanTool(pool),
            // Workspace semantic search + raw read/grep over the read seam.
            createWorkspaceSearchTool(pool, embedding, workspaceFs.readAccess, { logger: deps.logger }),
            createReadFileTool(workspaceFs),
            createListFilesTool(workspaceFs, pool),
            createFileStatTool(workspaceFs, pool),
            createGrepTool(workspaceFs),
            createReadFileRegionsTool({ workspaceFs, pool }),
            createDrawFileRegionTool({ workspaceFs, pool, canMakeRegion: deps.canMakeRegion, askDataReader }),
            createReadToolOutputTool(toolOutputStore),
            // The test render of a template directory that the agent wrote.
            createRenderTemplateTool(workspaceFs),
            // Workspace write pair over the session-scoped mutate seam. The working
            // directory of this agent is the analysis root, so a write lands
            // anywhere inside its own analysis tree; `..`, a foreign analysis, and
            // a symlink escape stay refused. No sandbox is involved — the mutator
            // writes host-side, exactly as it does for a sandbox agent.
            writeFileTool,
            createEditFileTool({ mutator, workspaceFilesystem: workspaceFs, intents: createEditIntentStore(pool) }),
            // Memory.
            createRememberTool({
                memory,
                findQuotedUserTurn: (args) => findQuotedUserTurn(pool, args),
            }),
            createRecallMemoryTool({
                memory,
            }),
            ...Object.values(createSkillTools({ store: equipment.skillStore, skills: equipment.skills })),
            ...equipment.mcp.direct,
            // Host-contributed tools ride the same context and dispatch path as the
            // built-ins; appended last so the built-in roster order stays fixed.
            ...turnHostTools,
        ];

        const prompt = [chat.prompt, equipment.skillIndex, renderTurnCap(CONVERSATION_MAX_ITERATIONS), mcpFailureNotice(equipment.mcp.unavailable)]
            .filter((part) => part !== undefined)
            .join("\n\n");
        return {
            id: CONVERSATION_AGENT_ID,
            systemPrompt: composeSystemPrompt(prompt, { identity: true, conversational: true }),
            model,
            tools,
            scriptTools,
            scriptRuntime: deps.scriptRuntime,
            scriptScratch,
            maxIterations: CONVERSATION_MAX_ITERATIONS,
            compaction: CONVERSATION_COMPACTION,
        };
    };

    return { id: CONVERSATION_AGENT_ID, forTurn };
}
