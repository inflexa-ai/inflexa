/**
 * The Report Builder agent -- the agent that talks to the user on a report thread.
 *
 * `createReportSessionAgent` is the composition root of the report path. It gets
 * the shared deps one time, and it hands each tool exactly what it needs. The
 * authoring tools, the listing tool, the preview tool, the look tool, and the record
 * tool bind to the session-state gateway, thus one assembled definition serves every
 * thread, and the per-session state stays behind the tool boundary.
 *
 * The roster is read-only toward the analysis. It holds the workspace read tools,
 * the workspace search, the run inspection, and the data-profile inspection. It
 * holds no planner, no run launcher, no working-memory write, and no sandbox
 * mutate surface. Thus no tool starts a run, and no tool changes an analysis. The
 * roster omits those tools, and no runtime guard blocks them. No tool runs a
 * container.
 *
 * A derivation of a table runs in a script (`run_script`), and it changes no
 * analysis: it mints no run id, it registers no artifact, and it writes under the
 * directory of the session alone.
 *
 * The definition carries no per-session value. The system prompt composes through
 * `composeSystemPrompt` with the identity part and the conversational part, the
 * same composition as the conversation agent. Thus the prompt prefix stays constant
 * across threads, and the provider cache reuses it.
 */

import { catalogOf, mcpFailureNotice, requiredRoleSetup, resolveOwned, type CatalogServices } from "../catalog/equip.js";
import { ownerOf } from "../catalog/owner.js";
import { createSkillTools } from "../tools/sandbox/skills.js";
import type { TurnAgent, TurnScope } from "./turn-agent.js";
import type { Pool } from "pg";

import type { CompactionRules } from "../loop/compaction.js";
import type { ToolOutputStore } from "../loop/tool-output.js";
import type { AgentDefinition } from "../loop/types.js";
import { createReadToolOutputTool } from "../tools/read-tool-output.js";
import type { ReportSessionStateStore } from "../state/report-session-state.js";
import type { Tool } from "../tools/define-tool.js";
import type { EmbeddingProvider, ProviderOptions } from "../providers/types.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { reportSessionDir, type ResolveWorkspaceRoot } from "../workspace/paths.js";
import { createReadPdfTool, createRenderChartTool } from "../tools/script/file-tools.js";
import type { Logger } from "../lib/logger.js";
import type { ThreadStore } from "../memory/thread-store.js";
import type { ReferenceResolver, ReportResolverScope } from "../report-model/reference-resolver.js";
import type { ReportVersionStore } from "../state/report-versions.js";
import type { ReportSessionStateGateway } from "../tools/report-authoring/authoring-tools.js";
import { createReportAuthoringTools, refuseSecondRunOf } from "../tools/report-authoring/authoring-tools.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import type { ProvenanceSeam } from "../provenance/seam.js";
import type { NameSessionFiles, SyncSessionFile } from "../workspace/session-files.js";
import { createListPinnedArtifactsTool, createLookAtBlockTool, createPreviewReportTool, createRecordVersionTool } from "../tools/report-session/index.js";
import type { ResolveReportAsset } from "../report-render/assets.js";
import { createFileStatTool, createGrepTool, createListFilesTool, createReadFileTool, createWorkspaceSearchTool } from "../tools/workspace/index.js";
import { createInspectDataProfileTool, createInspectRunTool } from "../tools/research/index.js";
import { composeSystemPrompt } from "./system-prompt.js";
import { renderTurnCap } from "../prompts/briefing.js";
import { createReportScriptTools } from "../tools/report-session/script-tools.js";
import type { ScriptRuntime } from "../tools/script/run-script.js";
import { createScriptScratch } from "../tools/script/scratch.js";

/** Canonical agent id -- distinct from the id of the old templating agent. */
export const REPORT_SESSION_AGENT_ID = "report-session" as const;

/**
 * Runaway guard. A full session — orient, compose each section, preview,
 * look, record — drives more small tool calls than a conversation turn, thus it
 * gets the headroom of the report runner (REPORT_AGENT_MAX_STEPS).
 */
const REPORT_SESSION_MAX_ITERATIONS = 200;

/** A session is one long turn that holds pictures, thus its hard cap is higher. */
const REPORT_SESSION_COMPACTION: CompactionRules = { hardCap: 250_000 };

/**
 * One tool call for each reply. Each authoring tool edits the one draft of the thread, and the calls of
 * one reply run at the same time, thus two edits in one round can land in either order.
 */
export const REPORT_SESSION_PROVIDER_OPTIONS: ProviderOptions = {
    anthropic: { disableParallelToolUse: true },
    openai: { parallelToolCalls: false },
};

/**
 * The shared dependencies of the report agent. The gateway binds the per-session
 * state to the thread, thus every tool that touches the state gets the same
 * gateway. The resolver factory is optional, because a resolver realization can be
 * absent, and the preview tool and the record tool degrade as data when it is.
 */
export type ReportSessionAgentDeps = {
    /** Model id -- the provenance and metric label. The provider owns the wire model. */
    readonly model: string;
    /** Postgres pool -- workspace index, run inspection, and data-profile inspection. */
    readonly pool: Pool;
    /** Embedding seam -- workspace semantic search. */
    readonly embedding: EmbeddingProvider;
    /** Workspace filesystem read seam -- the four read tools. */
    readonly workspaceFs: WorkspaceFilesystem;
    /** Session-state gateway -- the authoring tools, the listing tool, the preview tool, the look tool, and the record tool bind to it. */
    readonly gateway: ReportSessionStateGateway;
    /** Workspace-root resolution seam -- the script tools and the record tool resolve the root per call. */
    readonly resolveWorkspaceRoot: ResolveWorkspaceRoot;
    /** Append-only version store -- the record tool gates the whole document first, then records one version. */
    readonly store: ReportVersionStore;
    /** Derivation ledger -- `write_derived` appends one record for each derived table. */
    readonly derivations: Pick<ReportSessionStateStore, "appendDerivation">;
    /** Thread store -- the record tool reads the anchor of the report thread, and the preview tool names it. */
    readonly threads: Pick<ThreadStore, "getThread" | "setAutoTitle">;
    /**
     * Reference-resolution factory -- absent until a realization lands; the preview tool, the look tool, and the
     * record tool degrade as data. The factory binds one analysis, thus a tool makes the resolver over the scope of the call.
     */
    readonly makeResolver?: (scope: ReportResolverScope) => Promise<ReferenceResolver>;
    /** The lookup of the picture library and its fonts. Omitted, the installation of the harness gives them. */
    readonly resolveAsset: ResolveReportAsset;
    /**
     * The provenance seam -- the acts of the session as typed events. The tools that change the draft, preview
     * the report, and record a version each emit through the session member. An unbound member emits nothing.
     */
    readonly provenance?: ProvenanceSeam;
    /** Absent on a host with no provenance log. */
    readonly provRecorder?: Pick<ProvFactKeeper, "record" | "recordIn">;
    /** The notice of each file that the session writes: the item in the assembled runtime, and the host copy. See `withSessionItems`. */
    readonly syncSessionFile?: SyncSessionFile;
    /** The store of the line that says what a script does, for the script and the files that it made. */
    readonly nameSessionFiles?: NameSessionFiles;
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    /** Adds `read_tool_output`. The loop of a report turn must keep its texts in the same store. */
    readonly toolOutputStore?: ToolOutputStore;
    /** Where the VM of `run_script` comes from. A bundled host gives the embedded paths; see `ScriptRuntime`. */
    readonly scriptRuntime?: ScriptRuntime;
    /** The agent catalog: the skills, the connectors, and the MCP servers of the reporter, read at each turn. */
    readonly services: CatalogServices;
};

/** Make the report agent with every tool bound to its deps. Each turn adds the skills and the MCP servers of the reporter. */
export function createReportSessionAgent(deps: ReportSessionAgentDeps): TurnAgent {
    const { model, pool, embedding, workspaceFs, gateway, resolveWorkspaceRoot, store, threads, makeResolver, logger } = deps;
    const { derivations, provenance, provRecorder, syncSessionFile } = deps;
    const { readAccess } = workspaceFs;
    // The seam rides into each tool that lands an act of the session, thus the composition binds it one
    // time and no tool reads a second source.
    const observation = provenance ? { provenance } : {};
    const authoring = createReportAuthoringTools(gateway, { ...observation, provRecorder, logger });

    const tools: Tool[] = [
        // The read surface toward the analysis. It roams the tree read-only.
        createReadFileTool(workspaceFs),
        createListFilesTool(workspaceFs, pool),
        createFileStatTool(workspaceFs, pool),
        createGrepTool(workspaceFs),
        ...(deps.toolOutputStore ? [createReadToolOutputTool(deps.toolOutputStore)] : []),
        createWorkspaceSearchTool(pool, embedding, workspaceFs.readAccess, { logger }),
        createInspectRunTool(pool),
        createInspectDataProfileTool(pool, workspaceFs.readAccess),
        // The gate of the draft. The edits of the draft are script tools below.
        authoring.finish_draft,
        // The orientation source of the pinned evidence. It reads the snapshot of the
        // thread, and it resolves the workspace root per call for the header columns.
        createListPinnedArtifactsTool({
            gateway,
            readAccess: workspaceFs.readAccess,
            logger,
        }),
        createPreviewReportTool({ gateway, readAccess, threads, makeResolver, ...observation, provRecorder, logger }),
        createLookAtBlockTool({ gateway, readAccess, makeResolver, resolveAsset: deps.resolveAsset, logger }),
        // The record tool. It gates the whole document, records one version, then prunes each
        // derived table that the recorded document does not bind.
        createRecordVersionTool({
            gateway,
            store,
            threads,
            pool,
            resolveWorkspaceRoot,
            readAccess,
            makeResolver,
            ...observation,
            provRecorder,
            logger,
        }),
    ];

    // A derivation of a table of up to the read cap runs in a script, thus it starts no container. The scripts
    // of a session stay in its directory.
    const scriptScratch = createScriptScratch({
        resolveWorkspaceRoot,
        sessionDir: reportSessionDir,
        provenance,
        provRecorder,
        syncSessionFile,
        nameSessionFiles: deps.nameSessionFiles,
        logger,
    });
    const scriptTools = [
        // The edits of the draft. Each binds to the gateway, thus two threads never share one draft, and a script
        // builds a section in one call. A refused edit comes back as data, thus the script reads `applied`.
        authoring.add_block,
        authoring.change_block,
        authoring.remove_block,
        authoring.move_block,
        authoring.set_title,
        authoring.read_outline,
        authoring.read_block,
        ...createReportScriptTools({ gateway, workspaceFs, resolveWorkspaceRoot, derivations, provenance, provRecorder, syncSessionFile, logger }),
        createReadPdfTool({ workspaceFs }),
        createRenderChartTool({ workspaceFs, scratch: scriptScratch }),
    ];

    const forTurn = async (turn: TurnScope): Promise<AgentDefinition> => {
        const owned = catalogOf(deps.services, ownerOf("reporter", turn.session), turn.session);
        const { agent: reporter, equipment } = await requiredRoleSetup(deps.services, owned, await resolveOwned(owned), "reporter");
        const prompt = [reporter.prompt, equipment.skillIndex, renderTurnCap(REPORT_SESSION_MAX_ITERATIONS), mcpFailureNotice(equipment.mcp.unavailable)]
            .filter((part) => part !== undefined)
            .join("\n\n");
        return {
            id: REPORT_SESSION_AGENT_ID,
            systemPrompt: composeSystemPrompt(prompt, { identity: true, conversational: true }),
            model,
            tools: [...tools, ...Object.values(createSkillTools({ store: equipment.skillStore, skills: equipment.skills })), ...equipment.mcp.direct],
            scriptTools: [...scriptTools, ...equipment.connectorTools, ...equipment.mcp.script],
            scriptRuntime: deps.scriptRuntime,
            scriptScratch,
            refuseScript: refuseSecondRunOf(gateway),
            maxIterations: REPORT_SESSION_MAX_ITERATIONS,
            compaction: REPORT_SESSION_COMPACTION,
            providerOptions: REPORT_SESSION_PROVIDER_OPTIONS,
        };
    };
    return { id: REPORT_SESSION_AGENT_ID, forTurn };
}
