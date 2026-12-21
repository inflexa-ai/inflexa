/**
 * Curated public interface for `@inflexa-ai/harness` — the embedder-facing
 * front door. Every deep subpath (`@inflexa-ai/harness/...`) remains
 * importable; this barrel exposes only the surface an embedder needs to wire
 * the agent with its own seam realizations.
 */

// Runtime assembly + composition root.
export { assembleCoreRuntime } from "./runtime/assemble.js";
export type {
    CoreRuntime,
    CoreRuntimeDeps,
    McpRuntimeOptions,
    CoreSandboxDeps,
    CoreWorkflowDeps,
    RegisteredWorkflows,
    ConversationAssemblyDeps,
    SandboxStepCallable,
    MakeReportReferenceResolver,
    ReportResolverScope,
} from "./runtime/assemble.js";
// Seam: the report reference resolver. A managed host reads its pinned artifacts
// from its own store, thus it binds a factory at its composition root. The names
// of the resolver and of the two values that it reads belong on the front door,
// because an embedder cannot type its realization without them.
export type { ReferenceResolver, ReportSnapshot, ResolvedValue } from "./report-model/reference-resolver.js";
// Seam: the page-asset lookup of the report preview. An embedder that ships the asset
// bytes packed materializes them to disk and binds its own lookup, thus the name of the
// lookup belongs on the front door. The manifest rides beside it: an embedder that stages
// the bytes itself reads which files to stage, and a hand-kept copy of the entries would
// ship a build that is short one file with nothing to say so.
export type { ResolvePageAsset } from "./tools/report-session/index.js";
export { PAGE_ASSETS } from "./report-render/assets.js";
export type { PageAsset } from "./report-render/assets.js";
// Seam: the eyes of a report session — where a browser comes from for one look at the
// rendered page. A host with a standing sidecar names the endpoint in its chrome config, and
// the assembly wraps it. A host with no sidecar starts a browser for one look, thus it binds
// its own realization. The names of the acquire, the scope, and the lease then belong on the
// front door. `createStaticEyes` is the shipped realization over a standing sidecar, and an
// embedder that wires the spawn itself binds the same eyes there. That embedder reads the same
// precedence through `resolveCompositionEyes`: the bound seam first, then a chrome config that
// names a browser. Thus the gate of the spawn and the gate of the look cannot disagree. A
// runtime that can look never carries a spawn that refuses with `no_browser`.
export { createStaticEyes } from "./lib/eyes.js";
export type { AcquireEyes, EyesScope, EyesLease } from "./lib/eyes.js";
export { resolveCompositionEyes } from "./runtime/assemble.js";
// Thread→agent resolution surface `CoreRuntime.agents` carries: an embedder
// resolves a turn's agent by thread type and matches the typed refusal for a
// type whose agent is not registered yet.
export type { ThreadAgentResolver, UnregisteredThreadType } from "./runtime/assemble.js";
// The report-session spawn makes a `report` child thread, and its listing gives
// the report sessions of one analysis. An embedder reaches the listing for its
// navigation surface, thus these names belong on the front door.
export { createReportSessionSpawn } from "./app/spawn-report-session.js";
export type {
    ReportSessionSpawn,
    ReportSessionSpawnDeps,
    ReportSessionPaging,
    SpawnRefusal,
    ReportSessionDelta,
    NewestReportChild,
} from "./app/spawn-report-session.js";
// Start the run of a stored plan, and approve a plan by its id. Each gives a `Result` and never throws, thus
// a host route calls them with no `try`. `CoreRuntime.approvePlan` binds the approval over the deps of the
// conversation agent.
export { launchPlanRun } from "./tools/execute-analysis.js";
export type { LaunchPlanRunDeps, LaunchPlanRunInput, LaunchPlanRunRefusal, PlanLaunch } from "./tools/execute-analysis.js";
export { approvePlan } from "./app/approve-plan.js";
export type { ApprovePlanDeps, ApprovePlanInput, ApprovePlanRefusal, PlanApproval } from "./app/approve-plan.js";
export { retryRun } from "./app/retry-run.js";
export type { RetryRunDeps, RetryRunInput, RetryRunRefusal, RunRetry } from "./app/retry-run.js";
// The outcome of the report-session anchor operation. `ConversationAgentDeps`
// names it, thus an embedder cannot type that dep without this name.
export type { EnsureSessionStateResult } from "./app/report-session-runtime.js";
// The harness-owned boot sequence: ordered boot steps around `assembleCoreRuntime`
// (state init → connection budget → assemble → launch) + a
// `shutdown` handle the embedder wires to its process signals.
export { bootHarness } from "./runtime/boot.js";
export type { BootHarnessDeps, BootedHarness } from "./runtime/boot.js";

export { createConversationAgent } from "./agents/conversation-agent.js";
export type { ConversationAgent, ConversationAgentDeps, HostToolTurn } from "./agents/conversation-agent.js";
export { fixedTurnAgent } from "./agents/turn-agent.js";
export type { TurnAgent } from "./agents/turn-agent.js";

// The agent catalog: the agents, the skills, the connectors, the MCP servers, and the credentials that a host gives
// the harness. The harness owns the types, and a host fills them from its files or its database.
export type {
    AgentAttachments,
    AgentCatalog,
    AgentCatalogs,
    AgentEntry,
    AgentIdentity,
    AgentRole,
    AnalysisOwner,
    BuiltinAgentId,
    CatalogOwner,
    CatalogSession,
    ConnectorSettings,
    CustomAgent,
    McpAuth,
    McpServerConfig,
    McpTransportConfig,
    RoleAssignments,
    SingleAgentRole,
    SkillInfo,
    SkillStore,
    UserOwner,
    VersionRef,
} from "./catalog/types.js";
export { ownerOf, ownersOf, singleCatalog } from "./catalog/owner.js";
export { CredentialRefused, SignInRequired } from "./catalog/sign-in.js";
export type { AgentBuild, SignInNeed } from "./catalog/sign-in.js";
// The shared import pipeline. `@inflexa-ai/harness/contracts/customization-import` gives the same module to a browser.
export {
    MAX_ITEM_FILE_BYTES,
    MAX_ITEM_FILES,
    agentGapMessage,
    importRefusalMessage,
    itemMetadataOf,
    parseCustomizationItem,
} from "./contracts/customization-import.js";
export type { ImportDraft, ImportFiles, ImportGap, ImportInput, ImportItemKind, ImportRefusal, ItemMetadata } from "./contracts/customization-import.js";
export { knownReferencesOf } from "./catalog/known-references.js";
export {
    agentIdOf,
    checkAgentFile,
    convertForeignAgent,
    mcpServerNamesOf,
    mcpServerOfToolName,
    parseAgentFrontmatter,
    renderAgentFile,
    splitFrontmatter,
    toolNamesOf,
} from "./catalog/agent-files.js";
export type { AgentFile, AgentFileGap, ImportedAgent, ImportError, KnownReferences, ParsedAgentFile } from "./catalog/agent-files.js";
export { BUILTIN_AGENTS, BUILTIN_AGENT_IDS, DEFAULT_EXECUTOR_ID } from "./catalog/builtins.js";
export type { BuiltinAgent } from "./catalog/builtins.js";
export {
    AGENT_ROLES,
    SINGLE_AGENT_ROLES,
    resolveCatalog,
    executorsOf,
    agentOfRole,
    agentIdentityOf,
    canAnswerApproval,
    promptHash,
} from "./catalog/resolve.js";
export type { CatalogGap, CatalogGapReason, ResolvedAgent, ResolvedCatalog } from "./catalog/resolve.js";
export { createInMemoryCatalog, createInMemorySkillStore } from "./catalog/memory.js";
export type { InMemoryCatalogContent, InMemorySkill } from "./catalog/memory.js";
export { createDirectorySkillStore, parseSkillFrontmatter, scanSkillRoots } from "./catalog/skill-files.js";
export {
    CUSTOM_TEMPLATE_PREFIX,
    EMPTY_TEMPLATE_CATALOG,
    METHOD_ID_RE,
    TEMPLATE_ID_RE,
    formatCustomTemplateRef,
    isCustomTemplateRef,
    parseCustomTemplateRef,
    templateNotSharedMessage,
    templateSourceOf,
} from "./catalog/templates.js";
export type {
    CustomTemplateSummary,
    CustomTemplateVersion,
    ParsedCustomTemplateRef,
    TemplateCatalog,
    TemplateNotShared,
    TemplateSourceKind,
} from "./catalog/templates.js";
export {
    SUPPORTED_SLOT_TYPES,
    buildCustomTemplateVersion,
    extractTemplateMarkers,
    inferLanguageFromFilename,
    parseTemplateMarkdown,
} from "./catalog/template-files.js";
export type { BuildCustomTemplateInput, BuildCustomTemplateResult, ParsedTemplateMarkdown, SupportedSlotType, TemplateGap } from "./catalog/template-files.js";
export { createInMemoryTemplateCatalog } from "./catalog/memory.js";
export type { InMemoryTemplateCatalog } from "./catalog/memory.js";
export type { ScannedSkill, SkillFrontmatterProblem, SkillRootProblem } from "./catalog/skill-files.js";
export { CONNECTOR_IDS, describeConnectors } from "./connectors/registry.js";
export { CONNECTOR_METADATA } from "./contracts/connectors.js";
export { CLONE_GITHUB_REPO_TOOL_ID, DEFAULT_GITHUB_CLONE_LIMITS } from "./tools/research/clone-github-repo.js";
export type { GithubCloneLimits } from "./tools/research/clone-github-repo.js";
export { RunSetupSnapshotSchema, StepSetupSnapshotSchema } from "./catalog/snapshot.js";
export type { AgentSetup, RunModels, RunSetupSnapshot, StepSetupSnapshot } from "./catalog/snapshot.js";
export type { ConnectorCategory, ConnectorLinks, ConnectorMetadata, CredentialSlot } from "./contracts/connectors.js";

// Seam: run authorization.
export { createLocalRunAuthorizer } from "./auth/local-run-authorizer.js";
export type { RunAuthorizer, AuthorizeRunInput, RevokeByMandateRef } from "./execution/run-authorizer.js"; // oss-core-managed-ok

// The two kinds of host hook. A gate gives a value that the harness must have
// before it continues an operation: its err fails the operation, or suspends it
// when the host sets `suspend`. A notice reports a fact after the operation: the
// harness logs its err, and the outcome stays. The type of each hook shows its
// kind, and the harness reads no reason of the host.
export type { GateFailure, NoticeFailure } from "./lib/hooks.js";
export type { SessionFileOwner, SessionFileWrite, SyncSessionFile } from "./workspace/session-files.js";

// Hook: model request headers. An optional gate on each provider. The provider
// calls it before each attempt of a model request and adds the headers as the
// hook gives them.
export type { RequestHeaders, ResolveRequestHeaders } from "./providers/request-headers.js";

// Seam: run-level billing bracket.
export { createNoopRunCharge } from "./billing/noop-run-charge.js";
export type { RunCharge, RunChargeOutcome } from "./billing/run-charge.js";

// Seam: per-call LLM usage accounting. `record` is a notice: the loop does not
// wait for its result, and it logs the reason of an err when the result
// arrives. Wired as the optional `usageRecorder` of `assembleCoreRuntime`;
// unwired, every call is dropped by `createNoopUsageRecorder`.
export { createNoopUsageRecorder } from "./billing/noop-usage-recorder.js";
export type { UsageRecorder, LlmUsageRecord } from "./billing/usage-recorder.js";

// Seam: artifact registration.
export { createNoopArtifactRegistry } from "./execution/noop-artifact-registry.js";
export type { ArtifactRegistry, ArtifactRegistrationInput, ArtifactSyncInput, ExternalRegistrationResult } from "./execution/artifact-registry.js";
// The `ArtifactRegistrationInput` payload types an embedder's `register` seam
// destructures: the reconciled manifest entries and the step-level lineage
// collector (the `provenance/collector.js` class that tracks a step's
// input/output edges).
export type { ArtifactManifestEntry } from "./schemas/artifact-manifest.js";
export type { ProvenanceCollector } from "./provenance/collector.js";

// Seam: the hosted view of a report-session page. A managed host serves the URL space
// `report-sessions/{analysisId}/{threadId}` and mints access through its own publisher,
// thus the seam belongs on the front door. Both seams bind per call over the auth of the
// tool call, thus a host mints under the credential of the caller and holds no ambient
// state. The URL seam of the eyes rides beside the publisher factory: a host whose
// browser cannot reach the workspace tree binds a served URL for the look.
export { UnavailableSessionPagePublisher } from "./tools/report-session/session-page-publisher.js";
export type {
    MakeSessionPagePublisher,
    SessionPageGrant,
    SessionPageMintFailure,
    SessionPagePublisher,
} from "./tools/report-session/session-page-publisher.js";
export type { ResolvePageUrl, SessionPageAccess } from "./tools/report-session/index.js";

// Seam: the one provenance surface. The embedder records the facts of a run and the acts of a
// session in the document of the analysis that it owns, and it gives the bytes of that document
// back for the report page. Thus the seam and its vocabulary belong on the front door: an embedder
// cannot type its realization without them. The two binders ride beside the types, because an
// embedder that calls `prepareChatTurn` or one tool factory directly binds the same total forms
// that the assembly binds.
export { bindReadExport, bindSessionEmit } from "./provenance/seam.js";
export type { ProvenanceExport, ProvenanceSeam, RunProvenanceEvent, SessionProvenanceEvent } from "./provenance/seam.js";

// Run launching.
export { createDbosRunLauncher } from "./execution/dbos-run-launcher.js";
export type { RunLauncher, LaunchOptions } from "./execution/run-launcher.js";

// Seam: workflow-ledger reclamation — cancels and deletes an analysis's rows in
// the durability engine's own ledger, so no caller names an engine type.
export { createDbosWorkflowPurger } from "./execution/dbos-workflow-purger.js";
export type { DbosWorkflowPurgerDeps } from "./execution/dbos-workflow-purger.js";
export type { WorkflowPurger } from "./execution/workflow-purger.js";

// Run cancellation — the encapsulated external-cancel path: engine cancel
// (parent + children) plus convergence of the run row, pending step rows,
// running charge, and run mandate. Hosts call this from their cancel route
// instead of hand-rolling `DBOS.cancelWorkflow` + partial cleanup.
export { createRunCanceler, UnknownRunError } from "./execution/run-canceler.js";
export type { RunCanceler, RunCancelerDeps, CancelRunResult } from "./execution/run-canceler.js";

// Tool primitive.
export { defineTool, isToolError } from "./tools/define-tool.js";
// The parts of a host tool that changes stored content: an ask that shows the exact change, and the read of an item
// that the agent wrote into the workspace.
export { contentAsk, fileListOf, unifiedDiff } from "./tools/lib/content-ask.js";
export { readWorkspaceItem } from "./tools/lib/workspace-item.js";
// The knowledge plane: an embedder binds a client at its composition root
// (or none), and it can hand `knowledge_recommend` to the conversation agent
// through `hostTools`.
export {
    createHttpKnowledgeClient,
    createKnowledgeRecommendTool,
    createKnowledgeCheckTool,
    createKnowledgeTools,
    createTemplateRouter,
    knowledgeToolDefinitionHash,
    renderAllSlots,
    renderCustomTemplate,
    renderTemplateFiles,
} from "./tools/knowledge/index.js";
export type {
    KnowledgeClient,
    KnowledgeSituation,
    HttpKnowledgeClientConfig,
    TemplateContract,
    TemplateParameter,
    TemplateFilesRender,
    TemplateRouterOpts,
    TemplateSource,
} from "./tools/knowledge/index.js";
export type { Tool, ToolDefinition, ToolContext, ToolError } from "./tools/define-tool.js";
export { viewText, viewJson, viewCode, viewFields } from "./tools/tool-view.js";
export type { ToolCallView, ViewText, ViewJson, ViewCode, ViewFields, ViewLeaf, ViewValue } from "./tools/tool-view.js";

// Tool-call-detail authoring aids for an embedder that contributes a host tool.
// A `describeCall` hook that pre-empts truncation — a count in place of a
// mid-value cut that would name a file that does not exist — must gate on the
// SAME bound the harness enforces at the emit site. Thus `DETAIL_MAX_LENGTH`
// rides the curated surface, so a host reads the one number rather than copying
// it and drifting when the harness retunes the cap. `normalizeDetail` is that
// emit-site transform, exported so a host can assert a hook's output against
// exactly what the harness will render.
export { normalizeDetail, DETAIL_MAX_LENGTH } from "./loop/tool-detail.js";

// Host-agnostic citation verification service and its public contracts.
export { createCitationResolver } from "./citations/resolve.js";
export type { CitationResolverConfig, CitationResolverDependencies, CitationResolverSourceConfig } from "./citations/resolve.js";

// The web-search engine type and the SearXNG realization. An embedder cannot
// build its composition root without these two names: it constructs the engine
// and types the `webSearch` field of `ConversationAgentDeps` (the front-door
// rule of the harness-embedder-exports spec). The tools stay off the barrel —
// the conversation agent constructs them itself.
export { createSearxngEngine } from "./tools/research/searxng-engine.js";
export type { WebSearchEngine } from "./tools/research/web-search.js";
export {
    CitationKindSchema,
    CitationInputSchema,
    CitationSourceSchema,
    CitationSourceStatusSchema,
    CitationResolutionResultSchema,
    CitationVerdictSchema,
    CitationCoverageSchema,
    ComparisonStatusSchema,
    CitationFieldSchema,
    UnsupportedWorkKindSchema,
    CitationIdentifiersSchema,
    NormalizedCitationMetadataSchema,
    NormalizedCitationSchema,
    CitationRecordSchema,
    IdentifierEvidenceSchema,
    CitationSourceOutcomeSchema,
    CitationFieldComparisonSchema,
    CitationConflictSchema,
    CitationCandidateClusterSchema,
    CitationClusterRelationSchema,
    CitationSourceOperationSchema,
    CitationSourcePlanItemSchema,
} from "./citations/types.js";
export type {
    CitationKind,
    CitationInput,
    CitationSource,
    CitationSourceStatus,
    CitationResolver,
    CitationResolveOptions,
    CitationResolutionResult,
    CitationVerdict,
    CitationCoverage,
    ComparisonStatus,
    CitationField,
    UnsupportedWorkKind,
    CitationIdentifiers,
    NormalizedCitationMetadata,
    NormalizedCitation,
    CitationSourceOutcome,
    CitationRecord,
    IdentifierEvidence,
    CitationFieldComparison,
    CitationConflict,
    CitationCandidateCluster,
    // The full contract an embedder needs to supply its own `CitationSourceClient`.
    CitationSourceClient,
    CitationSourceRequest,
    CitationSourceOperation,
    CitationSourcePlanItem,
    RegistrationAgencyEvidence,
} from "./citations/types.js";

// Tool approval. The approval hook of a tool gives an `AskRequest`, and a turn
// workflow raises it in the ask ledger of `createAskGateway`. A host lists the
// pending asks with `pending`, answers one with the `answer` of
// `CoreRuntime.chatTurns`, and expires the orphans of a dead process with the
// boot-time `sweepExpired`.
export { createAskGateway } from "./tools/approval/gateway.js";
export type { AskGateway, AskGatewayDeps, AskScope, AskScopeOfRow, AnswerOutcome, PendingAsk, PendingByAnalysesInput } from "./tools/approval/gateway.js";
export type { AskRequest, AskReply } from "./tools/approval/contract.js";

// Agent loop. No embedder drives the loop: a host runs a chat turn, and the
// harness runs each loop. These are the types that the turn and an agent carry.
export type { AgentFinish, AgentRound } from "./loop/run-loop.js";
export type { CompactionRules, ObserverModel } from "./loop/compaction.js";
export type { AgentDefinition, EmitFn, EmitEvent, EventSource } from "./loop/types.js";
export type { KeptToolOutput, ToolOutputStore } from "./loop/tool-output.js";

// Session value objects + helpers.
export { analysisScopeOf, forStep, forSubAgent, scopeResource, scopeWorkloadId } from "./auth/types.js";
export { RESERVED_RESOURCE_ID, ScopeSchema, scopeRefusal } from "./auth/scope.js";
export type {
    AgentSession,
    RequestSession,
    RunSession,
    Identity,
    Scope,
    AnalysisScope,
    IndexRootScope,
    Credential,
    Provenance,
    RunFrame,
    AuthContext,
    ResourceCoordinates,
    HookSessionView,
    ResolvableSession,
} from "./auth/types.js";
export { makeLocalAuth } from "./auth/local-auth-context.js";

// Providers.
// `AiSdkProviderConfig` discriminates by `kind`: `anthropic`, `openai`, or
// `openai-compatible`.
export { createConfiguredAiSdkProvider, DEFAULT_MAX_OUTPUT_TOKENS } from "./providers/ai-sdk.js";
export type { AiSdkProviderConfig, ConfiguredAiSdkProviderDeps, ProviderHostPolicy } from "./providers/ai-sdk.js";
export { createEmbeddingProvider } from "./providers/embedding.js";
export type { EmbeddingProviderDeps } from "./providers/embedding.js";
export type {
    BoundModel,
    ChatProvider,
    EmbeddingProvider,
    ChatStreamEvent,
    ChatUsage,
    ModelBinding,
    ModelMessage,
    PromptCachePolicy,
    ReasoningPolicy,
} from "./providers/types.js";
// Two cache markers (loop + `withPromptCacheBreakpoint`) count against a vendor's
// breakpoint cap (four for Anthropic). Never attach `promptCacheProviderOptions`
// to the request itself, or a proxy miscounts. The root chat loop gets
// `CONVERSATION_PROMPT_CACHE` (1h), because a person can reply minutes later.
export { CONVERSATION_PROMPT_CACHE, DEFAULT_PROMPT_CACHE, promptCacheProviderOptions, withPromptCacheBreakpoint } from "./providers/prompt-cache.js";
// Effort resolves in order: the effort of the run, the provider config's
// `reasoning`, then `DEFAULT_REASONING`, downgraded to what the model accepts.
// A model with no reasoning support takes `"provider-default"`.
export { DEFAULT_REASONING } from "./providers/reasoning.js";
// Provider error channel. `ProviderError` is the value a model call and `embed`
// fail with; `toProviderError` is its sole constructor. Exposed so an embedder
// realizing its own `EmbeddingProvider` fails with the exact same shape the
// harness's own realizations do, rather than re-deriving it. `isProviderError`
// is the structural guard of that plain-object value.
export { toProviderError, isProviderError } from "./providers/errors.js";
export type { ProviderError } from "./providers/errors.js";
// The suspend map of a provider: an HTTP status to the suspend reason of the
// host. A map from the host replaces `DEFAULT_SUSPEND_ON`, which holds `402`.
export { DEFAULT_SUSPEND_ON } from "./providers/errors.js";
export type { SuspendOn } from "./providers/errors.js";
// The durable work of an analysis. A host lists the active work, stops it, and
// resumes or holds paused work with `CoreRuntime.work`, and it reads the
// `data-pause` part of each waiting workflow in the stream of the work.
export { DEFAULT_PAUSE_RETRY_DELAYS_MS } from "./workflows/pause.js";
export type { PausedWorkflow, Work, WorkByAnalysesInput, WorkHold, WorkResume, WorkStop, WorkSurface } from "./app/work.js";
export { DATA_PROFILE_STOPPED } from "./tasks/data-profile.js";
// Conversation turn + thread memory. A host opens a chat turn with the `open`
// of `CoreRuntime.chatTurns`, which starts the workflow of the turn, and reads
// its frames with `read`, live or again after a lost connection. The harness
// stores the opening, each round, and the outcome. `appendTurn` stays for a
// record of a host. `createThreadStore` owns thread metadata (create/list/title).
export { prepareChatTurn } from "./app/chat-turn.js";
export type { ChatTurnRefusal, ChatTurnSession, PrepareChatTurnDeps, PrepareChatTurnParams, PrepareChatTurnResult } from "./app/chat-turn.js";
export type { ChatTurnEnd, ChatTurns, ChatTurnStart, MessageWithdraw, OnTurnStarted, OpenChatTurnRequest, TurnInterrupt } from "./app/chat-turn-workflow.js";
export { TURN_START_REFUSED } from "./app/chat-turn-workflow.js";
export type { BackgroundItem, BackgroundItemAction } from "./background/descriptor.js";
export { decodeThreadCursor, encodeThreadCursor } from "./app/thread-stream.js";
export type { ItemDelivery, ReadThreadOptions, ThreadCursor, ThreadEvent, TurnOutcome } from "./app/thread-stream.js";
export type { TurnFrame } from "./loop/chat-stream.js";
export { createThreadStore } from "./memory/thread-store.js";
// `ThreadType` and `ThreadInputError` ride out with the shapes that carry them:
// `Thread.threadType` and `CreateThreadInput.type` are unwritable by an embedder
// that cannot name the union, and `createThread`'s error channel is unmatchable
// without the variants it can return beside `DbError`.
export type {
    ThreadStore,
    Thread,
    ThreadType,
    ThreadInputError,
    CreateThreadInput,
    ListThreadsInput,
    ListRecentThreadsInput,
    ThreadPage,
    ListedThread,
    ReportPageState,
} from "./memory/thread-store.js";
export { createThreadHistory, conversationRecordTurn } from "./memory/thread-history.js";
export type {
    ThreadHistory,
    StoredMessage,
    LoadPageOptions,
    TurnPage,
    RetractOutcome,
    ConversationTurn,
    TurnWrite,
    TurnWriteResult,
    TurnClose,
    TurnStatus,
    StoredTurnRecord,
} from "./memory/thread-history.js";
// The synthetic-message primitives. A host appends a record of out-of-band work (an analysis run's
// outcome) into a thread through `appendTurn`, and needs a message the model reads but that is not
// user input — which is exactly what the marker denotes. The constructor is exported rather than
// the marker key so a host can never hand-assemble a message that the turn-boundary predicates
// (`turnStarts` and its SQL twin) would then fail to recognise; `isSyntheticUserMessage`
// lets a host renderer tell such a message apart from a genuine user turn on the way back out.
// `syntheticRecordMessage` is the one a HOST reaches for: equally non-turn-opening, but rendered —
// it displays as a `system` message rather than being dropped as loop machinery, so an appended run
// outcome is visible in the transcript instead of silently absent. `conversationRecordTurn` wraps it
// as a complete append (model message plus its display projection), which is what a host should
// reach for: a record appended without one would be stored but never replayed.
export { syntheticUserMessage, syntheticRecordMessage, isSyntheticUserMessage, isSyntheticRecordMessage } from "./memory/ai-sdk-message-storage.js";
export { createConversationDisplayRecorder } from "./memory/conversation-display-recorder.js";
export type { ConversationDisplayRecorder, ConversationDisplayRecorderOptions } from "./memory/conversation-display-recorder.js";
export { envelopeDisplayMessages, parseStoredDisplayEnvelope } from "./memory/conversation-display-storage.js";
export type { ConversationDisplayMetadata, ConversationUIData, ConversationUIMessage, StoredDisplayEnvelope } from "./memory/conversation-display-storage.js";
// The transcript read. Every append persists what it displayed, so replay concatenates stored
// projections and consults nothing else — no tool names, no card builders, no workspace or database
// lookups. A row written before the projection existed carries none and is skipped; there is no
// reconstruction to fall back to, the migration renderer that once supplied one having been deleted
// along with the startup backfill that was its only caller. `parseStoredDisplayEnvelope` absorbs the
// one thing a read can now meet and not understand — a part whose key this vocabulary has retired —
// by dropping that part, so one stale row cannot fail a whole thread.
export { storedMessagesToChat } from "./memory/conversation-display-replay.js";

// Memory module port and shipped Postgres realization.
export { MEMORY_CONFIDENCES, MEMORY_DERIVED_STATES, MEMORY_ENTRY_TYPES, MEMORY_FINDING_VERDICTS, MEMORY_LINK_RELATIONS } from "./memory/port.js";
export type {
    AboutMeView,
    AnalysisEntriesBatchDraft,
    AnalysisEntryDraft,
    AnalysisMemoryScope,
    AnalysisRecallHit,
    CatchingUpView,
    ContestedPairView,
    EvidenceView,
    GoalChainView,
    MemoryAuthor,
    MemoryConfidence,
    MemoryContextRecord,
    MemoryDerivedState,
    MemoryDraft,
    MemoryEntry,
    MemoryEntryOrigin,
    MemoryEntryType,
    MemoryEntryWithState,
    MemoryFindingVerdict,
    MemoryLink,
    MemoryLinkRelation,
    MemoryPort,
    MemoryPortError,
    MemoryReadTurnInput,
    MemoryReadTurnResult,
    MemoryReadViewInput,
    MemoryRecallInput,
    MemoryRecallResult,
    MemoryRejectionCode,
    MemoryScope,
    MemoryView,
    MemoryWriteAccepted,
    MemoryWriteInput,
    MemoryWriteRejected,
    MemoryWriteResult,
    RunEndedDraft,
    UserMemoryScope,
    UserPreference,
    UserPreferenceDraft,
    UserPreferencesBatchDraft,
    UserRecallHit,
} from "./memory/port.js";
export { createPostgresMemory } from "./memory/postgres-memory.js";
export type { PostgresMemoryDeps } from "./memory/postgres-memory.js";

// Chat wire contracts — the chat-stream vocabulary a consumer
// rendering the stream types against. Two names are deliberately NOT re-exported
// here because the main barrel already binds them to other types: `EventSource`
// (already exported from `loop/types.js`, same `{ agentId, callPath }` shape —
// reach provenance through each event's `source`) and the chat-parts `PlanStep`
// (the barrel's `PlanStep` is the scheduler's `{ id, depends_on }`; a plan card's
// step type is `NonNullable<PlanPart["steps"]>[number]`). Both stay reachable via
// the `@inflexa-ai/harness/contracts/*` deep subpaths.
// `ToolOutcome` and `ToolCallDetail` ride here beside the two events that carry
// them: a consumer switching on how a call ended needs to name the union, not
// spell it `ToolFinishedEvent["outcome"]` at every site. `ToolCallOutcome` is the
// one a host reading a REPLAYED call switches on — the live three plus
// `incomplete` — and it is exported for exactly that: without the name, a host
// cannot write the exhaustive switch that makes a state added later a build
// failure rather than a silent mis-render.
export type {
    ChatEvent,
    ChatFrame,
    ChatPartFrame,
    TextDeltaEvent,
    TextSupersededEvent,
    IterationEvent,
    ToolStartedEvent,
    ToolFinishedEvent,
    ToolOutcome,
    ToolCallOutcome,
    ToolCallDetail,
    ToolCallLeaf,
    ToolCallValue,
    FinishEvent,
    ChatErrorEvent,
    MessageStartEvent,
    TurnOriginOfFrame,
} from "./contracts/chat-events.js";
export { toChatFrame, applyChatFrame, checkChatPart, isKnownPartFrame } from "./contracts/chat-frame.js";
export { createSubAgentActivityTracker, SUBAGENT_ACTIVITY_MAX_ENTRIES } from "./contracts/subagent-activity.js";
export type { SubAgentActivityTracker } from "./contracts/subagent-activity.js";
export type { TextPart, ToolCallPart, MessagePart, ChatMessage } from "./contracts/message.js";
export type { TurnTerminal, ApplyFrameResult, ChatPartCheck } from "./contracts/chat-frame.js";
export type { TokenUsageRollup } from "./contracts/usage.js";
export type {
    ChatPart,
    PresentationPart,
    PresentationContent,
    PlanPart,
    RunCardPart,
    PlanApprovalPart,
    FileReferencePart,
    FileReferenceEntry,
    RunStartedPart,
    DagStatePart,
    DagStepState,
    PlanGraphStep,
    StepStatus,
    StepActivityPart,
    ActivityEntryPart,
    SubAgentActivityEntry,
    SubAgentActivityPart,
    StepPhase,
    StepFileTreePart,
    FileTreeEntry,
    StepOutputPart,
    StepOutputFile,
    StepSummaryPart,
    StepUsagePart,
    StepBlockedPart,
    RunSynthesisPart,
    FindingReference,
    SynthesizedFinding,
    SynthesisProgressPart,
    SynthesisPhase,
    RunCompletedPart,
    RunCompletedFinding,
    RunFailedPart,
    CompactionPart,
    PauseCause,
    CredentialTarget,
    CredentialOwnerLevel,
    PauseWaiter,
    PauseEnd,
    WorkKind,
    PausePart,
    ModelRetryPart,
    ModelRefusal,
    ModelRefusalPart,
    ToolProgressPart,
    AskPart,
    ChildSessionStartedPart,
    ReportRenderedPart,
    AnalogyReportPart,
} from "./contracts/chat-parts.js";
export { PART_REGISTRY, isTransient, isReconciling, isSidebarPart } from "./contracts/part-registry.js";
export type { ChatPartType, PartDescriptor, PartEmitter, PartConsumer } from "./contracts/part-registry.js";
// The source grammar of a `structure` presentation card — a host re-runs the same parse over a
// persisted `url` before it fetches, so the rule lives in one place for both sides.
export { parseStructureUrl, alphafoldEntryUrl, alphafoldPredictionUrl } from "./contracts/structure-source.js";
export type { StructureSource, StructureFormat } from "./contracts/structure-source.js";
export {
    MAX_TURN_REFERENCES,
    MAX_REFERENCE_SELECTION_ITEMS,
    MAX_REFERENCE_PATH_CHARS,
    MAX_REFERENCE_ID_CHARS,
    MAX_REFERENCE_TEXT_CHARS,
    MAX_REFERENCE_COLUMN_CHARS,
    MAX_TURN_REFERENCES_PROMPT_CHARS,
    FileRowRangeSchema,
    FileSelectionSchema,
    FileTurnReferenceSchema,
    RunTurnReferenceSchema,
    StepTurnReferenceSchema,
    FindingTurnReferenceSchema,
    QuoteTurnReferenceSchema,
    TurnReferenceSchema,
    TurnReferencesSchema,
} from "./contracts/turn-references.js";
export type {
    FileRowRange,
    FileSelection,
    FileTurnReference,
    RunTurnReference,
    StepTurnReference,
    FindingTurnReference,
    QuoteTurnReference,
    TurnReference,
} from "./contracts/turn-references.js";
export {
    REPORT_SELECTION_MESSAGE_TYPE,
    REPORT_SELECTION_MESSAGE_VERSION,
    MAX_REPORT_SELECTION_TEXT_CHARS,
    MAX_REPORT_SELECTION_ID_CHARS,
    isSelectionId,
    ReportSelectionKindSchema,
    ReportSelectionMessageSchema,
    ReportHostOriginSchema,
} from "./contracts/report-selection.js";
export type { ReportSelectionKind, ReportSelectionMessage, ReportHostOrigin } from "./contracts/report-selection.js";
export { ReportBriefSchema, formatReportBriefSeed, parseReportBriefSeed } from "./contracts/report-brief.js";
export type { ReportBrief } from "./contracts/report-brief.js";

// Embedder runtime surface — what a same-process host needs to run durable
// workflows itself: the DBOS lifecycle, per-workflow registration + triggers,
// the staged-input manifest contract, and the sandbox/workspace factories over
// its workspace tree.

// DBOS lifecycle. `sweepEphemeralWorkflows` is a pre-launch upgrade migration:
// older releases could leave PENDING `ephemeral:*` rows that recovery would
// otherwise re-dispatch. No current workflow creates that prefix.
export { launchDbos, shutdownDbos, sweepEphemeralWorkflows } from "./runtime/dbos.js";
export type { DbosConfig } from "./runtime/dbos.js";
// The readiness pair. Both flags are mutated by harness-owned code an embedder
// does not call itself — `launchDbos` flips the DBOS state, and the `shutdown`
// handle `bootHarness` returns marks draining — so the reads have to come from
// here for a host's own probe to reflect them at all.
export { dbosState } from "./runtime/dbos.js";
export type { DbosState } from "./runtime/dbos.js";
export { isDraining } from "./runtime/lifecycle.js";
// DBOS workflow-status vocabulary. An embedder that reads its own
// `dbos.workflow_status` rows must classify them against the SDK's status set,
// but must never depend on `@dbos-inc/dbos-sdk` directly — the SDK is
// module-singleton state, so a host's own copy is a different, un-launched
// instance. The barrel forwards the
// status const + its union so the classification vocabulary comes from the one
// launched SDK, not a drifting hand-kept string literal on the embedder side.
export { StatusString } from "@dbos-inc/dbos-sdk";
export type { WorkflowStatusString } from "@dbos-inc/dbos-sdk";

// Application pool. Exported so an embedder never declares its own `pg`
// dependency: the pool it hands to workflow deps is built by the same pg
// copy the harness queries with.
export { createPool } from "./lib/storage.js";
export type { PoolConfig } from "./lib/storage.js";
export type { Pool } from "pg";

// Data-profile workflow: registration + trigger. `triggerDataProfile` claims a
// startable row (`pending` or NULL status) or a `completed` one, in both cases only
// when the analysis names a non-empty seeded input set; a failed profile is re-claimed
// via `tryRetryDataProfile` and then started with `runDataProfile` (the managed retry
// route's shape — embedders mirror it).
export { registerDataProfileWorkflow, triggerDataProfile, runDataProfile, describeDataProfileStartError } from "./tasks/data-profile.js";
export type {
    DataProfileDeps,
    DataProfileWorkflowInput,
    DataProfileTriggerDeps,
    DataProfileTriggerParams,
    DataProfileTriggerResult,
    DataProfileStartError,
    DataProfileSettlement,
    NotifyDataProfileSettled,
} from "./tasks/data-profile.js";
// The profile of an index root (contract H2). An embedder reaches it through `CoreRuntime.triggerIndexRootProfile`,
// `CoreRuntime.removeIndexRootProfiles`, and `CoreRuntime.reconcileIndexRootProfiles`. A removal takes at most
// `INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS` ids, thus an embedder with more index roots to remove sends them in chunks of that size.
export { INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS } from "./tasks/index-root-profile.js";
export type {
    IndexRootProfileRemovalRefusal,
    IndexRootProfileTrigger,
    IndexRootProfileTriggerParams,
    IndexRootProfileTriggerRefusal,
    IndexRootProfileWorkflowInput,
} from "./tasks/index-root-profile.js";
// The move of the file index of an analysis to another project outside a turn: `CoreRuntime.moveFileIndexToProject`.
export type { FileIndexProjectMove, FileIndexProjectMoveRefusal } from "./tasks/file-index-move.js";
/**
 * The synthetic run id the data-profile workflow stamps onto its own frame — the profile has no run
 * row, so this literal is the only thing that identifies its work as the profile's.
 *
 * An embedder needs it to READ BACK what the harness recorded: usage accounting carries one run-id
 * column, so a host reporting "consumption by run" sees profile calls sitting among real runs and can
 * only separate them by comparing against this value. Exported rather than documented so that
 * comparison is a compile-time coupling — a host holding a copy of the string would keep compiling
 * through a rename here and quietly resume reporting the profile as an unnamed run.
 */
export { DATA_PROFILE_RUN_LITERAL } from "./contracts/data-profile.js";

// Ledger surface the embedder needs around a trigger: schema init at boot,
// the analysis-state seed (the trigger's CAS transitions the row this creates
// — without it every trigger reports "failed"), and run-state observation.
export { initCortexState } from "./state/init.js";
// The host decides when the backfill of the message ids runs, and it runs it only after each writer of the
// database records the ids: a row that an earlier version writes behind the cursor gets no record.
export { backfillMessageIds, type MessageIdBackfillOptions, type MessageIdBackfillOutcome } from "./memory/message-ids.js";
export { upsertAnalysis } from "./state/analyses.js";
// `reconcileOrphanedDataProfile` heals a ledger row stuck at `running` with no
// backing workflow (a host that died between the ledger CAS and the DBOS
// insert) — the embedder calls it once after launch, when recovery has run.
// `clearDataProfile` nulls the whole profile ledger back to "no profile" when an
// analysis's input set empties (deferring on a running workflow), so the UI
// stops advertising a profile that describes files the analysis no longer has.
export { clearDataProfile, loadDataProfileStatus, tryRetryDataProfile, reconcileOrphanedDataProfile } from "./state/data-profile.js";
// The persisted record's shape is declared in `contracts/` — a consumer interpreting a
// stored profile (a host route, a UI) imports it without taking the ledger's query
// surface with it. Re-exported here so a consumer already importing from the root need
// not know which half of the package declares what.
export type {
    DataProfileAxis,
    DataProfileChecked,
    DataProfileCompanionCompleteness,
    DataProfileCoverage,
    DataProfileDimension,
    DataProfileFile,
    DataProfileGroup,
    DataProfileGroupSlot,
    DataProfileInputSignature,
    DataProfileKind,
    DataProfileLifecycleStatus,
    DataProfileMemberAnnotation,
    DataProfileObservation,
    DataProfileOrganism,
    DataProfilePartition,
    DataProfileProbeReport,
    DataProfileQualityAssessment,
    DataProfileQuarantine,
    DataProfileRecipeStep,
    DataProfileResult,
    DataProfileSubjectSource,
} from "./contracts/data-profile.js";
export type { DataProfileStatus } from "./state/data-profile.js";
// The grouped reads that summarize a page of analyses: one statement for the whole list.
export {
    queryLatestRunsByAnalyses,
    queryDataProfileStatusByAnalyses,
    queryRunProgressByRuns,
    queryRunsEndedSince,
    queryRunsInFlightByAnalyses,
} from "./state/analyses-metrics.js";
export type { DataProfileSummary, EndedRunSummary, LatestRunSummary, RunProgressSummary, RunsInFlightInput } from "./state/analyses-metrics.js";

// The artifact ledger reads of one analysis: one page with an exact total, the origin of each path of a list, and the step-output count of each run of a list, each list in one statement.
export { queryArtifactPage, queryArtifactOrigins, countArtifactsByRuns } from "./state/artifacts.js";
// A host that removes the folders of a session deletes their ledger rows with the folders that it removed.
export { deleteSessionArtifactsUnder } from "./state/artifacts.js";
export type {
    ArtifactExtensionCount,
    ArtifactOrigin,
    ArtifactPage,
    ArtifactPageEntry,
    ArtifactPageQuery,
    ArtifactPageSort,
    RunArtifactCount,
} from "./state/artifacts.js";

// The validated synthesis record of a run as the flat `data-run-synthesis` part of the run stream, or null.
export { readRunSynthesis } from "./execution/run-synthesis.js";
export type { ReadSynthesisInput } from "./execution/run-synthesis.js";

// The controlled vocabulary the profiler draws from, as data. A consumer rendering a
// stored group needs the category's meaning, and the package owns the catalogue — a host
// does not extend it.
export {
    DIMENSION_CATEGORIES,
    DIMENSION_CATEGORY_IDS,
    DIMENSION_PROBES,
    DIMENSION_PROBE_IDS,
    GROUP_CATEGORIES,
    GROUP_CATEGORY_IDS,
    GROUP_ROLES,
    GROUP_ROLE_IDS,
    PROBE_OUTCOME_IDS,
    dimensionCategoryEntry,
    dimensionScope,
    groupCategoryEntry,
} from "./contracts/profile-vocabulary.js";
export type {
    DimensionCategory,
    DimensionCategoryEntry,
    DimensionProbe,
    DimensionProbeEntry,
    DimensionScope,
    DimensionTreatment,
    GroupCategory,
    GroupCategoryEntry,
    GroupRole,
    GroupRoleEntry,
    ProbeOutcome,
} from "./contracts/profile-vocabulary.js";

// Reading a persisted profile of either era through one shape — the projection every
// consumer uses so that a row written before groups existed still renders.
export {
    dimensionCardinalities,
    profileCaveats,
    profileDatasetFileCount,
    profileDimensions,
    profileFileRecords,
    profileGroups,
} from "./app/data-profile-view.js";
export type { ProfileDimensionView, ProfileGroupView } from "./app/data-profile-view.js";

// Analysis reclamation — `purgeAnalysis` reclaims an analysis's whole Postgres
// footprint from its id alone; workspace files stay the embedder's to dispose of.
export { createAnalysisPurge } from "./state/purge-analysis.js";
export type { AnalysisPurge, AnalysisPurgeDeps, AnalysisPurgeOutcome } from "./state/purge-analysis.js";

// Staged-input contract (the embedder stages; the harness only reads). The trigger takes the
// summary, never the manifest.
export type { StagedInput, StagedInputSummary } from "./execution/staged-input.js";

// The input signature a completed profile persists. Exported because the embedder computes it
// for the `StagedInputSummary` — it enumerates the current input set — and a second
// implementation of the digest would silently disagree with the one on the row, which is
// the failure a fixed-width comparand exists to prevent.
export { computeInputSignature } from "./execution/input-signature.js";
export type { SignableInput } from "./execution/input-signature.js";

// Sandbox + workspace seams over the embedder-resolved workspace roots.
// `ResolveWorkspaceRoot` is the location seam itself: the embedder maps each
// resource id to the absolute host directory of its workspace tree (see the
// workspace-root-resolution spec); every harness path derives from it.
export type { ResolveWorkspaceRoot } from "./workspace/paths.js";
// The read view of a session: the port of the embedder, its shape, and the checks of the harness.
export { EMPTY_PROJECT_VIEW, MAX_ASKED_ANALYSES, MAX_LISTED_SIBLINGS } from "./workspace/project-view.js";
export type { ProjectIndexRoot, ProjectSibling, ProjectView, ProjectViewAsk, ResolveProjectView } from "./workspace/project-view.js";
export { createSandboxClient } from "./sandbox/create-sandbox.js";
export type { CreateSandboxClientConfig, SandboxBackendConfig } from "./sandbox/create-sandbox.js";
export type { ExecutorUser, SandboxExecutor } from "./sandbox/workload-identity.js";
export type { SandboxClient } from "./sandbox/client.js";
export type { AcquireOutcome, BoundLease, LeaseBinding, NoLease, SandboxLeases } from "./sandbox/leases.js";
// Hook: sandbox labels. An optional gate on the config of the sandbox client.
// The client calls it at each spawn with the `SpawnSession` of the spawn, on
// both backends, and stamps each label as the hook gives it under the harness
// label set.
export type { ResolveSandboxLabels, SandboxLabels, SandboxSpec } from "./sandbox/types.js";
export type { SpawnSession } from "./auth/types.js";
// The throw of the client seam. An embedder matches the class and reads the
// typed variant on `error`, instead of a string match on the message.
// `createSandbox` gives each failure as an `err`, and `keepSuspendingRefusal`
// keeps a refusal of the label hook with the suspend flag as a value and throws each other failure.
export { describeSandboxError, keepSuspendingRefusal, SandboxFailure } from "./sandbox/sandbox-error.js";
export type { SandboxError, SuspendingRefusal } from "./sandbox/sandbox-error.js";
// Package-store seams. `FarmSource` is a required backend config field: the
// embedder names where the farm of an analysis comes from. `ExtendAnalysisFarm`
// is the optional link seam behind the `link_packages` tool.
export type {
    ExtendAnalysisFarm,
    FarmLocation,
    FarmResolution,
    FarmSource,
    PackageRequestOutcome,
    ResolveAnalysisFarm,
    ToolchainSource,
} from "./sandbox/types.js";
// The identity of a package, the query that asks for one, and the resolution
// between the two. An embedder reads `by_name` of the dependency graph with
// these, thus the host lookup, the census, and the graph key never disagree on
// the identity of a name.
export {
    formatQuery,
    identityAddress,
    identityKey,
    identityOf,
    parseIdentityKey,
    parseQuery,
    pythonIdentity,
    resolveQuery,
    rIdentity,
} from "./sandbox/package-identity.js";
export type { PackageIdentity, PackageQuery, ParseQueryError, PoolIndex, QueryResolution, Track } from "./sandbox/package-identity.js";
// The farm contract: one `inflexa.lock` per farm. An embedder that composes
// farms writes this shape, and the mount gate reads it — one schema, no copy.
export { FARM_LOCK_FILE, FarmLockSchema, readFarmLock, readFarmLockFile } from "./sandbox/farm.js";
export type { FarmLock, FarmLockError } from "./sandbox/farm.js";
// The image record: one file name at the root of the store. An embedder joins
// it onto its own store root for `imagePackagesFile`.
export { IMAGE_PACKAGES_FILE } from "./sandbox/image-packages.js";
// The pool-scope inventory seam: an embedder that binds `readPoolInventory`
// builds these sections, and `list_available_packages` renders them.
export type {
    EnvironmentStorePaths,
    PoolInventoryPackage,
    PoolInventoryRead,
    PoolInventorySection,
    RefStoreMount,
    ReferenceDownloadOptions,
    ResolvedRefStores,
    ResolveRefStores,
} from "./config/environment-stores.js";
export { MachineBudgetSchema, ResourceLimitsSchema, ResourcePolicySchema, ResourceSpecSchema, parseResourcePolicy } from "./config/resource-limits.js";
export type { MachineBudget, ResourceLimits, ResourcePolicy, ResourceSpec } from "./config/resource-limits.js";
export { createWorkspaceFilesystem } from "./workspace/filesystem.js";
export type { WorkspaceFilesystem, WorkspaceFilesystemDeps } from "./workspace/filesystem.js";

// Run engine — the analysis + sandbox-step durable workflows an embedder
// registers itself (in child-before-parent assemble-order: the parent's deps
// close over the registered child callable). `assembleCoreRuntime` also wires
// these, but an embedder running only the run engine registers them directly.
export { registerExecuteAnalysis } from "./workflows/execute-analysis.js";
export type {
    ExecuteAnalysisDeps,
    ExecuteAnalysisInput,
    ExecuteAnalysisResult,
    RunObservation,
    RunStepObservation,
    StepRuntimeStatus,
} from "./workflows/execute-analysis.js";
export { registerSandboxStep } from "./workflows/sandbox-step.js";
export type { SandboxStepDeps, SandboxStepInput, SandboxStepResult, StepAgentDeps } from "./workflows/sandbox-step.js";

// Run-event read seam — the fine-grained durable channel beside `observeRun`.
// The two are a deliberate pair, not a duplication: `observeRun` is the coarse,
// in-process run/step snapshot a workflow hands its host synchronously, and it
// defers sub-step detail to the run's durable event stream. This is that stream,
// read back — the per-tool-call activity, file trees, and step summaries a run
// writes, fanned in from the parent workflow and every sandbox-step child.
// Nothing in the signature belongs to the durability engine, so an embedder
// consumes run events without depending on it.
export { createRunEventStream } from "./execution/run-event-stream.js";
export type { RunEventStream, RunEventStreamDeps, RunEventRunRead, RunEventSubscribeOptions, RunEventPartHandler } from "./execution/run-event-stream.js";
export { pipeFoldedRunEvents } from "./execution/run-event-parts.js";

// The sandbox agents. The step body builds each step agent from the catalog; an embedder that runs a sandbox agent
// outside a run builds it with the same functions.
export { buildProfilerAgent, buildStepAgent, createSandboxAgent } from "./agents/sandbox/index.js";
export type { SandboxAgentDeps, SandboxAgentSpec, SandboxStepCoords } from "./agents/sandbox/index.js";
export { catalogOf, requiredRoleSetup, roleSetupOf } from "./catalog/equip.js";
export type { AgentEquipment, CatalogServices, McpAgentTools, McpServerFailure, McpToolSource, OwnedCatalog, RoleSetup } from "./catalog/equip.js";
export { mcpFailureNotice } from "./catalog/equip.js";
// The OAuth sign-in of an MCP server. The host stores the tokens and opens the browser; the harness runs the protocol.
export { revokeMcpSignIn, signInToMcpServer } from "./mcp/oauth.js";
export type {
    McpAuthorizationCallback,
    McpOAuthClientInformation,
    McpOAuthClientMetadata,
    McpOAuthContext,
    McpOAuthDiscoveryState,
    McpOAuthProvider,
    McpOAuthTokens,
    McpRevokeResult,
    McpSignInResult,
} from "./mcp/oauth.js";

// Plan schema and structural validation — the gates a plan passes before it can
// trigger a run. `PlanStep` is the minimal `{ id, depends_on }` element type that
// `ExecuteAnalysisInput.steps` is typed against; a parsed `AnalysisPlan`'s
// richer `AnalysisStep[]` is assignable to it, and is also what
// `ExecuteAnalysisInput.planStepById` carries. There is no prompt renderer here:
// an embedder supplies the plan's step DATA and the harness composes each step's
// seed at dispatch, when the step's dependencies have actually produced something.
export { AnalysisPlanSchema } from "./schemas/workflow-state.js";
export type { AnalysisPlan, AnalysisStep } from "./schemas/workflow-state.js";
export type { PlanStep } from "./workflows/execute-analysis-scheduler.js";
export { planGraphOf } from "./workflows/plan/graph.js";
export { planPartOf } from "./memory/card-builders.js";
export { validatePlan } from "./schemas/validate-plan.js";
export type { ValidationResult } from "./schemas/validate-plan.js";

// Plan + run + step ledgers around a trigger. `upsertPlan` takes a
// caller-derived id and inserts-if-absent (the deterministic-id intake path);
// the run-state calls mirror the chat trigger's reserve → dedup → status flow.
export { upsertPlan, loadPlan, loadPlanRecord, queryPlanPage } from "./state/plans.js";
export type { UpsertPlanInput, PlanRecord, PlanPage, PlanPageEntry } from "./state/plans.js";
export {
    insertRun,
    reserveRunById,
    queryActiveRun,
    queryActiveRunsByAnalysis,
    updateRunStatus,
    markRunCanceledIfActive,
    queryRun,
    queryRunsByAnalysis,
    countRunsByAnalysis,
    queryRunIdsByPlan,
    RunDedupCollisionError,
    RunIdentityCollisionError,
} from "./state/runs.js";
export type { InsertRunInput, RunReservation } from "./state/runs.js";
// The step ledger reads of a run, and the step counts of each run of a list in one statement.
export { queryStepsByRun, countStepsByRuns } from "./state/step-executions.js";
export type { RunStepCounts } from "./state/step-executions.js";
export type { CortexRunRow, StepExecutionRow, RunStatus, TerminalRunStatus } from "./state/schema.js";
// The storage-layer error every `state/` Result fails with. Embedders that
// surface a trigger or ledger failure need it by name to map the `cause`;
// without it they must re-derive it from a function signature.
export type { DbError } from "./lib/db-result.js";

// Workspace-tree path convention — the root-relative step directory each
// sandbox step confines its artifact writes to (join onto the resolved root).
export { runStepDir } from "./workspace/paths.js";
// An embedder removes the page files of a purged report session. Thus it needs
// the root-relative directory of that session, and it restates no layout of the
// harness.
export { reportSessionDir } from "./workspace/paths.js";

// Operational logging seam. The harness names no logging library; an embedder
// binds a realization at its composition root and the harness logs through it.
// `createConsoleLogger` is the trivial realization for a consumer with no
// logging infrastructure — offered, never defaulted (a host whose UI owns
// stdout would silently discard it). Injecting nothing falls back to
// `createNoopLogger`, which the harness also uses to keep internal call sites
// free of optional chaining.
export type { LogFields, LogLevel, Logger } from "./lib/logger.js";
// `Logger.errorFields` is on the interface so a realization can defer to its
// sink's native error handling (pino's `err` serializer, OTel's `exception.*`);
// `defaultErrorFields` is the shipped mapping for one with no opinion.
export { defaultErrorFields } from "./lib/logger.js";
export { createConsoleLogger, createNoopLogger } from "./lib/console-logger.js";

// The scheduled sweep that prunes stale notifications. It is a `@DBOS.scheduled`
// no-op on an idle system. The sandbox reconciler registers with the runtime.
export { registerNotificationSweep } from "./sandbox/notification-sweep.js";
export type { RegisterNotificationSweepDeps } from "./sandbox/notification-sweep.js";
