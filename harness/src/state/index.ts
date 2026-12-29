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
    setArtifactIds,
    queryArtifactPage,
    queryArtifactOrigins,
    queryDatasets,
    countArtifactsByRuns,
} from "./outputs.js";
export type { ItemOwner } from "./file-rows.js";
export type {
    Dataset,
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
} from "./outputs.js";

export { readThreadMandate, setThreadMandate, type ThreadMandate } from "./thread-mandate.js"; // oss-core-managed-ok: thread-mandate ledger (nullable; OSS leaves null)

export {
    insertRun,
    lockRun,
    updateRunStatus,
    setRunSynthesisOutcome,
    type SynthesisOutcome,
    queryRun,
    queryActiveRun,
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
    recordStepModels,
    seedStepExecutions,
    cancelRunningStepExecutions,
    sweepPendingStepExecutions,
    updateStepExecution,
    queryFilesNotStored,
    queryStepModels,
    queryStepsByRun,
    countStepsByRuns,
    countStepsKeptByRetry,
} from "./step-executions.js";
export type { FileNotStored, InsertStepExecutionInput, RunStepCounts, SeedStepExecutionRow, UpdateStepExecutionInput } from "./step-executions.js";

export { insertPlan, upsertPlan, loadPlan, loadPlanRecord, queryPlanPage, queryWaitingPlans, lockAnalysis, lockForLaunch } from "./plans.js";
export type {
    InsertPlanInput,
    UpsertPlanInput,
    PlanRecord,
    PlanRowQuerier,
    PlanViewer,
    PlanPage,
    PlanPageEntry,
    WaitingPlan,
    WaitingPlanPage,
} from "./plans.js";

export {
    beginIndexRootProfile,
    claimIndexRootProfile,
    completeEmptyIndexRootProfile,
    deleteIndexRootProfiles,
    endIndexRootProfile,
    lockIndexRootProfiles,
    readBoundedIndexRootProfiles,
    readIndexRootProfiles,
    updateIndexRootFacts,
} from "./index-root-profiles.js";
export type {
    BoundedIndexRootProfile,
    FactsHolder,
    FactsSearchRows,
    IndexRootProfile,
    IndexRootProfileClaim,
    IndexRootProfileEmptyCompletion,
    IndexRootProfileEnd,
    IndexRootProfileEnding,
    IndexRootProfileLifecycleStatus,
    LockedIndexRootProfile,
} from "./index-root-profiles.js";
export type { FactsGroup } from "./file-notes.js";
export type { ListedColumns } from "./listed-files.js";

export {
    queryDatasetTotalsByAnalyses,
    queryRunCountsByAnalyses,
    queryThreadCountsByAnalyses,
    queryLatestRunsByAnalyses,
    queryAboutLinesByAnalyses,
    queryRunProgressByRuns,
    queryRunsEndedSince,
    queryRunsInFlightByAnalyses,
} from "./analyses-metrics.js";
export type { DatasetTotals, EndedRunSummary, LatestRunSummary, RunProgressSummary, RunsInFlightInput } from "./analyses-metrics.js";

export { queryAnalysisTimeline, TIMELINE_KINDS } from "./timeline.js";
export type { TimelineEvent, TimelineKind, TimelinePage } from "./timeline.js";

// Not per-entity: one analysis's whole Postgres footprint, reached from its id
// alone, with the workflow ledger behind an injected seam.
export { createAnalysisPurge } from "./purge-analysis.js";
export type { AnalysisPurge, AnalysisPurgeDeps, AnalysisPurgeOutcome } from "./purge-analysis.js";

export { AnalysisStateRowSchema, ArtifactRole, RunStatus, SynthesisStatus, CortexRunRowSchema, StepExecutionRowSchema, CortexPlanRowSchema } from "./schema.js";
export type { AnalysisStateRow, ArtifactOwnerKind, CortexRunRow, StepExecutionRow, CortexPlanRow, TerminalRunStatus } from "./schema.js";
