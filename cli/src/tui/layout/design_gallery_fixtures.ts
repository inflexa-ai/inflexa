// MOCK fixtures for the design-system stream blocks shown in the design gallery.
// EVERYTHING here is sample data — NOT produced by the live engine, NOT persisted,
// NOT queried from SQLite, and NOT wired into the conversation store or event bus.
// It exists only so every design-system state can be rendered faithfully (see the
// design gallery). Swapping these for real engine output later touches only this
// module; the block components that consume it stay unchanged.
//
// Ids are literal `mock-*` sentinels (not `randomUUIDv7()`) precisely so a reader
// can tell at a glance that a value is fixture data, never a real row.

import type { PlanPart, RunCardPart, RunSynthesisPart, TextPart } from "@inflexa-ai/harness/contracts/index.js";
import { okAsync, ResultAsync } from "neverthrow";

import type { PausedWaitView } from "../../lib/pause_words.ts";
import { formatTokenFigure } from "../../lib/usage_format.ts";
import type { LiveAskPart, ThinkingPart, FileEditPart, Part, PlanCardStepView } from "../../types/session.ts";
import type { ToolCallSummary } from "../components/tool_status_block.tsx";
import type { AgentInstance } from "../../api/conversation.ts";
import type { ArtifactList } from "../../api/artifacts.ts";
import type { SourceView } from "../../api/sources.ts";
import type { LocalFilesView } from "./local_files.tsx";
import type { AgentViewEntry } from "../hooks/agent_view.ts";
import type { AnalogyReportView, AnalogyView } from "../components/analogy_report_block.tsx";
import type { NestedCallView, ToolBlockProps } from "../components/tool_block.tsx";
import type { ActiveRunProgress } from "../hooks/sidebar_live.ts";
import type { SessionUsageSnapshot } from "../components/dialog/usage_dialog.tsx";
import type { UsageTotals } from "../../api/usage.ts";
import type { PlanView, RunDecisionList, RunDetail, RunMethodsView, RunStepSummary, RunSummary } from "../../api/runs.ts";
import type { PlanDetailOpts } from "./plan_detail_pane.tsx";
import type { RunDetailOpts } from "./run_detail_pane.tsx";
import type { RunSynthesisView } from "../../api/runs.ts";
import type { ClientError } from "../../client/api.ts";

/** A run step's lifecycle state (mirrors `RunStepView.state`). */
export type StepState = "done" | "running" | "failed" | "queued";

/** MOCK: one step within a run. */
export type RunStep = {
    id: string;
    /** Human label shown in the step list. */
    label: string;
    state: StepState;
    /** ISO start time of a running step — drives the elapsed-age readout beside the label. */
    startedAt?: string | null;
    /**
     * The step's token figure, ALREADY WRITTEN (mirrors `RunStepView.usageFigure`, which is a
     * pre-rendered string by contract).
     *
     * Every value here is produced by the REAL {@link formatTokenFigure} over sample quantities rather
     * than typed out as a literal, so a fixture can never spell a figure the shared notation would not
     * write. Steps that carry none are the honest majority case — a step whose calls reported no
     * quantity gets no line at all, never a zeroed one.
     */
    usageFigure?: string;
};

/** A run's lifecycle state. */
export type RunStatus = "running" | "done" | "error";

/** MOCK: a long-running task with ordered steps and progress. */
export type Run = {
    id: string;
    /** Run name, e.g. `drug-repurposing`. */
    name: string;
    /** Short run tag, e.g. `T5S1`. */
    tag: string;
    status: RunStatus;
    steps: RunStep[];
    /** Completed step count (numerator of the progress bar). */
    done: number;
    /** Total step count (denominator of the progress bar). */
    total: number;
};

/** MOCK sample: a user text turn, as the harness text part carries it. */
export const mockUserText: TextPart = {
    type: "text",
    text: "what's the schema for analyses?",
};

/** MOCK sample: an assistant text turn, as the harness text part carries it. */
export const mockAssistantText: TextPart = {
    type: "text",
    text: "Each analysis row carries a `slug`, an `anchor_uuid`, and a goals blob.",
};

/** MOCK sample: a reasoning block. */
export const mockThinking: ThinkingPart = {
    id: "mock-thinking",
    sessionId: "mock-session",
    messageId: "mock-msg-assistant",
    type: "thinking",
    text: "The unique constraint should be (anchor_uuid, slug), not slug alone — two anchors can reuse a name without colliding.",
    durationMs: 8000,
    createdAt: 0,
};

/**
 * MOCK sample: a tool call and its result, as the props of the tool block. No harness part carries a
 * result, thus only this exhibit fills the result panel.
 */
export const mockToolCall = {
    name: "read_file",
    detail: "src/db/types.ts :55-105",
    result: "export interface Anchor {\n  uuid: AnchorId\n  cached_path: string\n}",
    filetype: "ts",
    status: "ok",
} satisfies ToolBlockProps;

/** MOCK sample: a file edit (unified diff). */
export const mockFileEdit: FileEditPart = {
    id: "mock-file-edit",
    sessionId: "mock-session",
    messageId: "mock-msg-assistant",
    type: "file-edit",
    path: "migrations/004_slug.sql",
    diff: [
        "--- a/migrations/004_slug.sql",
        "+++ b/migrations/004_slug.sql",
        "@@ -1,3 +1,4 @@",
        " CREATE TABLE analyses (",
        "-  slug TEXT",
        "+  slug TEXT NOT NULL,",
        "+  UNIQUE(anchor_uuid, slug)",
        " )",
    ].join("\n"),
    added: 2,
    removed: 1,
    createdAt: 0,
};

const mockPlanSteps = [
    {
        id: "s1",
        name: "QC & normalize counts",
        agent: "rna-preprocess",
        question: "Are the count matrices suitable for differential analysis?",
        acceptance_criteria: ["All samples pass count-depth checks", "Normalized matrix is written"],
        constraints: ["Preserve sample labels"],
        caveats: [],
        depends_on: [],
        track: "preprocess",
        step_type: "analysis",
        maxSteps: 30,
    },
    {
        id: "s2",
        name: "Fit DE model",
        agent: "deseq2",
        question: "Which genes differ between conditions?",
        acceptance_criteria: ["Adjusted p-values are reported"],
        constraints: [],
        caveats: ["Small cohorts reduce power"],
        depends_on: ["s1"],
        grounding: {
            status: "grounded",
            snapshot: "sha256:71ac",
            claims: ["R-0001@e7d0"],
            template: "tpl-deseq2-two-group@1.0.0",
            settings: [{ step: "differential_expression", name: "alpha", value: 0.05 }],
            reason: "DESeq2 Wald test per R-0001@e7d0",
        },
        track: "differential-expression",
        step_type: "analysis",
        maxSteps: 30,
    },
    {
        id: "s3",
        name: "Pathway enrichment on DE genes",
        agent: "pathway",
        question: "Which pathways explain the differential signal?",
        acceptance_criteria: ["Enriched pathways include effect direction"],
        constraints: [],
        caveats: ["Gene-set overlap may inflate related terms"],
        depends_on: ["s2"],
        track: "interpretation",
        step_type: "analysis",
        maxSteps: 30,
    },
];

/** MOCK sample: a drafted plan card, as the harness `data-plan` part carries it. */
export const mockPlanCard: PlanPart = {
    type: "data-plan",
    id: "mock-plan-card",
    planId: "plan-8f21",
    title: "Differential expression across conditions",
    steps: mockPlanSteps,
    claims: [
        {
            id: "R-0001@e7d0",
            snapshot: "sha256:71ac",
            title: "Use DESeq2 Wald or edgeR QL with 2 to 11 replicates",
            statement: "With 2 to 11 replicates use DESeq2 Wald or edgeR QL.",
            strength: "consensus",
            evidence: [
                {
                    doi: "10.1261/rna.053959.115",
                    title: "How many biological replicates",
                    year: 2016,
                },
            ],
        },
    ],
};

function galleryPlanStep(id: string, name: string, depends_on: string[] = []): PlanCardStepView {
    return {
        id,
        name,
        agent: "analyst",
        question: `What should ${name.toLowerCase()} establish?`,
        acceptance_criteria: ["Produces a reviewable result"],
        constraints: [],
        caveats: [],
        depends_on,
        track: "analysis",
        step_type: "analysis",
    };
}

/** MOCK sample: a grounded step, as `readPlanCard` reads it, for the step dialog. */
export const mockPlanStepDetail: PlanCardStepView = {
    ...galleryPlanStep("B", "Expression analysis", ["A"]),
    grounding: {
        status: "grounded",
        snapshot: "sha256:71ac",
        template: "tpl-deseq2-two-group@1.0.0",
        reason: "DESeq2 Wald test per R-0001@e7d0",
        rules: [
            {
                id: "R-0001@e7d0",
                title: "Use DESeq2 Wald or edgeR QL with 2 to 11 replicates",
                strength: "consensus",
            },
        ],
        settings: [{ step: "differential_expression", name: "alpha", value: "0.05", source: "" }],
        departures: [],
        sources: [
            {
                title: "How many biological replicates",
                year: 2016,
                ref: "doi:10.1261/rna.053959.115",
            },
        ],
    },
};

/** MOCK compact tool status calls: live running, collapsed completed batch, and error/denied/background surfacing. */
export const mockToolStatusCalls: {
    readonly live: readonly ToolCallSummary[];
    readonly completed: readonly ToolCallSummary[];
    readonly withNotable: readonly ToolCallSummary[];
} = {
    live: [
        { toolCallId: "tc-1", name: "read_file", detail: "data/counts.tsv", status: "ok", durationMs: 18 },
        { toolCallId: "tc-2", name: "grep", detail: "TP53 in runs/r1/output", status: "running" },
    ],
    completed: [
        { toolCallId: "tc-3", name: "read_file", detail: "data/counts.tsv", status: "ok", durationMs: 24 },
        { toolCallId: "tc-4", name: "grep", detail: "TP53 in runs/r1/output", status: "ok", durationMs: 112 },
        { toolCallId: "tc-5", name: "inspect_data_profile", status: "ok", durationMs: 1104 },
    ],
    withNotable: [
        { toolCallId: "tc-6", name: "read_file", detail: "data/counts.tsv", status: "ok", durationMs: 22 },
        { toolCallId: "tc-7", name: "write_file", detail: "out/report.html", status: "error", durationMs: 310 },
        { toolCallId: "tc-8", name: "execute_analysis", detail: "plan-8f21", status: "denied", durationMs: 5 },
    ],
};

/** MOCK plan card steps carrying a flagged grounding cue for the compact plan card exhibit. */
export const mockFlaggedPlanSteps: PlanCardStepView[] = [
    galleryPlanStep("s1", "QC & normalize counts"),
    {
        ...mockPlanStepDetail,
        id: "s2",
        name: "Fit DE model",
        depends_on: ["s1"],
        grounding: {
            status: "flagged",
            snapshot: "sha256:71ac",
            template: "tpl-deseq2-two-group@1.0.0",
            reason: "Cohort size n=2 falls below consensus threshold",
            rules: [{ id: "R-0001@e7d0", title: "Use DESeq2 Wald or edgeR QL with 2 to 11 replicates", strength: "consensus" }],
            settings: [{ step: "differential_expression", name: "alpha", value: "0.05", source: "" }],
            departures: [],
            sources: [],
        },
    },
    galleryPlanStep("s3", "Pathway enrichment", ["s2"]),
];

/** MOCK stored plan view for the PlanDetailPane exhibit. */
export const mockPlanView: PlanView = {
    plan: mockPlanCard,
    parentPlanId: null,
    supersededBy: null,
    runIds: [],
    hasMoreRuns: false,
};

/** MOCK sample: a launched run card, as the harness `data-run-card` part carries it (identity + step count; no live status field, per the contract). */
export const mockRunCard: RunCardPart = {
    type: "data-run-card",
    id: "mock-run-card",
    runId: "run-3c07",
    planId: "plan-8f21",
    title: "Differential expression across conditions",
    stepCount: 3,
};

/**
 * MOCK: the primitive fields the docked approval prompt renders — the exhibit supplies the
 * approve/reject callbacks. The feedback surface (reject → optional feedback input) carries no
 * title/command of its own; the gallery reaches it by seeding the widget's `initialMode="feedback"`
 * with these same fields filling the required props.
 */
export type AskPromptFixture = {
    /** Short headline naming what needs approval. */
    title: string;
    /** The exact action awaiting approval, shown verbatim. */
    command: string;
    /** Optional secondary context line under the command. */
    detail?: string;
    /** Further asks waiting behind this one; drives the `+N more` hint (0 hides it). */
    queuedCount: number;
};

/** MOCK ask-prompt states pinning the docked approval prompt's choice-mode surface. */
export const mockAskPrompts = {
    basic: {
        title: "Approve shell command",
        command: "Rscript scripts/deseq2.R --cores 8",
        queuedCount: 0,
    },
    withDetail: {
        title: "Fetch external dataset",
        command: "curl -O https://ftp.ncbi.nlm.nih.gov/geo/GSE78220_series_matrix.txt.gz",
        detail: "downloads ~40 MB into the analysis sandbox before profiling",
        queuedCount: 0,
    },
    queued: {
        title: "Install R package",
        command: "install.packages('fgsea')",
        queuedCount: 2,
    },
} satisfies Record<string, AskPromptFixture>;

/**
 * MOCK: the waits of a paused turn, one for each state and cause that the pause prompt shows. The gallery passes
 * each one through the same words as the live dock (`lib/pause_words.ts`), thus an exhibit cannot word a cause in a
 * way that the live prompt does not.
 */
export const mockPausedWaits = {
    hostRefusal: {
        state: "paused",
        cause: { kind: "host", reason: "payment_required" },
        attempt: 0,
        othersWaiting: 1,
    },
    credential: {
        state: "paused",
        cause: { kind: "credential" },
        attempt: 0,
        othersWaiting: 0,
        remedy: "Your anthropic login has expired or been revoked — run `inflexa up` in a terminal to sign in again (or `inflexa setup --provider claude`).",
    },
    outage: {
        state: "retrying",
        cause: { kind: "outage" },
        attempt: 1,
        retryAt: "2026-10-27T10:32:05.000Z",
        othersWaiting: 0,
    },
} satisfies Record<string, PausedWaitView & { othersWaiting: number; remedy?: string }>;

/**
 * MOCK: a reconciled ask card in each of the five statuses the transcript renders — `pending` plus its
 * four terminal outcomes (`resolved`/`rejected`/`aborted`/`expired`), as the harness `data-ask` part
 * carries each one. These exist only so the gallery can show every ask-card state without a live
 * approval round-trip. The rejected card carries the reject feedback, which only the live turn echoes.
 */
export const mockAskCards: LiveAskPart[] = [
    {
        type: "data-ask",
        id: "mock-ask-pending",
        title: "Approve shell command",
        command: "Rscript scripts/deseq2.R --cores 8",
        detail: "runs in the analysis sandbox",
        status: "pending",
    },
    {
        type: "data-ask",
        id: "mock-ask-resolved",
        title: "Install R package",
        command: "install.packages('fgsea')",
        status: "resolved",
    },
    {
        type: "data-ask",
        id: "mock-ask-rejected",
        title: "Delete output directory",
        command: "rm -rf runs/run-abc/output",
        status: "rejected",
        feedback: "don't delete outputs — archive them instead",
    },
    {
        type: "data-ask",
        id: "mock-ask-aborted",
        title: "Fetch external dataset",
        command: "curl -O https://ftp.ncbi.nlm.nih.gov/geo/GSE78220_series_matrix.txt.gz",
        status: "aborted",
    },
    {
        type: "data-ask",
        id: "mock-ask-expired",
        title: "Write outside workspace",
        command: "cp report.html ~/Desktop/",
        status: "expired",
    },
];

/**
 * MOCK sample: a live run with a mix of step states.
 *
 * The first three steps carry a figure and the queued one does not — a step that has not run has
 * nothing to report, and the absence is the state the gallery must show beside the reported ones.
 */
export const mockRun: Run = {
    id: "mock-run",
    name: "drug-repurposing",
    tag: "T5S1",
    status: "running",
    done: 13,
    total: 20,
    steps: [
        {
            id: "mock-step-12",
            label: "rank consensus",
            state: "done",
            usageFigure: formatTokenFigure({ inputTokens: 42_600, outputTokens: 1_100 }),
        },
        {
            id: "mock-step-13",
            label: "build report",
            state: "running",
            startedAt: Date.ago(4 * 60_000),
            usageFigure: formatTokenFigure({ inputTokens: 9_400, outputTokens: 320 }),
        },
        // A failed step still spent what it spent — the figure is not an outcome, so it stays.
        {
            id: "mock-step-14",
            label: "score targets",
            state: "failed",
            usageFigure: formatTokenFigure({ inputTokens: 3_100, outputTokens: 45 }),
        },
        { id: "mock-step-15", label: "queued", state: "queued" },
    ],
};

/**
 * MOCK sample: a long run whose step count clears the rail window's break-even point (`maxSteps=7`), so
 * the gallery exhibit shows the window engaging — centred on the frontier (the first non-done step),
 * clamped to the ends, bracketed by the clickable elision markers naming the hidden counts — while the
 * bar and `done/total` still reflect the full 12-step run. Twelve steps, not nine: a run only a step or
 * two over the cap renders whole (the markers would cost more rows than they save), so a shorter fixture
 * would exhibit the unwindowed state and silently stop covering the window at all. The frontier sits far
 * enough in that steps are hidden on BOTH sides, which is what lets the exhibit show scrolling either
 * way — and the single step hidden below also exercises the marker's singular wording.
 *
 * The steps INSIDE the default window carry a deliberate mix of figures, because the rail is the mount
 * the figure line was designed against: a figure takes a row of its own there, so the window's row
 * count is what a reviewer has to be able to see. `cluster` is the one done step with none — a step
 * whose calls reported no quantity renders no line rather than a zero, and that state has to sit
 * beside the reported ones to be judged.
 */
export const mockLongRun: Run = {
    id: "mock-long-run",
    name: "cohort-screen",
    tag: "T9S2",
    status: "running",
    done: 7,
    total: 12,
    steps: [
        { id: "mock-lstep-1", label: "ingest cohort", state: "done" },
        { id: "mock-lstep-2", label: "harmonize schemas", state: "done" },
        { id: "mock-lstep-3", label: "qc filter", state: "done" },
        { id: "mock-lstep-4", label: "normalize", state: "done" },
        {
            id: "mock-lstep-5",
            label: "batch correct",
            state: "done",
            usageFigure: formatTokenFigure({ inputTokens: 128_400, outputTokens: 6_200 }),
        },
        { id: "mock-lstep-6", label: "cluster", state: "done" },
        {
            id: "mock-lstep-7",
            label: "annotate types",
            state: "done",
            usageFigure: formatTokenFigure({ inputTokens: 61_900, outputTokens: 2_800 }),
        },
        {
            id: "mock-lstep-8",
            label: "differential test",
            state: "running",
            startedAt: Date.ago(6 * 60_000),
            usageFigure: formatTokenFigure({ inputTokens: 24_500, outputTokens: 910 }),
        },
        { id: "mock-lstep-9", label: "pathway enrich", state: "queued" },
        { id: "mock-lstep-10", label: "score targets", state: "queued" },
        { id: "mock-lstep-11", label: "rank consensus", state: "queued" },
        { id: "mock-lstep-12", label: "build report", state: "queued" },
    ],
};

/** MOCK: the running run, the first row of {@link mockCortexRuns} and the run that {@link mockRunDetail} describes. */
export const mockRunningRun: RunSummary = {
    runId: "mock-run-9a3f4c21",
    threadId: null,
    planId: null,
    workflowName: "executeAnalysis",
    workflowId: "mock-run-9a3f4c21",
    status: "running",
    startedAt: Date.ago(4 * 60_000),
    completedAt: null,
    error: null,
    planTitle: "Differential expression across conditions",
    usage: { calls: 47, inputTokens: 809_200, outputTokens: 40_400 },
};

/**
 * MOCK sample: the runs of an analysis for the RUNS details view (newest-first, mixed statuses), in the
 * wire shape of `GET {A}/runs`.
 *
 * Three usage states across three runs, deliberately: the running run reports both arms, the completed
 * one reports input only (the half figure on a compact row), and the failed one carries NO `usage` —
 * a run with no ledger rows contributes no figure segment at all rather than a zeroed one.
 */
export const mockCortexRuns: RunSummary[] = [
    mockRunningRun,
    {
        runId: "mock-run-71bd0e55",
        threadId: null,
        planId: null,
        workflowName: "executeAnalysis",
        workflowId: "mock-run-71bd0e55",
        status: "completed",
        startedAt: Date.ago(3 * 3_600_000),
        completedAt: Date.ago(2 * 3_600_000),
        error: null,
        planTitle: "Quality control of the raw counts",
        usage: { calls: 12, inputTokens: 96_100 },
    },
    {
        runId: "mock-run-2c07af90",
        threadId: null,
        planId: null,
        workflowName: "executeAnalysis",
        workflowId: "mock-run-2c07af90",
        status: "failed",
        startedAt: Date.ago(2 * 86_400_000),
        completedAt: Date.ago(2 * 86_400_000 - 5 * 60_000),
        error: "step_failed",
    },
];

/** MOCK sample: one step of the newest run, with everything a step summary carries beside the named fields. */
function mockStep(over: Partial<RunStepSummary> & Pick<RunStepSummary, "stepId" | "agentId" | "status">): RunStepSummary {
    return {
        startedAt: null,
        completedAt: null,
        durationMs: null,
        error: null,
        attempts: 1,
        blockedReason: null,
        ...over,
    };
}

/**
 * MOCK: the run-card identity the lifecycle exhibits share, so every state in that block is visibly
 * the SAME card changing rather than four unrelated cards.
 */
export const mockRunCardIds = { runId: "run-3c07-9f21-4a88" } as const;

/**
 * MOCK: an active run's progress, as the run-activity panel receives it. A factory rather than a
 * constant because the panel's exhibits vary one field at a time (a stale read, a parallel frontier),
 * and each needs its own object — the panel reads `steps` reactively, so sharing one array across
 * exhibits would couple them.
 */
export function galleryRun(over: Partial<ActiveRunProgress> = {}): ActiveRunProgress {
    return {
        runId: mockRunCardIds.runId,
        name: "Differential expression across conditions",
        tag: "3c0794",
        // Fixed rather than "now": the panel renders a relative age, and a live clock would make the
        // gallery's frames differ run to run.
        startedAt: "2026-07-28T10:00:00.000Z",
        done: 1,
        total: 4,
        steps: [
            { label: "quality control", state: "done", startedAt: null },
            { label: "align reads", state: "running", startedAt: null, agent: "bioinformatician" },
            { label: "call variants", state: "queued", startedAt: null },
            { label: "summarize findings", state: "queued", startedAt: null },
        ],
        stale: false,
        ...over,
    };
}

/**
 * MOCK: one conversation's ledger snapshot, as the usage dialog reads it — the RICH state, carrying
 * all five quantities so the headline shows both arms with the cache counts nested under input and the
 * reasoning count under output.
 *
 * The three readings RECONCILE, and that is a correctness property of the fixture rather than
 * decoration: the headline and both groupings come from three SQL aggregates over the SAME rows, so a
 * snapshot whose groups do not sum to its total is a reading the ledger could never return. Per
 * quantity — calls 36+9+2=47, in 795.8k+11.1k=806.9k, out 39.5k+2.9k=42.4k, cache write 12.8k+4.2k=17k,
 * cache read 742k+6.4k=748.4k, reasoning 9.1k — and the model cut partitions the same 47 calls.
 *
 * The magnitudes are the shape a real conversation-with-a-run has (see the note above
 * `getSessionUsageTotalsIncludingRuns`): the chat's own turns are a rounding error beside the run it
 * launched, which is exactly why this reading names itself "runs included" on screen.
 *
 * Two absences ride along so the absent vocabulary is on screen beside real figures: a served-model
 * group with no id (an endpoint that reported no model, labelled as an absence, never as a model
 * actually named that) and a sub-agent whose provider reported no quantity at all (rendered as the
 * absent word, never as a zero — its call count is what says the work happened).
 */
export const mockUsageSnapshot: SessionUsageSnapshot = {
    totals: {
        calls: 47,
        inputTokens: 806_900,
        outputTokens: 42_400,
        cacheCreationInputTokens: 17_000,
        cacheReadInputTokens: 748_400,
        reasoningTokens: 9_100,
    },
    byModel: [
        {
            servedModelId: "claude-opus-4",
            totals: {
                calls: 45,
                inputTokens: 806_900,
                outputTokens: 42_400,
                cacheCreationInputTokens: 17_000,
                cacheReadInputTokens: 748_400,
                reasoningTokens: 9_100,
            },
        },
        { servedModelId: null, totals: { calls: 2 } },
    ],
    byAgent: [
        {
            agentId: "bioinformatician",
            totals: {
                calls: 36,
                inputTokens: 795_800,
                outputTokens: 39_500,
                cacheCreationInputTokens: 12_800,
                cacheReadInputTokens: 742_000,
                reasoningTokens: 9_100,
            },
        },
        {
            agentId: "conversation",
            totals: {
                calls: 9,
                inputTokens: 11_100,
                outputTokens: 2_900,
                cacheCreationInputTokens: 4_200,
                cacheReadInputTokens: 6_400,
            },
        },
        { agentId: "literature-reviewer", totals: { calls: 2 } },
    ],
};

/**
 * MOCK: a conversation whose provider reported prompt tokens and never completion tokens — the HALF
 * figure, which is a normal reading and not a broken one.
 *
 * It exists because the notation's whole reason for using arrows rather than a positional
 * `806.9k/42.4k` is that this state has to render as an absence rather than as a typo. A reviewer can
 * only judge that by seeing the one-armed headline with the output column beside it saying so.
 */
export const mockUsageSnapshotInputOnly: SessionUsageSnapshot = {
    totals: { calls: 6, inputTokens: 128_400 },
    byModel: [{ servedModelId: "gemini-2.5-pro", totals: { calls: 6, inputTokens: 128_400 } }],
    byAgent: [{ agentId: "conversation", totals: { calls: 6, inputTokens: 128_400 } }],
};

/**
 * MOCK: a conversation whose calls ran but whose provider reported NO quantity at all.
 *
 * Distinct from {@link mockUsageSnapshotEmpty}, and the distinction is the point: work happened here.
 * The call count is the only thing that can say so, which is why it sits beside figures that are words
 * rather than numbers — a zeroed figure would assert the work was free.
 */
export const mockUsageSnapshotNoFigures: SessionUsageSnapshot = {
    totals: { calls: 3 },
    byModel: [{ servedModelId: null, totals: { calls: 3 } }],
    byAgent: [{ agentId: "conversation", totals: { calls: 3 } }],
};

/**
 * MOCK: a conversation with nothing recorded — the state every chat opens in, and the exact value
 * `readSessionUsage` synthesizes for a chat whose Postgres thread identity is not bound yet.
 */
export const mockUsageSnapshotEmpty: SessionUsageSnapshot = {
    totals: { calls: 0 },
    byModel: [],
    byAgent: [],
};

/** MOCK: what each run in {@link mockCortexRuns} consumed, keyed by run id — read off the rows, which carry it. */
export const mockRunUsage: ReadonlyMap<string, UsageTotals> = new Map(mockCortexRuns.flatMap((run) => (run.usage ? [[run.runId, run.usage] as const] : [])));

/**
 * MOCK: the newest run as `GET {A}/run/:runId` gives it to the detail dialog — one step of each state
 * the RUNS view renders (incl. a failure), each with its own figure, plus the run-level calls no step
 * accounts for.
 *
 * `pathway-enrichment` deliberately carries no usage and `synthesis` deliberately reports nothing: a
 * step that never ran and a step whose provider measured nothing both carry no figure, and the exhibit
 * has to show that a run's step list is not a column of figures with holes punched in it.
 *
 * The three step figures deliberately do not add up to the run's 47 calls / 809.2k; the
 * `unattributedUsage` remainder is exactly the difference, so the exhibit shows the headline
 * RECONCILING with what is under it. That gap is a real state (planning and any run-level dispatch
 * belong to no step), and showing it closed is the point — a reader who can see 47 calls and count 32
 * has found what looks like a broken ledger.
 */
export const mockRunDetail: RunDetail = {
    ...mockRunningRun,
    steps: [
        mockStep({
            stepId: "qc-normalize",
            agentId: "rna-preprocess",
            status: "completed",
            startedAt: Date.ago(4 * 60_000),
            completedAt: Date.ago(3 * 60_000),
            durationMs: 60_000,
            usage: { calls: 8, inputTokens: 121_400, outputTokens: 6_200 },
        }),
        mockStep({
            stepId: "fit-de-model",
            agentId: "deseq2",
            status: "running",
            startedAt: Date.ago(2 * 60_000),
            usage: { calls: 21, inputTokens: 402_900, outputTokens: 18_700 },
        }),
        mockStep({
            stepId: "pathway-enrichment",
            agentId: "pathway",
            status: "failed",
            startedAt: Date.ago(90_000),
            completedAt: Date.ago(60_000),
            durationMs: 30_000,
            error: "sandbox exited non-zero (exit 1)",
            attempts: 2,
        }),
        mockStep({
            stepId: "synthesis",
            agentId: "synthesis",
            status: "pending",
            usage: { calls: 3 },
        }),
    ],
    plan: null,
    unattributedUsage: { calls: 15, inputTokens: 284_900, outputTokens: 15_500 },
    personMessages: [],
};

/** MOCK: {@link mockRunDetail} after its step failed, a run that a person can retry. */
export const mockFailedRunDetail: RunDetail = {
    ...mockRunDetail,
    planId: "plan-8f21",
    status: "failed",
    completedAt: "2026-12-17T10:05:00Z",
    error: "Step pathway-enrichment failed.",
    steps: mockRunDetail.steps.map((step) => (step.status === "running" ? { ...step, status: "canceled" } : step)),
};

/** MOCK: {@link mockRunDetail} after each step completed, the run that the findings exhibits show. */
export const mockFinishedRunDetail: RunDetail = {
    ...mockRunDetail,
    status: "completed",
    completedAt: "2026-12-17T10:05:00Z",
    steps: mockRunDetail.steps.map((step) => ({
        ...step,
        status: "completed",
        startedAt: step.startedAt ?? Date.ago(60_000),
        completedAt: step.completedAt ?? Date.ago(30_000),
        durationMs: step.durationMs ?? 30_000,
        error: null,
    })),
};

/**
 * MOCK: the report-session entry that a conversation renders for a report session it spawned.
 *
 * The age is a WRITTEN label and not a live clock, thus the gallery paints one identical frame each
 * time that a reader opens it.
 */
export const mockReportSession = {
    title: "Differential expression report",
    activityLabel: "12m04s",
} as const;

/** MOCK: the lookups of one `run_script` call, more than the tool block lists, the last one in flight. */
export const mockScriptLookups: readonly NestedCallView[] = [
    { tool: "search_geo", label: "breast cancer RNA-seq", status: "ok", durationMs: 610 },
    { tool: "get_geo_series", label: "GSE183947", status: "ok", durationMs: 240 },
    { tool: "get_geo_series", label: "GSE162187", status: "ok", durationMs: 210 },
    { tool: "get_pubmed_articles", label: "34880123", status: "ok", durationMs: 380 },
    { tool: "get_pubmed_articles", label: "33951234", status: "error", durationMs: 95 },
    { tool: "get_pubmed_articles", label: "35012345", status: "ok", durationMs: 402 },
    { tool: "get_pubmed_articles", label: "36123456", status: "running" },
];

const mockFeedbackAnalogy: AnalogyView = {
    domain: "control_theory",
    title: "Gene circuit as a feedback loop",
    coverage: "available",
    mappings: [
        { source: "promoter", target: "controller" },
        { source: "repressor", target: "actuator" },
    ],
    solutions: [
        {
            title: "Model predictive control",
            relevance: "Plans the inducer dose over a horizon, thus it damps the noise of the induction.",
            sources: ["https://arxiv.org/abs/2103.04120", "https://github.com/do-mpc/do-mpc"],
        },
        {
            title: "Integral feedback for perfect adaptation",
            relevance: "Removes the steady-state error of the expression level.",
            sources: ["https://doi.org/10.1038/s41586-019-1321-1"],
        },
    ],
};

/** MOCK: the analogy report block views — a full report, a report that the search filled in part, and a failed report. */
export const mockAnalogyReports = {
    full: {
        kind: "report",
        problem: "Robust expression control under noisy induction",
        analogies: [
            mockFeedbackAnalogy,
            {
                domain: "logistics",
                title: "Inventory buffering",
                coverage: "available",
                mappings: [{ source: "mRNA pool", target: "stock" }],
                solutions: [
                    {
                        title: "Safety-stock policy",
                        relevance: "Sizes the buffer of the transcript pool.",
                        sources: ["https://arxiv.org/abs/1906.01234"],
                    },
                ],
            },
        ],
    },
    partial: {
        kind: "report",
        problem: "Robust expression control under noisy induction",
        analogies: [
            mockFeedbackAnalogy,
            {
                domain: "ecology",
                title: "Predator-prey dynamics",
                coverage: "search_failed",
                mappings: [],
                solutions: [],
            },
            {
                domain: "economics",
                title: "Price stabilization",
                coverage: "queried_no_data",
                mappings: [],
                solutions: [],
            },
            {
                domain: "logistics",
                title: "Inventory buffering",
                coverage: "not_loaded",
                mappings: [],
                solutions: [],
            },
        ],
    },
    failed: {
        kind: "failed",
        message: "The problem is empty or incoherent, thus the reasoner could not extract its objects.",
    },
} satisfies Record<string, AnalogyReportView>;

/** The calls of the chat agent that reach an agent instance: a start that works, an answer, and a message whose turn reported. */
export const mockAgentCalls: Part[] = [
    {
        type: "tool-call",
        toolCallId: "agent-call-1",
        toolName: "start_agent",
        detail: "planner: Plan a differential expression analysis of the cohort.",
        outcome: "backgrounded",
        backgroundState: "running",
        activity: "reads the data profile of the cohort",
    },
    {
        type: "tool-call",
        toolCallId: "agent-call-2",
        toolName: "send_to_agent",
        detail: "planner-1: Mouse.",
        outcome: "ok",
    },
    {
        type: "tool-call",
        toolCallId: "agent-call-3",
        toolName: "send_to_agent",
        detail: "analogy-1: Go deeper on the thermostat.",
        outcome: "backgrounded",
        backgroundState: "done",
    },
];

/**
 * The notifications from an agent instance that the transcript shows as quiet lines: an ask, and a report. A run agent
 * also sends its progress, an ask with the fallback and its time, and the report that ends its run.
 */
export const mockAgentNotices: Readonly<
    Record<"ask" | "report" | "runProgress" | "runAsk" | "runReport", { notification: { kind: string; itemId: string }; parts: Part[] }>
> = {
    ask: {
        notification: { kind: "agent.ask", itemId: "agent.ask:1" },
        parts: [{ type: "text", text: "planner asks\nWhich organism do the samples come from?" }],
    },
    report: {
        notification: { kind: "call.done", itemId: "call.done:1" },
        parts: [
            {
                type: "text",
                text: 'start_agent finished\n<from agent="planner-1" kind="report" generation="1">\n{"event":"plan_complete"}\n</from>',
            },
        ],
    },
    runProgress: {
        notification: { kind: "agent.progress", itemId: "agent.progress:run-1" },
        parts: [{ type: "text", text: "run-3f9a1c2e works\nThe normalization is done. The differential expression starts now." }],
    },
    runAsk: {
        notification: { kind: "agent.ask", itemId: "agent.ask:run-1" },
        parts: [
            {
                type: "text",
                text: "run-3f9a1c2e asks\nT1S3 finds two batch columns. Which one is the sequencing batch?\nIf nobody answers by 2026-12-02T14:00:00Z: use the column run_date.",
            },
        ],
    },
    runReport: {
        notification: { kind: "agent.report", itemId: "agent.report:run-1" },
        parts: [
            {
                type: "text",
                text: "run-3f9a1c2e reports\nThe synthesis is ready. Interferon response genes rise in the treated samples. The full synthesis is at runs/3f9a1c2e/synthesis.json.",
            },
        ],
    },
};

/** The agent instances of a thread, one in each state, and a run agent with the count of its steps. */
export const mockAgentInstances: Readonly<Record<AgentInstance["state"] | "run", AgentInstance>> = {
    working: {
        handle: "planner-1",
        kind: "planner",
        threadId: "planner-thread-1",
        state: "working",
        generation: 1,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
    },
    asking: {
        handle: "planner-2",
        kind: "planner",
        threadId: "planner-thread-2",
        state: "asking",
        generation: 1,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
    },
    idle: {
        handle: "analogy-1",
        kind: "analogy",
        threadId: "analogy-thread-1",
        state: "idle",
        generation: 2,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
    },
    run: {
        handle: "run-3f9a1c2e",
        kind: "run",
        threadId: "run-thread-1",
        state: "working",
        generation: 0,
        lastActiveAt: "2026-12-01T09:00:00.000Z",
        runId: "3f9a1c2e-7d2f-4b00-8c2b-3a5d9e0f1b22",
        steps: { ended: 3, total: 7 },
    },
};

/** The conversation of a planner that asked a question and got the answer. */
export const mockAgentViewEntries: readonly AgentViewEntry[] = [
    {
        kind: "message",
        id: "m1",
        title: "Message to planner-1",
        detail: "Plan a differential expression analysis of the cohort.",
    },
    { kind: "turn", id: "turn-1", state: "running" },
    { kind: "call", id: "t1", name: "inspect_data_profile", status: "ok", durationMs: 840 },
    {
        kind: "call",
        id: "t2",
        name: "read_file",
        detail: "/project/src-cohort/samples.tsv",
        status: "ok",
        durationMs: 31,
    },
    { kind: "message", id: "m2", title: "Answer to planner-1", detail: "Mouse." },
    { kind: "call", id: "t3", name: "submit", status: "running" },
];

/** The decisions of a run of the gallery: an ask, the fallback that applied when nobody answered, and a departure. */
export const mockRunDecisions: RunDecisionList = {
    decisions: [
        {
            seq: 1,
            runId: "3f9a1c2e",
            kind: "run_ask_fallback",
            stepId: "deseq2",
            actor: "run-agent",
            latitude: "adapt",
            detail: { question: "Which column is the batch?" },
            at: "2026-12-01T10:00:00.000Z",
        },
        {
            seq: 2,
            runId: "3f9a1c2e",
            kind: "fallback_applied",
            stepId: "deseq2",
            actor: "run-agent",
            latitude: "adapt",
            detail: { kind: "answer", text: "Use the column run_date." },
            at: "2026-12-02T10:00:00.000Z",
        },
        {
            seq: 3,
            runId: "3f9a1c2e",
            kind: "departure",
            stepId: "pathway",
            actor: "run-agent",
            latitude: "adapt",
            detail: { setting: "minimum gene set size", value: "10", reason: "The brief permits a smaller set for a small cohort." },
            at: "2026-12-02T11:00:00.000Z",
        },
    ],
};

const mockLocalFilesSource: SourceView = {
    id: "s1",
    kind: "local",
    name: "Local files",
    state: { kind: "ready" },
    itemCount: 5,
    stagedFiles: 1840,
    stagedBytes: 612 * 1000 ** 3,
    sizeAlert: true,
    copyWarning: "Staging will copy some files, because the sources folder cannot link them.",
    lastPassCounts: null,
    workPending: false,
};

/** The Local files of a project in the rail: a ready source with each item state, and a source in its first pass. */
export const mockLocalFiles: { ready: LocalFilesView; staging: LocalFilesView } = {
    ready: {
        source: mockLocalFilesSource,
        items: [
            {
                id: "i1",
                entry: "counts",
                path: "/data/trial/counts",
                isDir: true,
                standing: false,
                state: { kind: "ready", stagedFiles: 1838, stagedBytes: 612 * 1000 ** 3, skippedFiles: 4, refusedFiles: 0, uncopiedFiles: 0 },
            },
            {
                id: "i2",
                entry: "samples.csv",
                path: "/data/trial/samples.csv",
                isDir: false,
                standing: false,
                state: { kind: "ready", stagedFiles: 1, stagedBytes: 2048, skippedFiles: 0, refusedFiles: 0, uncopiedFiles: 0 },
            },
            { id: "i3", entry: "raw", path: "/Volumes/lab/raw", isDir: true, standing: false, state: { kind: "unreachable", reason: "absent" } },
            { id: "i4", entry: "keys", path: "/data/.secrets/keys", isDir: true, standing: false, state: { kind: "refused", rule: "dot_segment" } },
            { id: "i5", entry: "meta.tsv", path: "/data/trial/meta.tsv", isDir: false, standing: false, state: { kind: "new" } },
        ],
        total: 7,
    },
    staging: {
        source: { ...mockLocalFilesSource, state: { kind: "staging", done: 412, total: 1840 }, sizeAlert: false, copyWarning: null },
        items: [],
        total: 0,
    },
};

/** MOCK run methods and artifacts for the RunDetailPane exhibit. */
export const mockRunMethods: RunMethodsView = {
    steps: [
        {
            stepId: "fit-de-model",
            methods: {
                templates: [{ id: "deseq2", version: "1", label: "DESeq2 Wald", script: "tpl-deseq2.R" }],
                claims: [{ id: "R-0001@e7d0", title: "Use DESeq2 Wald or edgeR QL with 2 to 11 replicates" }],
                sources: [],
            },
        },
    ],
};

export const mockRunArtifacts: ArtifactList = {
    artifacts: [
        {
            path: "runs/mock-run-9a3f4c21/deseq2_results.csv",
            absolutePath: "/ws/runs/mock-run-9a3f4c21/deseq2_results.csv",
            size: 42100,
            fileType: "text/csv",
            kind: "table",
            language: "csv",
            dataset: null,
            role: "step_output",
            ownerKind: "run",
            runId: mockRunningRun.runId,
            stepId: "fit-de-model",
            threadId: null,
            createdAt: "2026-12-17T10:02:00.000Z",
            note: null,
            template: null,
            linkTarget: null,
            isResult: true,
        },
    ],
    total: 1,
    page: 0,
    perPage: 50,
    hasMore: false,
    results: 1,
    extensionCounts: [],
};

/** Inert `PlanDetailPane` options backed by gallery fixtures so interactive gallery keys never hit the server. */
export const mockPlanDetailOpts: PlanDetailOpts = {
    loadPlan: () => okAsync(mockPlanView),
    approvePlan: () => okAsync({ planId: "plan-8f21", runId: mockRunningRun.runId, started: true, message: null }),
    loadTemplate: () =>
        okAsync({
            id: "qc-pca",
            version: 1,
            ref: "custom/qc-pca@1",
            label: "QC PCA",
            description: "Sample QC",
            language: "R",
            realizes: [],
            packages: [],
            entrypoint: "qc.R",
            invalid: false,
            pinned: false,
            versions: [],
            directory: "/mock/tpl",
            gaps: [],
            body: "# TEMPLATE.md",
            files: ["qc.R"],
        }),
    loadTemplateFile: () => okAsync({ id: "qc-pca", version: 1, path: "qc.R", content: "pca <- prcomp(counts)", digest: "0f3a" }),
    renderTemplate: () =>
        okAsync({
            ok: true as const,
            ref: "custom/qc-pca@1",
            language: "R" as const,
            entrypoint: "qc.R",
            script: "pca <- prcomp(counts)",
            files: [{ path: "qc.R", content: "pca <- prcomp(counts)" }],
            slots: [{ name: "min_counts", value: 10, source: "plan", adaptable: false, lines: [1] }],
        }),
    notify: () => undefined,
};

/** Inert `RunDetailPane` options backed by gallery fixtures for both the design gallery and contrast tests. */
export const mockRunDetailOpts: RunDetailOpts = {
    loadRuns: () => okAsync({ runs: mockCortexRuns, total: mockCortexRuns.length, page: 1, perPage: 100, hasMore: false }),
    loadRun: () => okAsync(mockRunDetail),
    loadSynthesis: () => okAsync({ status: "skipped_no_summaries", reason: null, synthesis: null }),
    loadMethods: () => okAsync(mockRunMethods),
    loadDecisions: () => okAsync(mockRunDecisions),
    loadArtifacts: () => okAsync(mockRunArtifacts),
    streamRun: () => okAsync((async function* () {})()),
    cancelRun: () =>
        okAsync({
            runId: mockRunningRun.runId,
            workflowId: mockRunningRun.runId,
            outcome: "canceled",
            finalStatus: "canceled",
            converged: { steps: true, charge: true, mandate: true },
        }),
    retryRun: () => okAsync({ runId: "run-retried", retriedFromRunId: mockRunningRun.runId, planId: "plan-8f21" }),
    resumePaused: () => okAsync({ workId: mockRunningRun.runId, workflows: 1 }),
    holdPaused: () => okAsync({ workId: mockRunningRun.runId, workflows: 1 }),
    pausedOf: () => undefined,
    openAskOf: () => undefined,
    refreshPauses: () => Promise.resolve([]),
    openFile: () => undefined,
    notify: () => undefined,
};

/** A stored synthesis for a fictional run in the gallery. */
export const mockRunSynthesis: RunSynthesisPart = {
    type: "data-run-synthesis",
    id: "synthesis-mock-run",
    runId: mockRunDetail.runId,
    findings: [
        {
            stepId: "fit-de-model",
            title: "Treatment increased marker A",
            description: "Marker A doubled in the treated samples.",
            verdict: "supported",
            confidence: "high",
            confirmation: "The contrast passed the effect size threshold.",
            references: [{ pmid: "99999999", citation: "Example et al., 2024", concordance: "supports" }],
            files: [],
            deliverables: [],
        },
    ],
    limitations: ["The cohort had no independent replication."],
};

/** Run detail fixtures for the result of a synthesis read. The live exhibit shows pending findings. */
export const mockRunFindingsExhibits: readonly { label: string; loadSynthesis: RunDetailOpts["loadSynthesis"] }[] = [
    { label: "Findings with a source and citation", loadSynthesis: () => okAsync({ status: "produced", reason: null, synthesis: mockRunSynthesis }) },
    {
        label: "Loading",
        // The read never settles, so the exhibit stays in loading past the read deadline until the gallery closes.
        loadSynthesis: () => new ResultAsync<RunSynthesisView, ClientError>(new Promise(() => {})),
    },
    {
        label: "Empty result",
        loadSynthesis: () => okAsync({ status: "produced", reason: null, synthesis: { ...mockRunSynthesis, findings: [], limitations: [] } }),
    },
    {
        label: "Skipped synthesis",
        loadSynthesis: () => okAsync({ status: "skipped_blocker", reason: "The comparison group was absent.", synthesis: null }),
    },
    {
        label: "Failed synthesis",
        loadSynthesis: () => okAsync({ status: "failed", reason: "The synthesis did not complete.", synthesis: null }),
    },
    { label: "Read failure", loadSynthesis: () => okAsync({ status: "produced", reason: null, synthesis: null }) },
];
