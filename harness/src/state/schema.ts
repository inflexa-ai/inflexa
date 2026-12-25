/**
 * Cortex execution state schemas.
 *
 * Defines Zod schemas for the cortex_* tables and their payloads.
 * These schemas are Cortex-internal — they never cross the service API boundary.
 */

import { z } from "zod";

// ── Table Row Types ──────────────────────────────────────────────────

export const AnalysisStateRowSchema = z.object({
    resourceId: z.string(),
    status: z.string(),
    context: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type AnalysisStateRow = z.infer<typeof AnalysisStateRowSchema>;

export const ArtifactRole = z.enum(["input", "step_output", "step_summary"]);
export type ArtifactRole = z.infer<typeof ArtifactRole>;

/** The owner of an artifact row: the run that wrote it, the thread of the session that wrote it, or the analysis. */
export type ArtifactOwnerKind = "run" | "thread" | "analysis";

/** The template that rendered an artifact: a script that `run_template` wrote. */
export const ArtifactTemplateSchema = z.object({
    /** The template id with its version, for example `tpl-deseq2-two-group@1.0.0` or `custom/my-de@1`. */
    template: z.string(),
    label: z.string(),
    method: z.object({ id: z.string(), label: z.string() }).optional(),
    /** The snapshot digest of the release that served the render. Absent for a template source with no releases. */
    snapshot: z.string().optional(),
    environmentMatch: z.string().optional(),
});
export type ArtifactTemplate = z.infer<typeof ArtifactTemplateSchema>;

export const ArtifactRowSchema = z.object({
    resourceId: z.string(),
    path: z.string(),
    artifactId: z.string().nullable(),
    fileId: z.string().nullable(),
    hash: z.string(),
    size: z.number(),
    role: ArtifactRole,
    sourceStep: z.string().nullable(),
    sourceRun: z.string().nullable(),
    createdAt: z.string(),
    fileType: z.string().nullable(),
    template: ArtifactTemplateSchema.nullable(),
});
export type ArtifactRow = z.infer<typeof ArtifactRowSchema>;

// ── Run & Step Execution Schemas ─────────────────────────────────────

export const RunStatus = z.enum(["running", "completed", "partial", "failed", "canceled"]);
export type RunStatus = z.infer<typeof RunStatus>;

/** A status that a run keeps once it ended: every status but `running`. */
export type TerminalRunStatus = Exclude<RunStatus, "running">;

/** The statuses of an ended run that a retry accepts. A retry also accepts a paused run, whose status is `running`. */
export const RETRYABLE_RUN_STATUSES: readonly RunStatus[] = ["failed", "partial", "canceled"];

export const StepExecutionStatus = z.enum(["pending", "running", "completed", "failed", "skipped", "canceled", "blocked"]);
export type StepExecutionStatus = z.infer<typeof StepExecutionStatus>;

// Run-level synthesis outcome, distinct from RunStatus: a run can reach
// status="completed" while synthesis produced nothing. "produced" is the only
// outcome that wrote a synthesis result; the two "skipped_*" variants and
// "failed" record why none exists.
export const SynthesisStatus = z.enum(["produced", "skipped_no_summaries", "skipped_blocker", "failed"]);
export type SynthesisStatus = z.infer<typeof SynthesisStatus>;

export const CortexRunRowSchema = z.object({
    runId: z.string(),
    analysisId: z.string(),
    threadId: z.string().nullable(),
    workflowName: z.string(),
    status: RunStatus,
    startedAt: z.string(),
    completedAt: z.string().nullable(),
    error: z.string().nullable(),
    // NULL synthesisStatus means "unknown" — a legacy row, or a run whose
    // synthesis never recorded an outcome.
    synthesisStatus: SynthesisStatus.nullable(),
    synthesisReason: z.string().nullable(),
    parts: z.array(z.json()).nullable(),
    mandateId: z.string().nullable(), // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
    planId: z.string().nullable(),
    retriedFromRunId: z.string().nullable(),
    /** The newest run that retried this run. */
    retriedBy: z.object({ runId: z.string(), userId: z.string().nullable() }).nullable(),
    userId: z.string().nullable(),
});
export type CortexRunRow = z.infer<typeof CortexRunRowSchema>;

/** Persistable sandbox handle — the machine that a lease row of `cortex_sandbox_leases` holds. */
export const PersistedSandboxRefSchema = z.object({
    sandboxId: z.string(),
    host: z.string(),
    port: z.number(),
    backend: z.enum(["docker", "k8s"]),
    /**
     * The exec token of the machine. A machine from before the token has none, and an exec on it gives the synthetic
     * failure `sandbox-no-exec-token`, thus the lease replaces it.
     */
    execToken: z.string().optional(),
});
export type PersistedSandboxRef = z.infer<typeof PersistedSandboxRefSchema>;

export const StepExecutionRowSchema = z.object({
    runId: z.string(),
    stepId: z.string(),
    analysisId: z.string(),
    wave: z.number(),
    agentId: z.string(),
    status: StepExecutionStatus,
    startedAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    durationMs: z.number().nullable(),
    error: z.string().nullable(),
    /** 1-based count of attempts taken to execute this step (increments on retry). */
    attempts: z.number().default(1),
    /** Classified error class of the previous failed attempt (null on first attempt / success). */
    lastErrorClass: z.string().nullable(),
    /** Agent-stream finish reason of the final step ("stop", "tool-calls", "length", ...). */
    finishReason: z.string().nullable(),
    /** True when the agent exhausted its `maxSteps` turn budget. */
    hitMaxSteps: z.boolean().default(false),
    /** Agent-declared blocker reason (see the harness-sandbox-agents spec); null unless `status === "blocked"`. */
    blockedReason: z.string().nullable().default(null),
    /** DBOS child workflow id (`"${parentWorkflowId}-${N}"`); null on pre-DBOS rows. */
    childWorkflowId: z.string().nullable().default(null),
    /** The name of the agent of the step when the run started; null on a row from before the agent catalog. */
    agentName: z.string().nullable().default(null),
    /** The SHA-256 hash of the prompt that the step ran on; null on a row from before the agent catalog. */
    promptHash: z.string().nullable().default(null),
    /** The run that ran the step, when this run reused its result instead of running it; null for a step that this run ran. */
    reusedFromRunId: z.string().nullable().default(null),
});
export type StepExecutionRow = z.infer<typeof StepExecutionRowSchema>;

// ── Plans ────────────────────────────────────────────────────────────

export const CortexPlanRowSchema = z.object({
    planId: z.string(),
    analysisId: z.string(),
    plan: z.record(z.string(), z.json()),
    parentPlanId: z.string().nullable(),
    createdAt: z.string(),
});
export type CortexPlanRow = z.infer<typeof CortexPlanRowSchema>;
