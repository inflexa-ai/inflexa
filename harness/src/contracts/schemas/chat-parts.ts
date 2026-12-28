/**
 * Zod schemas for chat data parts — validation at boundaries.
 */

import { z } from "zod";

import { AnalogicalReasonerOutputSchema } from "../analogy-report.js";
import type { FileReferenceEntry, FileTreeEntry } from "../chat-parts.js";
import { FileRegionSchema } from "../file-regions.js";
import { LiveViewSchema } from "../view.js";
import { ToolCallOutcomeSchema } from "./chat-events.js";
import { TokenUsageRollupSchema } from "./usage.js";

/** One bad member refuses a whole part, and a card is complete without its live view. */
const liveView = LiveViewSchema.optional().catch(undefined);

// ── Presentation ────────────────────────────────────────────────────

const PlanStepValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);

export const PlanStepDepartureSchema = z.object({
    rule: z.string(),
    setting: z.string().optional(),
    value: PlanStepValueSchema.optional(),
    reason: z.string(),
});

export const PlanStepSchema = z.object({
    id: z.string(),
    name: z.string(),
    agent: z.string(),
    question: z.string(),
    depends_on: z.array(z.string()),
    kind: z.enum(["open", "template"]).optional(),
    template: z.string().optional(),
    templateSource: z.enum(["custom", "knowledge"]).optional(),
    grounding: z
        .object({
            status: z.string(),
            snapshot: z.string(),
            claims: z.array(z.string()),
            template: z.string().optional(),
            settings: z
                .array(
                    z.object({
                        step: z.string(),
                        name: z.string(),
                        value: PlanStepValueSchema,
                        source: z.string().optional(),
                        rule: z.string().optional(),
                    }),
                )
                .optional(),
            departures: z.array(PlanStepDepartureSchema).optional(),
            reason: z.string(),
        })
        .optional(),
    maxSteps: z.number(),
    track: z.string().optional(),
    step_type: z.string().optional(),
    acceptance_criteria: z.array(z.string()).optional(),
    constraints: z.array(z.string()).optional(),
    caveats: z.array(z.string()).optional(),
});

export const PresentationFigureSchema = z.object({
    type: z.string(),
    option: z.record(z.string(), z.json()),
    heightPx: z.number().positive(),
    widthPx: z.number().positive().optional(),
});

export const PresentationContentSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("echart"),
        spec: z.record(z.string(), z.json()),
        // Analysis-rooted CSV path the host resolves to `dataset.source` at render time; optional
        // because a self-contained spec may embed its own data.
        dataPath: z.string().optional(),
    }),
    z.object({
        kind: z.literal("markdown"),
        body: z.string(),
    }),
    z.object({
        kind: z.literal("code"),
        code: z.string(),
        language: z.string(),
    }),
    z.object({
        kind: z.literal("svg"),
        markup: z.string(),
        // One bad member refuses the whole part, and then the person sees nothing. The markup alone is a complete picture.
        figure: PresentationFigureSchema.optional().catch(undefined),
    }),
    z.object({
        kind: z.literal("table"),
        headers: z.array(z.string()),
        rows: z.array(z.array(z.string())),
        caption: z.string().optional(),
    }),
    z.object({
        kind: z.literal("structure"),
        format: z.enum(["pdb", "mmcif"]),
        url: z.url(),
        provider: z.literal("alphafold"),
        accession: z.string().min(1),
        version: z.number().int().positive(),
    }),
]);

export const PresentationPartSchema = z.object({
    type: z.literal("data-presentation"),
    id: z.string(),
    title: z.string().optional(),
    content: PresentationContentSchema,
    liveView,
});

// ── Analogy report ──────────────────────────────────────────────────

export const AnalogyReportPartSchema = z.object({
    type: z.literal("data-analogy-report"),
    id: z.string(),
    report: AnalogicalReasonerOutputSchema,
});

// ── Plan reference ──────────────────────────────────────────────────

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the issued plan-id shape: the pln- prefix plus 8 hex digits.
export const PLAN_ID_RE = /^pln-[a-f0-9]{8}$/;

/** The view of one claim that a step of the plan cites. The schema drops each other key of a stored view. */
export const PlanClaimViewSchema = z.object({
    id: z.string(),
    snapshot: z.string(),
    title: z.string().optional(),
    statement: z.string(),
    strength: z.string(),
    evidence: z.array(
        z.object({
            doi: z.string().optional(),
            pmid: z.string().optional(),
            url: z.string().optional(),
            title: z.string(),
            year: z.number(),
        }),
    ),
});

export const PlanPartSchema = z.object({
    type: z.literal("data-plan"),
    id: z.string(),
    planId: z.string().regex(PLAN_ID_RE),
    parentPlanId: z.string().regex(PLAN_ID_RE).optional(),
    title: z.string().optional(),
    steps: z.array(PlanStepSchema).optional(),
    claims: z.array(PlanClaimViewSchema).optional(),
    analytical_narrative: z.string().optional(),
    omicsType: z.string().optional(),
    omicsSubtype: z.string().optional(),
});

// ── Run card ────────────────────────────────────────────────────────

export const RunCardPartSchema = z.object({
    type: z.literal("data-run-card"),
    id: z.string(),
    runId: z.string(),
    planId: z.string(),
    title: z.string(),
    stepCount: z.number(),
});

// ── Plan approval ───────────────────────────────────────────────────

export const PlanApprovalPartSchema = z.object({
    type: z.literal("data-plan-approval"),
    planId: z.string().regex(PLAN_ID_RE),
    runId: z.string(),
    approvedAt: z.iso.datetime(),
    approvedBy: z.string().optional(),
});

// ── File reference ──────────────────────────────────────────────────

/** Whether `/{id}/...` names a file of the analysis `id`. `/project` is the root of the project files. */
function namesAnalysisRoot(id: string): boolean {
    return !["", ".", "..", "project"].includes(id) && !id.includes("/");
}

export const FileReferenceEntrySchema = z.object({
    path: z.string().min(1),
    runId: z.string().optional(),
    caption: z.string().optional(),
    fromAnalysis: z.object({ analysisId: z.string().refine(namesAnalysisRoot), name: z.string().optional() }).optional(),
    // The parse drops a field that the schema does not have, thus a field with no schema must not compile.
} satisfies Record<keyof FileReferenceEntry, z.ZodType>);

export const FileReferencePartSchema = z.object({
    type: z.literal("data-file-reference"),
    id: z.string(),
    title: z.string().optional(),
    files: z.array(FileReferenceEntrySchema).min(1).max(10),
    liveView,
});

// ── Ask (user approval) ─────────────────────────────────────────────

export const AskStatusSchema = z.enum(["pending", "resolved", "rejected", "aborted", "expired"]);

export const AskPartSchema = z.object({
    type: z.literal("data-ask"),
    id: z.string(),
    title: z.string(),
    command: z.string(),
    detail: z.string().optional(),
    status: AskStatusSchema,
    reply: z.enum(["once", "always", "reject"]).optional(),
});

// ── Run Started ─────────────────────────────────────────────────────

export const RunStartedPartSchema = z.object({
    type: z.literal("data-run-started"),
    runId: z.string(),
    planSummary: z.string(),
    stepCount: z.number(),
});

// ── DAG State ───────────────────────────────────────────────────────

/**
 * The status of one step of a run, in the ledger and in the stream alike.
 *
 * `pending` waits for its dependencies. `skipped` never ran and never will, because a step that it depends on did not
 * complete: the stream says it at once, and the ledger row stays `pending` until the end of the run. `canceled` was
 * stopped from outside. `blocked` declared that it cannot deliver, and its dependents are skipped as after a failure.
 */
export const StepExecutionStatusSchema = z.enum(["pending", "running", "completed", "failed", "skipped", "canceled", "blocked"]);
export type StepExecutionStatus = z.infer<typeof StepExecutionStatusSchema>;

export const DagStepStateSchema = z
    .object({
        id: z.string(),
        name: z.string(),
        agent: z.string(),
        status: StepExecutionStatusSchema,
        level: z.number().int().nonnegative(),
        dependsOn: z.array(z.string()),
        startedAt: z.string().optional(),
        durationMs: z.number().optional(),
        artifactCount: z.number().optional(),
        summary: z.string().optional(),
        error: z.string().optional(),
    })
    .strict();

export const DagStatePartSchema = z
    .object({
        type: z.literal("data-dag-state"),
        id: z.string(),
        runId: z.string(),
        steps: z.array(DagStepStateSchema),
    })
    .strict();

// ── Step Activity ───────────────────────────────────────────────────

export const SynthesisPhaseSchema = z.enum([
    "starting",
    "researching",
    "drafting",
    "validating",
    "refining",
    "indexing",
    "persisting",
    "complete",
    "skipped",
    "failed",
]);

export const StepPhaseSchema = z.enum([
    "sandbox-init",
    "executing",
    "generating-metadata",
    "generating-summary",
    "indexing",
    "persisting",
    "complete",
    "failed",
    "retrying",
    "warning",
]);

export const StepActivityPartSchema = z.object({
    type: z.literal("data-step-activity"),
    id: z.string(),
    runId: z.string(),
    stepId: z.string(),
    phase: StepPhaseSchema,
    activity: z.string(),
    at: z.string().optional(),
});

export const ActivityEntryPartSchema = z.object({
    type: z.literal("data-activity-entry"),
    id: z.string(),
    runId: z.string(),
    stepId: z.string(),
    phase: z.union([StepPhaseSchema, SynthesisPhaseSchema]),
    activity: z.string(),
    at: z.string(),
});

// ── Step File Tree ──────────────────────────────────────────────────

const FileTreeFileSchema = z.object({
    name: z.string(),
    type: z.literal("file"),
    size: z.number().optional(),
});

/**
 * The `children` field is a `z.lazy` and not a getter, so the discriminated union reads the `type` discriminator
 * at construction time without a reference to `FileTreeEntrySchema` before it exists.
 */
const FileTreeDirectorySchema = z.object({
    name: z.string(),
    type: z.literal("directory"),
    children: z.lazy(() => z.array(FileTreeEntrySchema)),
});

/** A `z.ZodType<FileTreeEntry>` annotation gives the recursive member a stable type. */
export const FileTreeEntrySchema: z.ZodType<FileTreeEntry> = z.discriminatedUnion("type", [FileTreeFileSchema, FileTreeDirectorySchema]);

export const StepFileTreePartSchema = z.object({
    type: z.literal("data-step-file-tree"),
    id: z.string(),
    runId: z.string(),
    stepId: z.string(),
    files: z.array(FileTreeEntrySchema),
});

// ── Step Output ─────────────────────────────────────────────────────

export const StepOutputFileSchema = z.object({
    path: z.string(),
    size: z.number(),
    fileType: z.enum(["script", "output", "figure", "log", "notebook", "summary"]),
    description: z.string(),
    target: z.string().optional(),
});

export const StepOutputPartSchema = z.object({
    type: z.literal("data-step-output"),
    id: z.string(),
    runId: z.string(),
    stepId: z.string(),
    agentId: z.string(),
    files: z.array(StepOutputFileSchema),
    artifactCount: z.number(),
    durationMs: z.number(),
    finishReason: z.string().optional(),
    hitMaxSteps: z.boolean().optional(),
});

// ── Step Summary ────────────────────────────────────────────────────

export const StepSummaryPartSchema = z.object({
    type: z.literal("data-step-summary"),
    id: z.string(),
    runId: z.string(),
    stepId: z.string(),
    agentId: z.string(),
    markdown: z.string(),
    resultLine: z.string().optional(),
});

// ── Step Usage ──────────────────────────────────────────────────────

export const StepUsagePartSchema = z.object({
    type: z.literal("data-step-usage"),
    id: z.string(),
    runId: z.string(),
    stepId: z.string(),
    agentId: z.string(),
    modelId: z.string(),
    usage: TokenUsageRollupSchema,
});

export const StepBlockedPartSchema = z.object({
    type: z.literal("data-step-blocked"),
    id: z.string(),
    runId: z.string(),
    stepId: z.string(),
    agentId: z.string(),
    reason: z.string(),
});

// ── Run Completed ───────────────────────────────────────────────────

export const RunCompletedFindingSchema = z.object({
    title: z.string(),
    confidence: z.enum(["high", "medium", "low"]),
});

export const RunCompletedPartSchema = z.object({
    type: z.literal("data-run-completed"),
    runId: z.string(),
    status: z.enum(["completed", "partial"]),
    completedSteps: z.number(),
    totalSteps: z.number(),
    artifactCount: z.number(),
    findings: z.array(RunCompletedFindingSchema),
    note: z.string().optional(),
    usage: TokenUsageRollupSchema.optional(),
});

// ── Run Synthesis ──────────────────────────────────────────────────

export const FindingReferenceSchema = z.object({
    pmid: z.string(),
    citation: z.string(),
    concordance: z.enum(["supports", "contradicts", "extends", "contextualizes"]),
});

export const SynthesizedFindingSchema = z.object({
    stepId: z.string(),
    title: z.string(),
    description: z.string(),
    verdict: z.enum(["supported", "not_supported"]).default("supported"),
    confidence: z.enum(["high", "medium", "low"]),
    confirmation: z.string().default(""),
    references: z.array(FindingReferenceSchema),
    files: z.array(z.string()).default([]),
    deliverables: z.array(z.string()).default([]),
});

export const RunSynthesisPartSchema = z.object({
    type: z.literal("data-run-synthesis"),
    id: z.string(),
    runId: z.string(),
    findings: z.array(SynthesizedFindingSchema),
    limitations: z.array(z.string()),
});

// ── Synthesis Progress ─────────────────────────────────────────────

export const SynthesisProgressPartSchema = z.object({
    type: z.literal("data-synthesis-progress"),
    id: z.string(),
    runId: z.string(),
    phase: SynthesisPhaseSchema,
    activity: z.string(),
    at: z.string().optional(),
    reason: z.string().optional(),
    error: z.string().optional(),
});

// ── Run Failed ──────────────────────────────────────────────────────

export const RunFailedPartSchema = z.object({
    type: z.literal("data-run-failed"),
    runId: z.string(),
    error: z.string(),
    reason: z.string().optional(),
});

// ── Child Session Started ──────────────────────────────────────────

export const ChildSessionStartedPartSchema = z.object({
    type: z.literal("data-child-session-started"),
    threadId: z.string(),
    parentThreadId: z.string(),
    // A plain string, deliberately not an enum: a future session type must
    // not fail validation in an older consumer.
    threadType: z.string(),
});

// ── Report Rendered ────────────────────────────────────────────────

export const ReportRenderedPartSchema = z.object({
    type: z.literal("data-report-rendered"),
    id: z.string(),
    renderedAt: z.string(),
    title: z.string().optional(),
});

// ── Compaction ──────────────────────────────────────────────────────

export const CompactionPartSchema = z.object({
    type: z.literal("data-compaction"),
    id: z.string(),
    status: z.enum(["running", "done", "failed"]),
    tokensBefore: z.number().int().nonnegative(),
    tokensAfter: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    trigger: z.enum(["turn-start", "mid-turn"]).optional(),
});

// ── Pause ───────────────────────────────────────────────────────────

export const PauseCauseSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("outage") }),
    z.object({ kind: z.literal("credential") }),
    z.object({ kind: z.literal("sign-in"), target: z.object({ kind: z.literal("mcp"), url: z.string() }), owner: z.enum(["user", "analysis", "org"]) }),
    z.object({ kind: z.literal("host"), reason: z.string() }),
]);

export const PauseWaiterSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("turn") }),
    z.object({ kind: z.literal("sub-agent"), agentId: z.string() }),
    z.object({ kind: z.literal("step"), stepId: z.string() }),
    z.object({ kind: z.literal("synthesis") }),
    z.object({ kind: z.literal("run") }),
    z.object({ kind: z.literal("profile") }),
]);

export const PausePartSchema = z.object({
    type: z.literal("data-pause"),
    id: z.string(),
    workId: z.string(),
    workKind: z.enum(["turn", "run", "profile", "call"]),
    waiter: PauseWaiterSchema.optional(),
    state: z.enum(["retrying", "paused", "running"]),
    cause: PauseCauseSchema,
    pausedAt: z.string(),
    attempt: z.number().int().nonnegative().optional(),
    retryAt: z.string().optional(),
    endedAt: z.string().optional(),
    end: z.enum(["retry", "resume", "abort"]).optional(),
});

// ── Model refusal ───────────────────────────────────────────────────

const ModelRefusalFallbackShape = { id: z.string(), outcome: z.literal("fallback"), model: z.string() };
const ModelRefusalStoppedShape = { id: z.string(), outcome: z.literal("stopped") };

/** Mirrors `ModelRefusalPart` without its `type`: the stored payload of the part. */
export const ModelRefusalPayloadSchema = z.discriminatedUnion("outcome", [z.object(ModelRefusalFallbackShape), z.object(ModelRefusalStoppedShape)]);

export const ModelRefusalPartSchema = z.discriminatedUnion("outcome", [
    z.object({ type: z.literal("data-model-refusal"), ...ModelRefusalFallbackShape }),
    z.object({ type: z.literal("data-model-refusal"), ...ModelRefusalStoppedShape }),
]);

// ── Model retry ─────────────────────────────────────────────────────

export const ModelRetryPartSchema = z.object({
    type: z.literal("data-model-retry"),
    id: z.string(),
    attempt: z.number().int().positive(),
    maxRetries: z.number().int().positive(),
    retryAt: z.string(),
    status: z.number().int().optional(),
});

// ── Tool progress ───────────────────────────────────────────────────

export const ToolProgressPartSchema = z.object({
    type: z.literal("data-tool-progress"),
    id: z.string(),
    toolUseId: z.string(),
    text: z.string(),
});

// ── Region of a file ────────────────────────────────────────────────

export const FileRegionPartSchema = z.object({
    type: z.literal("data-file-region"),
    path: z.string().min(1),
    region: FileRegionSchema,
});

// ── Sub-agent activity ──────────────────────────────────────────────

export const SubAgentActivityEntrySchema = z.object({
    agentId: z.string(),
    callPath: z.array(z.string()),
    tool: z.string(),
    label: z.string().optional(),
    startedAt: z.string(),
    endedAt: z.string().optional(),
    outcome: ToolCallOutcomeSchema.optional(),
});

export const SubAgentActivityPartSchema = z.object({
    type: z.literal("data-subagent-activity"),
    id: z.string(),
    toolCallId: z.string(),
    entries: z.array(SubAgentActivityEntrySchema),
    dropped: z.number().int().nonnegative(),
});

// ── Union ───────────────────────────────────────────────────────────

export const ChatPartSchema = z.discriminatedUnion("type", [
    PresentationPartSchema,
    AnalogyReportPartSchema,
    PlanPartSchema,
    RunCardPartSchema,
    PlanApprovalPartSchema,
    FileReferencePartSchema,
    AskPartSchema,
    RunStartedPartSchema,
    DagStatePartSchema,
    StepActivityPartSchema,
    ActivityEntryPartSchema,
    SubAgentActivityPartSchema,
    StepFileTreePartSchema,
    StepOutputPartSchema,
    StepSummaryPartSchema,
    StepUsagePartSchema,
    StepBlockedPartSchema,
    RunSynthesisPartSchema,
    SynthesisProgressPartSchema,
    RunCompletedPartSchema,
    RunFailedPartSchema,
    ChildSessionStartedPartSchema,
    ReportRenderedPartSchema,
    CompactionPartSchema,
    PausePartSchema,
    ModelRetryPartSchema,
    ModelRefusalPartSchema,
    ToolProgressPartSchema,
    FileRegionPartSchema,
]);
