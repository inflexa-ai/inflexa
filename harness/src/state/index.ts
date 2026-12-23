/**
 * Cortex execution state module.
 *
 * Cortex-owned Postgres tables for analysis state, artifact registry,
 * and execution ledgers. Per-entity sub-modules live alongside this barrel;
 * importers may either pull from `./state` (everything) or from the
 * specific entity module (e.g. `./state/runs.js`) when narrow.
 */

export { initCortexState } from "./init.js";

export type { Querier } from "./db.js";

export { upsertAnalysis, loadAnalysisStatus } from "./analyses.js";

export {
    recordStoredFiles,
    queryStepArtifactPaths,
    queryStepSummaryPaths,
    queryStepTemplateArtifacts,
    queryUnsyncedStepArtifacts,
    setArtifactIds,
    updateFileIds,
    queryArtifactPage,
    queryArtifactOrigins,
    queryDatasets,
    countArtifactsByRuns,
} from "./items.js";
export type {
    Dataset,
    ItemOwner,
    StoredFile,
    ArtifactOrigin,
    StepArtifactRef,
    StepTemplateArtifact,
    ArtifactExtensionCount,
    ArtifactPage,
    ArtifactPageEntry,
    ArtifactPageQuery,
    ArtifactPageSort,
    RunArtifactCount,
} from "./items.js";

export { readThreadMandate, setThreadMandate, type ThreadMandate } from "./thread-mandate.js"; // oss-core-managed-ok: thread-mandate ledger (nullable; OSS leaves null)

export {
    insertRun,
    updateRunStatus,
    promoteFailedToPartial,
    setRunSynthesisOutcome,
    queryRun,
    queryActiveRun,
    queryNonTerminalRunsByAnalysis,
    queryRunsForInspection,
    queryRunsByAnalysis,
    countRunsByAnalysis,
    queryRunsByThread,
    queryRunIdsByPlan,
    queryNewestPlanRun,
} from "./runs.js";
export type { InsertRunInput, RunPage } from "./runs.js";

export {
    insertStepExecution,
    seedStepExecutions,
    cancelRunningStepExecutions,
    sweepPendingStepExecutions,
    updateStepExecution,
    queryStepsByRun,
    countStepsByRuns,
} from "./step-executions.js";
export type { InsertStepExecutionInput, RunStepCounts, SeedStepExecutionRow, UpdateStepExecutionInput } from "./step-executions.js";

export { insertPlan, upsertPlan, loadPlan, loadPlanRecord, queryPlanPage, lockForLaunch } from "./plans.js";
export type { InsertPlanInput, UpsertPlanInput, PlanRecord, PlanRowQuerier, PlanPage, PlanPageEntry } from "./plans.js";

export {
    tryStartDataProfile,
    tryRetryDataProfile,
    tryRerunDataProfile,
    completeDataProfile,
    failDataProfile,
    expireStaleDataProfile,
    reconcileOrphanedDataProfile,
    clearDataProfile,
    completeEmptyDataProfile,
    loadDataProfileStatus,
    loadSeedInputCount,
    queryRunningProfiles,
    recordDataProfileUser,
    recordDataProfileWorkflowId,
} from "./data-profile.js";
export type { DataProfileStatus, DataProfileTerminalWrite, DataProfileResult, DataProfileInputSignature } from "./data-profile.js";

export {
    claimIndexRootProfile,
    completeEmptyIndexRootProfile,
    completeIndexRootProfile,
    deleteIndexRootProfiles,
    failIndexRootProfile,
    readBoundedIndexRootProfiles,
    readIndexRootProfiles,
    reclaimIndexRootProfile,
    reconcileOrphanedIndexRootProfiles,
    requestIndexRootProfile,
    updateIndexRootFacts,
    INDEX_ROOT_PROFILE_CLAIM_GRACE_MS,
} from "./index-root-profiles.js";
export type { BoundedIndexRootProfile, IndexRootProfile, IndexRootProfileLifecycleStatus, IndexRootProfileTerminalWrite } from "./index-root-profiles.js";

export {
    queryRunCountsByAnalyses,
    queryThreadCountsByAnalyses,
    queryDataProfileStatusByAnalyses,
    queryLatestRunsByAnalyses,
    queryRunProgressByRuns,
    queryRunsEndedSince,
    queryRunsInFlightByAnalyses,
} from "./analyses-metrics.js";
export type { DataProfileSummary, EndedRunSummary, LatestRunSummary, RunProgressSummary, RunsInFlightInput } from "./analyses-metrics.js";

export { queryAnalysisTimeline, TIMELINE_KINDS } from "./timeline.js";
export type { InvalidCursor, TimelineEvent, TimelineKind, TimelinePage } from "./timeline.js";

// Not per-entity: one analysis's whole Postgres footprint, reached from its id
// alone, with the workflow ledger behind an injected seam.
export { createAnalysisPurge } from "./purge-analysis.js";
export type { AnalysisPurge, AnalysisPurgeDeps, AnalysisPurgeOutcome } from "./purge-analysis.js";

export {
    AnalysisStateRowSchema,
    ArtifactRole,
    ArtifactRowSchema,
    RunStatus,
    StepExecutionStatus,
    SynthesisStatus,
    CortexRunRowSchema,
    StepExecutionRowSchema,
    CortexPlanRowSchema,
} from "./schema.js";
export type { AnalysisStateRow, ArtifactOwnerKind, ArtifactRow, CortexRunRow, StepExecutionRow, CortexPlanRow, TerminalRunStatus } from "./schema.js";
