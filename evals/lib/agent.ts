/**
 * The agents under test: the conversation agent as the CLI composes it, with the
 * host tools of the CLI, the planner that `start_agent` starts, and the report
 * agent of a report session. Each runs over deps that no tool reaches, and with
 * each tool swapped for a scripted one.
 *
 * A scripted tool keeps the id, the description, the JSON schema, and the
 * approval hook of the real tool, thus the model sees the same request as in
 * production, and the same calls ask the user. Only `execute` changes: it gives
 * the result that the case scripts, and it never touches a database, a sandbox,
 * or the network.
 */

import { realpathSync } from "node:fs";
import { join, posix } from "node:path";

import { err, ok, okAsync } from "neverthrow";

import { createConversationAgent } from "@inflexa-ai/harness/agents/conversation-agent.js";
import { resolveReportAssetFromInstallation } from "@inflexa-ai/harness/report-render/asset-lookup.js";
import { createReportSessionAgent } from "@inflexa-ai/harness/agents/report-session-agent.js";
import { createNoopLogger } from "@inflexa-ai/harness/lib/console-logger.js";
import { analogyAgentOf } from "@inflexa-ai/harness/tools/research/generate-analogy-report.js";
import { createStepReportTool } from "@inflexa-ai/harness/tools/sandbox/report-blocker.js";
import { createSubmitStepSummaryTool } from "@inflexa-ai/harness/tools/sandbox/submit-step-summary.js";
import { runAgentOf, type RunAgentToolDeps } from "@inflexa-ai/harness/agents/run-agent.js";
import {
    buildPlannerSearchTools,
    plannerAgentOf,
    plannerOfInvocation,
    plannerSetupOf,
    plannerTerminalTools,
    type GeneratePlanDeps,
} from "@inflexa-ai/harness/tools/research/generate-plan.js";
import {
    catalogOf,
    requiredRoleSetup,
    resolveOwned,
    type CatalogServices,
    type OwnedCatalog,
    type RoleSetup,
} from "@inflexa-ai/harness/catalog/equip.js";
import { ownerOf, singleCatalog } from "@inflexa-ai/harness/catalog/owner.js";
import { createInMemoryCatalog, NO_MCP_SERVERS } from "@inflexa-ai/harness/catalog/memory.js";
import { createDirectorySkillStore } from "@inflexa-ai/harness/catalog/skill-files.js";
import type { TemplateCatalog } from "@inflexa-ai/harness/catalog/templates.js";
import type { AgentRole, CatalogSession, SingleAgentRole } from "@inflexa-ai/harness/catalog/types.js";
import type { TurnScope } from "@inflexa-ai/harness/agents/turn-agent.js";
import { makeFakeWorkspaceFs } from "@inflexa-ai/harness/agents/sandbox/__fixtures__/deps.js";
import { createLocalRunAuthorizer } from "@inflexa-ai/harness/auth/local-run-authorizer.js";
import { unusedCitationResolver } from "@inflexa-ai/harness/citations/__fixtures__/resolver.js";
import type { ExecuteAnalysisResult } from "@inflexa-ai/harness/workflows/execute-analysis.js";
import type { EnsureSessionStateResult } from "@inflexa-ai/harness/app/report-session-runtime.js";
import type { RunLauncher } from "@inflexa-ai/harness/execution/run-launcher.js";
import { createPool } from "@inflexa-ai/harness/lib/storage.js";
import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { inProcessSubAgent } from "@inflexa-ai/harness/loop/sub-agent.js";
import type { ToolOutputStore } from "@inflexa-ai/harness/loop/tool-output.js";
import type { AgentDefinition } from "@inflexa-ai/harness/loop/types.js";
import { unusedChatProvider } from "@inflexa-ai/harness/providers/__fixtures__/chat-provider.js";
import type { EmbeddingProvider } from "@inflexa-ai/harness/providers/types.js";
import type { AskRequest } from "@inflexa-ai/harness/tools/approval/contract.js";
import { readOpenViews } from "@inflexa-ai/harness/app/open-view.js";
import { parseStructureUrl } from "@inflexa-ai/harness/contracts/structure-source.js";
import type { FileView } from "@inflexa-ai/harness/contracts/view.js";
import { readToolResultImages, withToolCallRecord, withToolResultImages, type Tool, type ToolContext, type ToolResultImage } from "@inflexa-ai/harness/tools/define-tool.js";
import { calledView, readCalledView, type ViewDeps } from "@inflexa-ai/harness/tools/display/called-view.js";
import { drawView } from "@inflexa-ai/harness/tools/display/draw-view.js";
import { A_CARD, placeViews, type AskedPlace, type PersonGot } from "@inflexa-ai/harness/tools/display/placement.js";
import { rowsText, tableFileName, type Cell } from "@inflexa-ai/harness/tools/script/file-tools.js";
import { createDrawView } from "@inflexa-ai/harness/report-render/picture.js";
import { memoryHost, memoryWorkspace } from "@inflexa-ai/harness/workspace/__fixtures__/read-access.js";
import type { WorkspaceFilesystem } from "@inflexa-ai/harness/workspace/filesystem.js";
import { createReadAccess } from "@inflexa-ai/harness/workspace/read-access.js";
import { defaultKindRegistry } from "@inflexa-ai/harness/inbox/kinds.js";
import { createAgentInstances, type AgentInstances } from "@inflexa-ai/harness/agents/instances.js";
import type { InstanceKind } from "@inflexa-ai/harness/state/agent-instances.js";
import type { WebSearchEngine } from "@inflexa-ai/harness/tools/research/web-search.js";
import type { createReadFileTool } from "@inflexa-ai/harness/tools/workspace/read-file.js";
import type { createWriteFileTool } from "@inflexa-ai/harness/tools/workspace/write-file.js";
import type { createEditFileTool } from "@inflexa-ai/harness/tools/workspace/edit-file.js";
import type { createListFilesTool } from "@inflexa-ai/harness/tools/workspace/list-files.js";
import type { createFileStatTool } from "@inflexa-ai/harness/tools/workspace/file-stat.js";
import type { createGrepTool } from "@inflexa-ai/harness/tools/workspace/grep.js";
import type { createWorkspaceSearchTool } from "@inflexa-ai/harness/tools/workspace/workspace-search.js";
import type { createReadPlanTool } from "@inflexa-ai/harness/tools/workspace/read-plan.js";
import type { createDownloadTool } from "@inflexa-ai/harness/tools/downloads/download.js";
import type { createRememberTool } from "@inflexa-ai/harness/tools/memory/remember.js";
import type { ReportAuthoringTools } from "@inflexa-ai/harness/tools/report-authoring/authoring-tools.js";
import type { chemblTool } from "@inflexa-ai/harness/tools/bio/chembl.js";
import type { openTargetsTool } from "@inflexa-ai/harness/tools/bio/opentargets.js";
import type { searchFaersTool } from "@inflexa-ai/harness/tools/bio/search-faers.js";
import type { targetSafetyTool } from "@inflexa-ai/harness/tools/bio/target-safety.js";
import type { createListPinnedArtifactsTool } from "@inflexa-ai/harness/tools/report-session/list-artifacts.js";
import type { createLookAtBlockTool } from "@inflexa-ai/harness/tools/report-session/look-at-block.js";
import type { createListAvailablePackagesTool } from "@inflexa-ai/harness/tools/sandbox/list-available-packages.js";
import type { createPreviewReportTool } from "@inflexa-ai/harness/tools/report-session/preview-report.js";
import type { createRecordVersionTool } from "@inflexa-ai/harness/tools/report-session/record-version.js";
import type { createInspectDataProfileTool } from "@inflexa-ai/harness/tools/research/inspect-data-profile.js";
import type { createInspectRunTool } from "@inflexa-ai/harness/tools/research/inspect-run.js";
import type { createExecuteAnalysisTool } from "@inflexa-ai/harness/tools/execute-analysis.js";
import type { createStartReportSessionTool } from "@inflexa-ai/harness/tools/start-report-session.js";
import type { createRecallMemoryTool } from "@inflexa-ai/harness/tools/memory/recall-memory.js";
import type { createWaitTool } from "@inflexa-ai/harness/tools/wait.js";
import type { createDrugGeneInteractionsTool } from "@inflexa-ai/harness/tools/bio/drug-gene-interactions.js";
import type { toolCallRecordKey } from "@inflexa-ai/harness/tools/define-tool.js";
import type { KnowledgeClient } from "@inflexa-ai/harness/tools/knowledge/client.js";
import type { PoolInventorySection } from "@inflexa-ai/harness/config/environment-stores.js";

import { evalDownloads } from "./downloads.js";
import { VIEW_TOOLS } from "./case.js";
import { ANALYSIS_ID, analysisScope, evalProjectView } from "./project.js";
import { runTexts, type EvalRun } from "./runner.js";
import { createRunInflexaTool } from "../../cli/src/modules/harness/inflexa_tool.ts";
import { createManageSourcesTool } from "../../cli/src/modules/harness/sources_tool.ts";
import { createLaunchDirTool } from "../../cli/src/modules/harness/launch_dir_tool.ts";

/** What a scripted tool gives: an ok value, or an error that the model reads. */
export type ScriptedResult<Value = unknown> = { readonly ok: Value } | { readonly error: string };

/** A script that keeps the real tool, for a tool whose `execute` is pure, such as the check of the `submit` of a planner. */
export const REAL_TOOL = "real";

/** The scripted result of a call, from its input and the files that the trial wrote before it. A tool with no script gives {@link UNSCRIPTED_ERROR}. */
export type ToolScript<Value = unknown> = ScriptedResult<Value> | ((input: unknown, written: WrittenFiles) => ScriptedResult<Value>) | typeof REAL_TOOL;

/** The text of each file that the write tools of one trial made, by its canonical path. */
export type WrittenFiles = ReadonlyMap<string, string>;

const WRITE_TOOLS: readonly string[] = ["write_file", "write_derived", "render_chart"];

export const canonicalPath = (path: string): string => posix.resolve(`/${ANALYSIS_ID}`, path);

/** What the model reads of the ok value of a tool: the value with no call record. */
type ResultOf<Factory extends (...args: never[]) => unknown> = ValueOf<ReturnType<Factory>>;
type ValueOf<T> = T extends Tool<infer _Input, infer Output> ? ModelValue<Output> : never;
type ModelValue<Output> = Output extends unknown ? Omit<Output, typeof toolCallRecordKey> : never;

/** What the tools with no `outputSchema` give. The type of a script checks its value against this. */
export type ToolResults = {
    readonly read_file: ResultOf<typeof createReadFileTool>;
    readonly write_file: ResultOf<typeof createWriteFileTool>;
    readonly edit_file: ResultOf<typeof createEditFileTool>;
    readonly list_files: ResultOf<typeof createListFilesTool>;
    readonly file_stat: ResultOf<typeof createFileStatTool>;
    readonly grep: ResultOf<typeof createGrepTool>;
    readonly workspace_search: ResultOf<typeof createWorkspaceSearchTool>;
    readonly read_plan: ResultOf<typeof createReadPlanTool>;
    readonly download: ResultOf<typeof createDownloadTool>;
    readonly remember: ResultOf<typeof createRememberTool>;
    readonly list_pinned_artifacts: ResultOf<typeof createListPinnedArtifactsTool>;
    readonly look_at_block: ResultOf<typeof createLookAtBlockTool>;
    readonly inspect_data_profile: ResultOf<typeof createInspectDataProfileTool>;
    readonly inspect_run: ResultOf<typeof createInspectRunTool>;
    readonly execute_analysis: ResultOf<typeof createExecuteAnalysisTool>;
    readonly start_report_session: ResultOf<typeof createStartReportSessionTool>;
    readonly recall_memory: ResultOf<typeof createRecallMemoryTool>;
    readonly list_launch_dir: ResultOf<typeof createLaunchDirTool>;
    readonly run_inflexa: ResultOf<typeof createRunInflexaTool>;
    readonly manage_sources: ResultOf<typeof createManageSourcesTool>;
    readonly list_available_packages: ResultOf<typeof createListAvailablePackagesTool>;
    readonly preview_report: ResultOf<typeof createPreviewReportTool>;
    readonly record_report_version: ResultOf<typeof createRecordVersionTool>;
    readonly wait: ResultOf<typeof createWaitTool>;
    readonly drug_gene_interactions: ResultOf<typeof createDrugGeneInteractionsTool>;
    readonly finish_draft: ValueOf<ReportAuthoringTools["finish_draft"]>;
    readonly chembl: ValueOf<typeof chemblTool>;
    readonly opentargets: ValueOf<typeof openTargetsTool>;
    readonly search_faers: ValueOf<typeof searchFaersTool>;
    readonly target_safety: ValueOf<typeof targetSafetyTool>;
};

/** The scripts of a case. A tool with an `outputSchema` is checked when its script runs: `misfits` gets each value that the tool cannot give. */
export type ToolScripts = Readonly<Record<string, ToolScript>> & { readonly [Id in keyof ToolResults]?: ToolScript<ToolResults[Id]> };

/** The agents that a case can run. A sandbox agent is built for each trial, over the tree of the trial. */
export type AgentKind =
    | "conversation"
    | "planner"
    | "planner-knowledge"
    | "report"
    | "analogy"
    | "runner"
    | "sandbox";

/** The agents that one composition serves for the whole run. */
export type StaticAgentKind = Exclude<AgentKind, "sandbox" | "runner">;

export const UNSCRIPTED_ERROR = "This tool is not available now.";

function refuse(): never {
    throw new Error("an eval agent never reaches this dependency");
}

const unusedEmbedding: EmbeddingProvider = { dimensions: 1536, embed: refuse };
const unusedRunLauncher: RunLauncher = { launchWith: refuse };
const unusedWebSearch: WebSearchEngine = { search: refuse };
const unusedToolOutputStore: ToolOutputStore = {
    put: () => okAsync(undefined),
    get: () => okAsync(null),
};

const REPO = join(import.meta.dir, "..", "..");

/**
 * Refuse a CLI that resolves a harness other than the one of this checkout. The host tools import the bare
 * `@inflexa-ai/harness`, which no plugin maps (see `harness-source.ts`), and the npm release of the
 * CLI install drops their approval hooks. Thus each approval case would grade a tool that never asks.
 */
function assertCliLinksWorkingHarness(): void {
    const resolved = realpathSync(Bun.resolveSync("@inflexa-ai/harness", join(REPO, "cli", "src")));
    const harness = realpathSync(join(REPO, "harness"));
    if (!resolved.startsWith(`${harness}/`)) {
        throw new Error(
            `the CLI resolves @inflexa-ai/harness to ${resolved}, not to the harness of this checkout. Run \`bun run harness:local\` in cli/.`,
        );
    }
}

/**
 * The host tools of the CLI (`cli/src/modules/harness/runtime.ts`, `hostTools`), minus
 * `knowledge_recommend`, which the CLI attaches only when a knowledge endpoint is configured.
 */
function cliHostTools(): Tool[] {
    assertCliLinksWorkingHarness();
    // Each factory gives a `Tool` of its own input type. The loop reads a tool through the erased
    // `Tool` shape only, the same as the `hostTools` list of the CLI.
    return [
        createRunInflexaTool(),
        createLaunchDirTool(),
        createManageSourcesTool(),
    ] as unknown as Tool[];
}

/** The pool of the agent. It never connects, because no tool of the agent runs. */
function unconnectedPool(): ReturnType<typeof createPool> {
    return createPool({
        host: "eval.invalid",
        port: "5432",
        database: "eval",
        user: "eval",
        password: "eval",
        sslMode: "disable",
    });
}

/** The repository root: the built-in skills are in its `skills/` tree. */
const REPO_ROOT = join(import.meta.dir, "..", "..");

/**
 * The agent catalog of an eval: the built-in agents with the release defaults, the built-in skills of the repository,
 * and no credential. A connector tool is scripted by its case, thus no lookup reaches the network.
 */
export function evalServices(templates?: TemplateCatalog): CatalogServices {
    return {
        catalogs: singleCatalog(
            createInMemoryCatalog({
                skills: createDirectorySkillStore([join(REPO_ROOT, "skills")]),
                templates,
            }),
        ),
        connectorBase: {
            citationResolver: unusedCitationResolver,
            toolOutputStore: unusedToolOutputStore,
            webSearch: unusedWebSearch,
        },
        mcp: NO_MCP_SERVERS,
        resolve: { stdio: "allow" },
    };
}

/** The analysis and the person of each eval. The catalogs give one catalog to each owner, thus the ids name no data. */
const EVAL_ANALYSIS_ID = "analysis-001";
const EVAL_USER_ID = "eval-user";
const EVAL_SESSION: CatalogSession = {
    identity: { user: EVAL_USER_ID, org: "local" },
    scope: analysisScope,
    auth: {},
};
const EVAL_TURN: TurnScope = { analysisId: EVAL_ANALYSIS_ID, session: EVAL_SESSION };

/** The catalog of the owner of `role` in the eval analysis. */
export function evalCatalogOf(services: CatalogServices, role: AgentRole): OwnedCatalog {
    return catalogOf(services, ownerOf(role, EVAL_SESSION), EVAL_SESSION);
}

/** The setup of the built-in agent of one role with its release defaults. */
async function builtinSetup(role: SingleAgentRole): Promise<RoleSetup> {
    const services = evalServices();
    const owned = evalCatalogOf(services, role);
    return requiredRoleSetup(services, owned, await resolveOwned(owned), role);
}

/** The conversation agent as the CLI composes it. */
export function conversationAgent(): Promise<AgentDefinition> {
    return createConversationAgent({
        resolveReportAsset: resolveReportAssetFromInstallation,
        provider: unusedChatProvider(),
        registerSubAgent: inProcessSubAgent,
        pool: unconnectedPool(),
        embedding: unusedEmbedding,
        workspaceFs: makeFakeWorkspaceFs(),
        canMakeRegion: refuse,
        askDataReader: refuse,
        resolveProjectView: () => Promise.resolve(evalProjectView()),
        model: "eval",
        executeAnalysisWorkflow: (): Promise<ExecuteAnalysisResult> => refuse(),
        anchorReportSession: (): Promise<EnsureSessionStateResult> => refuse(),
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/eval", id)),
        runAuthorizer: createLocalRunAuthorizer(),
        runLauncher: unusedRunLauncher,
        endDeadRun: refuse,
        services: evalServices(),
        toolOutputStore: unusedToolOutputStore,
        hostTools: () => cliHostTools(),
        downloads: evalDownloads,
        // The assembly gives the inbox, and the agent holds `wait` only with it. A case scripts `wait`, thus no watch starts.
        inbox: { kinds: defaultKindRegistry(), watches: { watch: refuse } },
        // The assembly gives the instances, and the agent holds `send_to_agent` only with them. A case scripts the agent tools.
        instances: unusedInstances(),
        runModels: { executor: "eval", run: "eval" },
    }).forTurn(EVAL_TURN);
}

/**
 * The knowledge service of the eval: one procedure for a bulk RNA-seq comparison of two groups, a claim for its test,
 * and a check with no finding. The procedure steps carry the step names of the skeleton fold, thus the planner gets
 * the quality control, the differential expression, and the enrichment step with their templates and settings. A
 * case overrides an operation with `knowledge`.
 */
export const EVAL_SNAPSHOT = { date: "2026-10-01", digest: "sha256:eval-knowledge" };
export const evalKnowledgeClient: KnowledgeClient = {
    recommend: () =>
        Promise.resolve({
            match: "applicable" as const,
            snapshot: EVAL_SNAPSHOT,
            procedure: [
                {
                    step: "qc_sample_structure",
                    method: { id: "M-0101", label: "PCA and sample correlation" },
                    rules: ["R-0011"],
                    package: { name: "DESeq2" },
                },
                {
                    step: "filter_low_counts",
                    method: { id: "M-0001", label: "filterByExpr (edgeR)" },
                    rules: ["R-0021"],
                    package: { name: "edgeR" },
                    parameters: [{ name: "min_count", value: 10 }],
                },
                {
                    step: "differential_expression",
                    method: { id: "M-0002", label: "DESeq2 Wald test" },
                    template: "tpl-deseq2-two-group@1.2.0",
                    template_label: "Two-group DESeq2 Wald test with apeglm shrinkage",
                    rules: ["R-0031"],
                    package: { name: "DESeq2" },
                    parameters: [{ name: "alpha", value: 0.05 }],
                },
                {
                    step: "shrink_lfc",
                    method: { id: "M-0003", label: "apeglm" },
                    rules: ["R-0032"],
                    package: { name: "apeglm" },
                },
                {
                    step: "multiple_testing",
                    method: { id: "M-0005", label: "Benjamini-Hochberg" },
                    rules: ["R-0031"],
                },
                {
                    step: "enrichment",
                    method: { id: "M-0004", label: "fgsea on the shrunken ranking" },
                    template: "tpl-fgsea-ranked@1.0.0",
                    rules: ["R-0041"],
                    package: { name: "fgsea" },
                },
            ],
            uncovered: [],
            flags: [],
            claims: [
                {
                    id: "R-0031@e7d0",
                    statement:
                        "For a two-group comparison of bulk counts with three or more replicates, a negative binomial Wald test controls the error rate.",
                    strength: "strong",
                    evidence: [
                        {
                            doi: "10.1186/s13059-014-0550-8",
                            title: "Moderated estimation of fold change and dispersion for RNA-seq data with DESeq2",
                            year: 2014,
                            direction: "supports",
                        },
                    ],
                },
            ],
        }),
    check: () =>
        Promise.resolve({ ok: true, snapshot: EVAL_SNAPSHOT, violations: [], warnings: [] }),
    render: refuse,
    contract: refuse,
};

/**
 * The tools of an agent instance, `ask` and `progress`, as the assembly gives them to the planner and the analogy agent
 * of a thread. A case scripts them, thus no tool reaches the inbox.
 */
/** Instances that no case reaches: a case scripts each tool that would use them. */
function unusedInstances(): AgentInstances {
    return createAgentInstances({
        pool: unconnectedPool(),
        kinds: defaultKindRegistry(),
        watches: { watch: refuse },
        wake: refuse,
        stillRuns: refuse,
    });
}

/** The `ask` and `progress` tools of the first instance of a kind, as its turn gets them. */
function instanceTools(kind: InstanceKind): Tool[] {
    const instance = {
        threadId: `eval-${kind}`,
        parentThreadId: "eval-thread",
        analysisId: "analysis-001",
        kind,
        key: "1",
        handle: `${kind}-1`,
        generation: 0,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
        state: "idle" as const,
    };
    return unusedInstances().toolsFor(instance, { turnId: "eval-turn", generation: 1 });
}

/** The tools of a step instance, as the step workflow gives them: `ask` and `progress` to the run agent, `report`, and `submit`. */
export function stepInstanceTools(): Tool[] {
    const instance = {
        threadId: "eval-step",
        parentThreadId: "eval-run",
        analysisId: "analysis-001",
        kind: "step" as const,
        key: "T1S1",
        handle: "T1S1",
        generation: 0,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
        state: "working" as const,
    };
    const step = { runId: "run-001", stepId: "T1S1", latitude: "fixed" as const };
    return [
        ...unusedInstances().toolsFor(instance, { turnId: "eval-turn", generation: 1, step }),
        createStepReportTool(),
        createSubmitStepSummaryTool(),
    ];
}

/** The planner that `start_agent` starts, with the terminal tools of a run with no knowledge answer. */
export async function plannerAgent(): Promise<AgentDefinition> {
    const deps: GeneratePlanDeps = {
        conversation: { provider: unusedChatProvider(), model: "eval" },
        pool: unconnectedPool(),
        services: evalServices(),
        canDownload: true,
        farmLockFile: "/eval/farm.lock",
        imagePackagesFile: "/eval/image-packages.json",
        toolOutputStore: unusedToolOutputStore,
        workspace: evalWorkspace(),
    };
    const setup = await plannerSetupOf(deps.services, evalCatalogOf(deps.services, "planner"));
    return plannerAgentOf(
        deps,
        setup,
        buildPlannerSearchTools(deps, setup.equipment),
        plannerTerminalTools(createNoopLogger(), setup),
        instanceTools("planner"),
    );
}

/**
 * The planner of one run, as its role builds it for each run: its `submit` reads the package
 * census of `pool`, and with `knowledge` it holds the knowledge tools over that client. The
 * memory of the call lives in the tools, thus a trial builds its own.
 */
export async function plannerTrialAgent(
    pool: readonly PoolInventorySection[],
    knowledge: KnowledgeClient | undefined,
    templates?: TemplateCatalog,
): Promise<AgentDefinition> {
    const services = evalServices(templates);
    return plannerOfInvocation(
        {
            conversation: { provider: unusedChatProvider(), model: "eval" },
            pool: unconnectedPool(),
            services,
            canDownload: true,
            farmLockFile: "/eval/farm.lock",
            imagePackagesFile: "/eval/image-packages.json",
            readPoolInventory: () => Promise.resolve({ kind: "sections", sections: pool }),
            toolOutputStore: unusedToolOutputStore,
            workspace: evalWorkspace(),
            ...(knowledge === undefined ? {} : { knowledge }),
        },
        createNoopLogger(),
        await plannerSetupOf(services, evalCatalogOf(services, "planner")),
        instanceTools("planner"),
    ).agent;
}

/** The report agent of a report session. Each tool is scripted, thus no dependency below is reached. */
export function reportAgent(): Promise<AgentDefinition> {
    const unused = (): never => refuse();
    return createReportSessionAgent({
        model: "eval",
        pool: unconnectedPool(),
        embedding: unusedEmbedding,
        resolveAsset: resolveReportAssetFromInstallation,
        workspaceFs: makeFakeWorkspaceFs(),
        gateway: { load: unused, persist: unused, saveRenderedView: unused, stampSeenChart: unused },
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/eval", id)),
        store: { record: unused, getVersion: unused, getThreadVersion: unused, getThreadView: unused },
        threads: { getThread: unused, setAutoTitle: unused },
        derivations: { appendDerivation: unused },
        toolOutputStore: unusedToolOutputStore,
        services: evalServices(),
    }).forTurn(EVAL_TURN);
}

/** The analogical reasoner that `start_agent` starts with the role analogy. */
export async function analogyAgent(): Promise<AgentDefinition> {
    return analogyAgentOf(
        { model: "eval", toolOutputStore: unusedToolOutputStore },
        await builtinSetup("analogy"),
        instanceTools("analogy"),
    );
}

/** The read-only workspace of the planner and the run agent. Each read tool is scripted, thus nothing below is reached. */
function evalWorkspace() {
    return {
        workspaceFs: makeFakeWorkspaceFs(),
        pool: unconnectedPool(),
        embedding: unusedEmbedding,
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/eval", id)),
    };
}

/**
 * A pool on which the steps of the run ended and the run has no outcome, thus `submit` and `report` of the run agent
 * run their checks. A write changes nothing, thus a decision records no row.
 */
function stepsEndedPool(): ReturnType<typeof createPool> {
    return Object.assign(unconnectedPool(), {
        query: (config: string | { readonly text: string }) => {
            const text = typeof config === "string" ? config : config.text;
            return Promise.resolve(text.includes("kind = 'run.steps.ended'") ? { rows: [{ ended: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 });
        },
    });
}

/** The run agent of a run, after the steps ended. Its `submit` checks a synthesis against these step summaries. */
export async function runnerAgent(evalRun: EvalRun): Promise<AgentDefinition> {
    const { run, summaries } = evalRun;
    const deps: RunAgentToolDeps = {
        pool: stepsEndedPool(),
        kinds: defaultKindRegistry(),
        watches: { watch: refuse },
        instances: unusedInstances(),
        wake: refuse,
    };
    const instance = {
        threadId: `eval-run-${run.runId}`,
        parentThreadId: null,
        analysisId: run.analysisId,
        kind: "run" as const,
        key: run.handle.slice("run-".length),
        handle: run.handle,
        generation: 0,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
        runId: run.runId,
        state: "working" as const,
    };
    const knownFiles = new Set(Object.keys(runTexts(evalRun)));
    return runAgentOf(
        { model: "eval", setup: await builtinSetup("run"), workspace: evalWorkspace(), toolOutputStore: unusedToolOutputStore },
        { deps, turn: { instance, run, turnId: "eval-turn" }, inputs: () => Promise.resolve({ summaries, methods: [], knownFiles }) },
    );
}

/** The agent of each kind. */
export async function evalAgents(): Promise<Readonly<Record<StaticAgentKind, AgentDefinition>>> {
    return {
        conversation: await conversationAgent(),
        planner: await plannerAgent(),
        "planner-knowledge": await plannerTrialAgent([], evalKnowledgeClient),
        report: await reportAgent(),
        analogy: await analogyAgent(),
    };
}

/**
 * The approval of a tool whose real hook reads the state of the CLI. The hook of `manage_sources` reads
 * the analysis from the database of the user, thus the eval asks for each attach, which is what the real
 * hook does for a call that the rules accept.
 */
const SCRIPTED_APPROVALS: Readonly<Record<string, (input: unknown) => AskRequest | undefined>> = {
    manage_sources: (input) => {
        const record = parseUnknownRecord(input);
        if (record === undefined || record.action === "list") return undefined;
        return { title: "Attach sources to the project", command: JSON.stringify(record) };
    },
};

const access = createReadAccess({ files: memoryHost({}).host, resolveProjectView: () => Promise.resolve(evalProjectView()) });
/** Each path that the session can read is there. A folder needs no version of a file. */
const viewReads: Pick<typeof access, "allows"> & ViewDeps["readAccess"] = {
    allows: access.allows,
    findEach: (session, paths) =>
        access.allows(session, paths).map((decisions) =>
            decisions.map((decision) => {
                if (decision.kind === "ok") return { kind: "directory" as const, target: decision };
                return decision.kind === "project_root" ? { kind: "directory" as const } : decision;
            }),
        ),
};

const drawTable = createDrawView(resolveReportAssetFromInstallation);

const workspaceOf = (written: WrittenFiles): WorkspaceFilesystem =>
    memoryWorkspace(Object.fromEntries([...written].map(([path, text]) => [path.slice(`/${ANALYSIS_ID}/`.length), text]))).fs;

/** The text that a write tool puts into its file, as the real tool makes it. */
function writtenText(input: unknown): string {
    const { content, name, rows } = parseUnknownRecord(input) ?? {};
    if (typeof content === "string") return content;
    // The schema of `write_derived` checked the rows before the call.
    return isUnknownArray(rows) ? (rowsText(tableFileName(String(name)), rows as readonly Record<string, Cell>[]) ?? "") : "";
}

/** The full views of an ok call of `look` or `show`, in the order of the call. A grader reads them. */
export type CalledViews = { readonly views: readonly FileView[] };

/**
 * A call of `look` or `show` with its real reading of each view. A chart of a table that the trial wrote is really drawn.
 * For each other file, the script gives what a draw gives for one view, for example its `facts`, because no eval holds it.
 */
async function calledViews(toolId: string, input: unknown, drawn: (view: unknown) => ScriptedResult, written: WrittenFiles, ctx: ToolContext): Promise<object> {
    const { view, views, plan, beside } = parseUnknownRecord(input) ?? {};
    if (plan !== undefined) return { shown: true };
    const isLook = toolId === "look";
    const refused = (reason: string): object => (isLook ? { outcome: "refused", reason } : { shown: false, reason });
    const open = await readOpenViews(viewReads, ctx);
    const full: FileView[] = [];
    const results: object[] = [];
    const asked: AskedPlace[] = [];
    const pictures: ToolResultImage[] = [];
    let isGallery = !isLook && beside === undefined && isUnknownArray(views) && views.length > 1;
    for (const named of isUnknownArray(views) ? views.map((one) => parseUnknownRecord(one)?.view) : [view]) {
        const path = String(parseUnknownRecord(named)?.path);
        const answer = drawn(named);
        if ("error" in answer) return refused(answer.error);
        const parsed = readCalledView(named);
        if (parsed.isErr()) return refused(parsed.error);
        if (parseStructureUrl(path) !== null) {
            isGallery = false;
            results.push({ path });
            asked.push({ kind: "structure" });
            continue;
        }
        const called = await calledView(parsed.value, { readAccess: viewReads, session: ctx.session, open });
        if (called.isErr()) return refused(called.error);
        const { view: whole, isPlain, isOpen } = called.value;
        if (isLook && whole.kind !== "table" && whole.kind !== "file") return refused(`you did not see ${path}, thus do not say what it shows: only the app draws this file. The person sees it with \`show\``);
        if (isLook && whole.kind === "table" && whole.chart === null) return refused("the view names no chart; give `chart` with its type and its columns");
        isGallery &&= isPlain;
        asked.push({ kind: "file", path: whole.source.path, isOpen, isPlain, isChart: whole.kind === "table" && whole.chart !== null && whole.form !== "table" });
        full.push(whole);
        if (whole.kind === "table" && whole.chart !== null && written.has(whole.source.path)) {
            const real = await drawView(whole, undefined, { workspaceFs: workspaceOf(written), session: ctx.session, draw: drawTable, signal: ctx.signal });
            if (real.isErr()) return refused(real.error.reason);
            const { facts, png } = real.value;
            pictures.push({ base64: Buffer.from(png).toString("base64"), mediaType: "image/png", label: path });
            results.push({ path, facts });
            continue;
        }
        const hasFacts = isLook || (whole.kind === "table" && whole.chart !== null);
        if (hasFacts && typeof answer.ok === "object" && answer.ok !== null) {
            pictures.push(...readToolResultImages(answer.ok));
            results.push({ path, ...answer.ok });
        } else results.push({ path });
    }
    const places = placeViews(asked, {
        open,
        beside: beside === "apart" || beside === "linked" ? beside : undefined,
        messages: ctx.messages ?? [],
        canonicalOf: canonicalPath,
    });
    const personGot = (index: number): PersonGot => (isGallery ? A_CARD : (places[index]?.personGot ?? A_CARD));
    const output = isLook ? { outcome: "looked", ...results[0] } : { shown: true, views: results.map((one, index) => ({ ...one, personGot: personGot(index) })) };
    return withToolCallRecord(pictures.length === 0 ? output : withToolResultImages(output, pictures), { views: full } satisfies CalledViews);
}

function scriptedTool(tool: Tool, script: ToolScript | undefined, misfits: string[], written = new Map<string, string>()): Tool {
    if (script === REAL_TOOL) return tool;
    const scriptedApproval = SCRIPTED_APPROVALS[tool.id];
    const approval =
        scriptedApproval === undefined
            ? tool.approval
            : (input: unknown) => scriptedApproval(input);
    return {
        ...tool,
        ...(approval === undefined ? {} : { approval }),
        execute: async (input, ctx) => {
            // The two view tools are always there: a case scripts them only for the facts or the picture that they give.
            const isView = VIEW_TOOLS.includes(tool.id);
            const scripted = (value: unknown): ScriptedResult => {
                if (script === undefined) return isView ? { ok: {} } : { error: UNSCRIPTED_ERROR };
                return typeof script === "function" ? script(value, written) : script;
            };
            if (isView) return ok(await calledViews(tool.id, input, scripted, written, ctx));
            const result = scripted(input);
            const misfit = "ok" in result ? tool.outputSchema?.safeParse(result.ok).error : undefined;
            if (misfit !== undefined) misfits.push(`the script of ${tool.id} gives a value that the tool cannot give: ${misfit.message}`);
            const path = "ok" in result && WRITE_TOOLS.includes(tool.id) ? parseUnknownRecord(result.ok)?.path : undefined;
            if (typeof path === "string") written.set(canonicalPath(path), writtenText(input));
            return "ok" in result ? ok(result.ok) : err({ error: result.error, retryable: false });
        },
    };
}

/**
 * The tools of a sandbox agent that stay real in a trial. They read and write the tree of the trial, the lock of its
 * farm, and the skills of the repository, and a lease, an exec, and a template run reach only the scripted clients
 * of the case. Each other tool reads a database or the network, thus it is scripted.
 */
const SANDBOX_REAL_TOOLS = new Set([
    "acquire_sandbox",
    "release_sandbox",
    "execute_command",
    "write_file",
    "edit_file",
    "read_file",
    "read_table",
    "read_pdf",
    "list_archive",
    "list_files",
    "file_stat",
    "grep",
    "list_available_packages",
    "link_packages",
    "skill_search",
    "skill_read",
    "report",
    "submit",
    "run_template",
    "read_tool_output",
    "submit_file_metadata",
    "scan_inputs",
    "submit_profile",
]);

/** A sandbox agent with each tool that the case scripts, and each tool outside {@link SANDBOX_REAL_TOOLS}, scripted. */
export function withSandboxScripts(
    agent: AgentDefinition,
    scripts: ToolScripts,
    record: ScriptToolCall[] = [],
    misfits: string[] = [],
): AgentDefinition {
    const scriptTools = agent.scriptTools ?? [];
    const ids = new Set([...agent.tools, ...scriptTools].map((tool) => tool.id));
    const unknown = Object.keys(scripts).filter((id) => !ids.has(id));
    if (unknown.length > 0)
        throw new Error(`the agent ${agent.id} has no tool ${unknown.join(", ")}`);
    const sandboxed = (tool: Tool): Tool =>
        scripts[tool.id] === undefined && SANDBOX_REAL_TOOLS.has(tool.id)
            ? tool
            : scriptedTool(tool, scripts[tool.id], misfits);
    return {
        ...agent,
        tools: agent.tools.map(sandboxed),
        scriptTools: scriptTools.map((tool) => recorded(sandboxed(tool), record)),
    };
}

/**
 * The agent with each tool and each script tool scripted. A script for a tool that the agent does not hold is a fault
 * of the case.
 */
/** One call of a script tool, with its input, in the order that the scripts made them. */
export type ScriptToolCall = { readonly tool: string; readonly input: unknown; value?: unknown };

/**
 * Where an agent holds its plain file tools. `base` is production. `read-both` and `read-write-both` add the read tools,
 * and then `write_file` too, to the script tools, and keep them direct. `read-script` moves the read tools into the
 * scripts. `edit_file` stays direct: it runs as its own step, and a script is one step.
 */
export type ToolExposure = "base" | "read-both" | "read-write-both" | "read-script";

export const TOOL_EXPOSURES: readonly ToolExposure[] = [
    "base",
    "read-both",
    "read-write-both",
    "read-script",
];

const READ_TOOLS = new Set(["read_file", "grep", "list_files", "file_stat", "workspace_search"]);

/** The agent with its file tools where `exposure` puts them. An agent that runs no script keeps its tools. */
export function exposed(agent: AgentDefinition, exposure: ToolExposure): AgentDefinition {
    if (exposure === "base" || (agent.scriptTools ?? []).length === 0) return agent;
    const moved = (tool: Tool): boolean =>
        READ_TOOLS.has(tool.id) || (exposure === "read-write-both" && tool.id === "write_file");
    const copies = agent.tools.filter(moved);
    if (copies.length === 0) return agent;
    return {
        ...agent,
        tools:
            exposure === "read-script" ? agent.tools.filter((tool) => !moved(tool)) : agent.tools,
        scriptTools: [...(agent.scriptTools ?? []), ...copies],
    };
}

/** The tool with a record of each input that reaches it. A frame of a nested call carries no input, thus the trial keeps them here. */
function recorded(tool: Tool, record: ScriptToolCall[]): Tool {
    return {
        ...tool,
        execute: async (input, ctx) => {
            const call: ScriptToolCall = { tool: tool.id, input };
            record.push(call);
            const result = await tool.execute(input, ctx);
            if (result.isOk()) call.value = result.value;
            return result;
        },
    };
}

export function withScriptedTools(
    agent: AgentDefinition,
    scripts: ToolScripts,
    record: ScriptToolCall[] = [],
    misfits: string[] = [],
): AgentDefinition {
    const scriptTools = agent.scriptTools ?? [];
    const ids = new Set([...agent.tools, ...scriptTools].map((tool) => tool.id));
    const unknown = Object.keys(scripts).filter((id) => !ids.has(id));
    if (unknown.length > 0)
        throw new Error(`the agent ${agent.id} has no tool ${unknown.join(", ")}`);
    const written = new Map<string, string>();
    return {
        ...agent,
        tools: agent.tools.map((tool) => scriptedTool(tool, scripts[tool.id], misfits, written)),
        scriptTools: scriptTools.map((tool) =>
            recorded(scriptedTool(tool, scripts[tool.id], misfits, written), record),
        ),
    };
}
