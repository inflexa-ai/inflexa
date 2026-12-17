/**
 * generatePlan — a loop-driving tool: a focused agent loop that builds an
 * analysis plan (a DAG of steps).
 *
 * The dataset's facts are NOT an input. They are read here, server-side, from
 * the analysis's persisted data profile — the one durable record of what the
 * input data is — and projected into the planner's seed. The caller supplies
 * only what the profile cannot hold: the research question, facts the user
 * volunteered (`analystNotes`), prior run results, and plan constraints. A
 * caller-typed dataset summary would be a model re-transcribing a record the
 * database already holds, and it would lose fidelity at every hop.
 *
 * The tool drives an internal "planner" agent that gives its outcome through
 * two terminal tools. Only an accepted plan ends the run, and none writes:
 *
 *   - submit(plan)              → checks a candidate; an accepted plan ends the
 *                                 run, and a refusal gives structured issues
 *   - report(reason)            → no viable plan
 *
 * After the run, the tool selects the outcome from the recorded calls — the
 * last accepted plan, else the first blocker — and persists an accepted plan
 * under an id that a rerun of the call gives again.
 *
 * With the agent instances of the runtime, the planner is the `planner` instance
 * of the thread. A call sends a message to the instance, and the turn of the
 * instance runs as the background call of the call: it reads the history of the
 * instance, it can `ask` its parent, and its outcome is the report of the
 * `call.done` item. A message to an instance that asks is the answer of the ask.
 */

import type { ResolveWorkspaceRoot } from "../../workspace/paths.js";
import { createReadScriptTools } from "../script/file-tools.js";
import type { ScriptRuntime } from "../script/run-script.js";
import { createReadSurfaceTools, type ReadSurfaceDeps } from "../workspace/read-surface.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { textOf } from "../../lib/unknown-text.js";
import { createHash } from "node:crypto";

import { DBOS } from "@dbos-inc/dbos-sdk";

import { createPausableDeadline, type PausableDeadline } from "../../lib/pausable-deadline.js";
import { ok, type Result } from "neverthrow";

import { beginInstanceTurn, MAX_LATE_ROUNDS, type AgentInstances } from "../../agents/instances.js";
import { agentReportSummary } from "../../inbox/agent-kinds.js";
import type { AgentRole } from "../agents.js";
import { readInstance } from "../../state/agent-instances.js";
import type { Pool } from "pg";
import { z } from "zod";

import { formatAgentCatalog, plannerCatalogOf, type PlannerAgentMeta } from "../../agents/sandbox-catalog.js";
import {
    attachesKnowledge,
    catalogOf,
    requiredRoleSetup,
    resolveOwned,
    type AgentEquipment,
    type CatalogServices,
    type OwnedCatalog,
} from "../../catalog/equip.js";
import { ownerOf } from "../../catalog/owner.js";
import type { TemplateCatalog } from "../../catalog/templates.js";
import { createSkillTools } from "../sandbox/skills.js";
import { composeSystemPrompt } from "../../agents/system-prompt.js";
import { DEFAULT_SALVAGE_REQUESTS, runWithSalvage, type LoopStep, type SalvagedResult } from "../../loop/run-loop.js";
import type { SubAgentRegistrar } from "../../loop/sub-agent.js";
import type { ToolOutputStore } from "../../loop/tool-output.js";
import type { AgentDefinition, LoopMessage } from "../../loop/types.js";
import { forSubAgent, scopeResource } from "../../auth/types.js";
import { effectiveDeadlineMs, type ChatProvider } from "../../providers/types.js";
import { DEFAULT_CALL_GUARD, type CallGuardPolicy } from "../../loop/call-policy.js";
import type { UsageRecorder } from "../../billing/usage-recorder.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { defineTool, withToolCallRecord, type Tool, type ToolError, type WithToolCallRecord } from "../define-tool.js";
import { createReadPlanTool } from "../workspace/read-plan.js";
import { createReadToolOutputTool } from "../read-tool-output.js";
import type { EnvironmentStorePaths } from "../../config/environment-stores.js";
import { censusResolver, createListAvailablePackagesTool, readInventorySections } from "../sandbox/list-available-packages.js";
import { formatQuery, parseQuery, type PackageQuery, type QueryResolution } from "../../sandbox/package-identity.js";
import { createListAvailableRefsTool } from "../sandbox/list-available-refs.js";
import { blockerOf, createReportBlockerToolFor, REPORT_TOOL_ID } from "../sandbox/report-blocker.js";
import { createKnowledgeTools, type KnowledgeClient, type KnowledgeRecommendAnswer, type SkeletonStep } from "../knowledge/index.js";
import { buildTemplateDiscovery, pinCustomTemplates, validateCustomTemplates } from "./custom-templates.js";

import {
    DATA_PROFILE_ORIENTATION_MAX_CHARS,
    MAX_PROJECTED_INDEX_ROOTS,
    buildDataProfileOrientation,
    buildIndexRootProfilesOrientation,
} from "../../app/data-profile-orientation.js";
import { readSessionProfiles, type ProfiledIndexRoot, type SessionProfiles } from "../../app/session-profiles.js";
import { DEFAULT_SANDBOX_MAX_STEPS } from "../../config/resource-limits.js";
import { plannerSystemPrompt } from "../../prompts/planner.js";
import { hydratePlanSteps, PlannerPlanSchema, type GeneratePlanOutput, type PlannerPlan, type PlanningAgentOutput } from "../../schemas/plan-schemas.js";
import { claimTitlesOf, planOutline } from "../../schemas/plan-view.js";
import { ClaimViewSchema, RunnerBriefSchema, type ClaimView, AnalysisPlanSchema } from "../../schemas/workflow-state.js";
import { validatePlan } from "../../schemas/validate-plan.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { LogFields, Logger } from "../../lib/logger.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { decodeObjectString, hintForZodIssue } from "../../lib/zod-issues.js";
import { loadPlan, upsertPlan, type DataProfileResult, type DataProfileStatus } from "../../state/index.js";

// ── Tool-level config ──────────────────────────────────────────────

/** Sub-agent identity for the planner — provenance only. */
const PLANNER_AGENT_ID = "planner";

/**
 * Budget for the planner's internal loop: the research phase, one draft/submit
 * attempt, correction retries, and headroom.
 *
 * The number is deliberately far above what a plan costs. A well-grounded plan
 * still costs two or three calls, because the prompt gates the research phase on
 * what the seed does not already answer. What the ceiling must never do is stop
 * a planner that is searching correctly. A capped run gets the salvage request
 * and submits the plan that it had, not the plan that it was building. Thus the
 * wall-clock guard, not this number, is what bounds the worst case.
 */
const PLANNER_MAX_ITERATIONS = 300;

/** Wall-clock guard for a single plan-generation invocation. */
const PLAN_TIMEOUT_MS = 1_800_000;

/**
 * The refusals of the call guard that end the search phase of one plan. A
 * planner that the guard refused this many times is not searching, it is
 * looping, and the salvage request lets it submit the plan it has. Six
 * is above any count a frontier planner reached in the Phase 0 campaign
 * (zero) and far below the hundred-plus refused calls of a looping run.
 */
const PLANNER_REFUSAL_LIMIT = 6;

// ── Diagnostic bounds ───────────────────────────────────────────────
//
// This tool writes no ledger row before its persist and owns no durable stream,
// so its log records are the ONLY account of an invocation that
// survives the turn. That makes them worth spending detail on — and makes every
// one of them a place an unbounded model-authored string could reach a log file.
// Each bound below is what keeps a record readable and a sink affordable when the
// planner is behaving at its worst, which is exactly when the record gets read.

/** Issues kept per rejection record. A plan bounces on a handful of distinct faults; the tail repeats. */
const MAX_LOGGED_ISSUES = 8;
/** Per-issue message budget — enough to identify the fault, not to reproduce the plan. */
const MAX_LOGGED_ISSUE_CHARS = 240;
/** Rejections kept on the finish record. Enough to show whether the planner converged or thrashed. */
const MAX_LOGGED_REJECTIONS = 6;
/** Excerpt of the planner's last words — the one artifact that explains a run ending on prose. */
const MAX_LOGGED_PROSE_CHARS = 800;
/** Tool-call trace length. A long research phase passes it, and `toolCallsTruncated` marks the record when it does. */
const MAX_LOGGED_TOOL_CALLS = 48;

/** Trim to `max`, marking the cut so a truncated value never reads as a complete one. */
function bounded(value: string, max: number): string {
    return value.length <= max ? value : `${value.slice(0, max)}…[+${value.length - max} chars]`;
}

/**
 * Record key under which free-form MODEL-authored text rides — never a structural
 * field, only prose a language model wrote.
 *
 * The segregation exists because these two things need different handling and are
 * otherwise indistinguishable in a flat record. A planner's own words routinely
 * quote the analysis: "atopic dermatitis skin biopsies; sample S7 is a QC outlier"
 * is a real example. That is the user's data. It belongs in a local diagnostic
 * file, where the user already holds it — and an embedder shipping records off the
 * machine needs one rule to keep it there, not a list of field names that goes
 * stale the moment a new field is added.
 *
 * The harness cannot enforce that rule: it does not own the sink. It owns the
 * declaration, so a host has something to act on. The cli drops this key at its
 * OTLP export boundary (`cli/src/lib/otel.ts`) while keeping it in the log file.
 *
 * Redaction at the logger root was the alternative and is wrong here: it applies
 * to every stream, so it would blank the field in the local file too — deleting
 * the one artifact that explains a planner which stopped on prose.
 */
const MODEL_AUTHORED_KEY = "modelAuthored";

/** Nest model-authored prose under {@link MODEL_AUTHORED_KEY}, or contribute nothing when there is none. */
function modelAuthored(fields: Record<string, string | undefined>): LogFields {
    const present = Object.entries(fields).reduce<[string, string][]>((kept, entry) => {
        const value = entry[1];
        if (value !== undefined && value.length > 0) kept.push([entry[0], value]);
        return kept;
    }, []);
    return present.length === 0 ? {} : { [MODEL_AUTHORED_KEY]: Object.fromEntries(present) };
}

/**
 * One `submit` rejection, in the shape a log query wants.
 *
 * `codes` separates the two failure families that call for different fixes: a
 * `schema` count means the planner cannot produce the declared shape, a `semantic`
 * count means it produces valid JSON describing an impossible DAG. `paths` is what
 * makes repeated rejections comparable at a glance — identical paths across
 * attempts is a planner stuck, moving paths is a planner making progress and
 * merely running out of budget.
 */
type RejectionRecord = {
    readonly attempt: number;
    readonly issueCount: number;
    readonly codes: { readonly schema: number; readonly semantic: number };
    readonly paths: readonly string[];
    readonly messages: readonly string[];
};

function toRejectionRecord(attempt: number, issues: readonly ValidationIssue[]): RejectionRecord {
    const kept = issues.slice(0, MAX_LOGGED_ISSUES);
    return {
        attempt,
        issueCount: issues.length,
        codes: {
            schema: issues.filter((i) => i.code === "schema").length,
            semantic: issues.filter((i) => i.code === "semantic").length,
        },
        paths: kept.map((i) => i.path),
        messages: kept.map((i) => bounded(i.message, MAX_LOGGED_ISSUE_CHARS)),
    };
}

/**
 * What the planner did over one invocation, read from its recorded calls.
 *
 * The failure this exists for is invisible from the outcome alone: `submit`
 * does not end the run, so a planner can spend its entire budget on submit →
 * reject → fix → reject and end with no accepted plan. That reads as "the
 * planner never called a terminal tool" — the same ending as a planner that
 * stopped on prose after one turn, and the opposite problem.
 */
type PlannerTrace = {
    readonly submitAttempts: number;
    /**
     * True count of rejected attempts — NOT `rejections.length`, which stops at
     * {@link MAX_LOGGED_REJECTIONS}. A record reporting 16 attempts and 6 rejections
     * says ten of them were accepted, which is the opposite of what happened.
     */
    readonly rejectedAttempts: number;
    /** The first {@link MAX_LOGGED_REJECTIONS} rejections, in full. */
    readonly rejections: readonly RejectionRecord[];
};

function traceOf(steps: readonly LoopStep[]): PlannerTrace {
    let submitAttempts = 0;
    let rejectedAttempts = 0;
    const rejections: RejectionRecord[] = [];
    for (const step of steps) {
        for (const call of step.calls) {
            if (!SUBMIT_TOOL_IDS.has(call.toolName) || call.output === undefined) continue;
            submitAttempts += 1;
            const issues = submitIssuesOf(call.output);
            if (issues === undefined) continue;
            rejectedAttempts += 1;
            if (rejections.length < MAX_LOGGED_REJECTIONS) rejections.push(toRejectionRecord(submitAttempts, issues));
        }
    }
    return { submitAttempts, rejectedAttempts, rejections };
}

// ── Prompt / catalog ────────────────────────────────────────────────

/** The planner system prompt: the body of the active planner, then the enabled executors when the plan is made. */
export function plannerInstructions(setup: Pick<PlannerSetup, "prompt" | "catalog">): string {
    return plannerSystemPrompt(setup.prompt, formatAgentCatalog(setup.catalog));
}

/** What the planner of one invocation reads from the agent catalog: its prompt body, the executors it can assign, and its own equipment. */
export type PlannerSetup = {
    readonly prompt: string;
    readonly catalog: readonly PlannerAgentMeta[];
    readonly equipment: AgentEquipment;
    readonly templateSection?: string;
    readonly findTemplateTool?: Tool;
    /** The custom templates of the analysis: the planner validates and pins the references of a plan in them. */
    readonly templates?: TemplateCatalog;
};

/** The planner setup from the catalog now. A new executor, connector, skill, template, or planner reaches the next plan. */
export async function plannerSetupOf(services: CatalogServices, owned: OwnedCatalog): Promise<PlannerSetup> {
    const resolved = await resolveOwned(owned);
    const [{ agent, equipment }, discovery] = await Promise.all([
        requiredRoleSetup(services, owned, resolved, "planner"),
        buildTemplateDiscovery(owned.catalog.templates),
    ]);
    return {
        prompt: agent.prompt,
        catalog: plannerCatalogOf(resolved),
        equipment,
        templateSection: discovery.promptSection,
        findTemplateTool: discovery.tool,
        templates: owned.catalog.templates,
    };
}

// ── Shared types ────────────────────────────────────────────────────

/** The outcome of an invocation: the selection from the recorded calls, then the persist of a plan. */
type PlannerOutcome =
    | { kind: "plan_submitted"; planId: string; plan: PlannerPlan; claims: readonly ClaimView[] }
    | { kind: "blocker"; reason: string }
    | { kind: "persist_error"; message: string };

type PersistContext = {
    analysisId: string;
    parentPlanId: string | null;
    /** The request of the call, which the stored plan carries to the briefing of each step. */
    request: string;
    /** The id of the call that runs the planner: a rerun of the call gives it again, thus the persist gives one plan. */
    invocationId: string;
};

type ValidationIssue = {
    path: string;
    code: "schema" | "semantic";
    message: string;
    hint?: string;
};

/** The refusal of a plan that follows a `knowledge_recommend` answer with no `knowledge_check` of the draft. */
const UNCHECKED_ISSUE: ValidationIssue = {
    path: "plan",
    code: "semantic",
    message:
        "No knowledge_check reviewed this draft. Call knowledge_check with the situation of the recommend answer and the drafted method steps, then submit again.",
};

const ValidationIssueSchema = z.object({ path: z.string(), code: z.enum(["schema", "semantic"]), message: z.string(), hint: z.string().optional() });

/** The call record of an accepted submission: the plan as the harness saves it. The model does not read the record. */
const AcceptedPlanRecordSchema = z.object({ plan: PlannerPlanSchema });

type SubmitPlanOutput =
    | { accepted: false; issues: ValidationIssue[] }
    | WithToolCallRecord<{ accepted: true; steps: number }, z.infer<typeof AcceptedPlanRecordSchema>>;

/** The value of a submission. An accepted value that a checkpoint of an older version holds carries the plan. */
const SubmitPlanOutputSchema = z.discriminatedUnion("accepted", [
    z.object({ accepted: z.literal(false), issues: z.array(ValidationIssueSchema) }),
    z.object({ accepted: z.literal(true), plan: PlannerPlanSchema.optional() }),
]);

const SUBMIT_PLAN_TOOL_ID = "submit";

/** The id of the submit of a planner that started before the rename. A replay of its run selects the plan of that call. */
const LEGACY_SUBMIT_PLAN_TOOL_ID = "submit_plan";
const SUBMIT_TOOL_IDS: ReadonlySet<string> = new Set([SUBMIT_PLAN_TOOL_ID, LEGACY_SUBMIT_PLAN_TOOL_ID]);

/** The clarification tool of the planner before `ask`. Only a replay of an older call reads it. */
const LEGACY_CLARIFICATION_TOOL_ID = "request_clarification";
const LegacyClarificationSchema = z.object({ kind: z.literal("clarification"), question: z.string() });

/** The issues of a refused submission, or `undefined` for an accepted one and for an output that is no submission. */
function submitIssuesOf(output: NonNullable<LoopStep["calls"][number]["output"]>): readonly ValidationIssue[] | undefined {
    if (output.outcome === "error") return [{ path: "plan", code: "schema", message: output.text }];
    if (output.outcome !== "ok") return undefined;
    const parsed = SubmitPlanOutputSchema.safeParse(output.value);
    return parsed.success && !parsed.data.accepted ? parsed.data.issues : undefined;
}

/**
 * The plan of an accepted submission, or `undefined` for each other output.
 * The record holds the plan. The value is the source of a result that a
 * checkpoint of an older version holds with no record.
 */
function acceptedPlanOf(output: Extract<NonNullable<LoopStep["calls"][number]["output"]>, { outcome: "ok" }>): PlannerPlan | undefined {
    const record = AcceptedPlanRecordSchema.safeParse(output.record);
    if (record.success) return record.data.plan;
    const parsed = SubmitPlanOutputSchema.safeParse(output.value);
    return parsed.success && parsed.data.accepted ? parsed.data.plan : undefined;
}

/** True when the last request of a run ended with an accepted plan. The plan is the outcome, thus the run has no more work. */
function endsWithAcceptedPlan(steps: readonly LoopStep[]): boolean {
    const last = steps.at(-1);
    if (last === undefined) return false;
    return last.calls.some((call) => SUBMIT_TOOL_IDS.has(call.toolName) && call.output?.outcome === "ok" && acceptedPlanOf(call.output) !== undefined);
}

/**
 * The outcome of a run, selected from its recorded calls: the last accepted
 * plan, else the first blocker.
 */
export function selectedOutcomeOf(steps: readonly LoopStep[]): { kind: "plan"; plan: PlannerPlan } | Extract<PlannerOutcome, { kind: "blocker" }> | null {
    let plan: PlannerPlan | undefined;
    let question: string | undefined;
    for (const step of steps) {
        for (const call of step.calls) {
            if (call.output?.outcome !== "ok") continue;
            if (SUBMIT_TOOL_IDS.has(call.toolName)) plan = acceptedPlanOf(call.output) ?? plan;
            // A planner that ran before `ask` recorded its question with this tool, and its replay reads the record.
            if (call.toolName === LEGACY_CLARIFICATION_TOOL_ID) question = LegacyClarificationSchema.safeParse(call.output.value).data?.question ?? question;
        }
    }
    if (plan !== undefined) return { kind: "plan", plan };
    if (question !== undefined) return { kind: "blocker", reason: `The planner needs an answer before it can plan: ${question}` };
    const blocker = blockerOf(steps);
    return blocker === null ? null : { kind: "blocker", reason: blocker.reason };
}

// ── Prior plan serialization (iteration context) ───────────────────

/**
 * Format a loaded prior plan as a markdown block the planner can read —
 * narrative + one line per step. Used only when `parentPlanId` is set.
 */
export function formatPriorPlan(parentPlanId: string, plan: unknown): string | null {
    const parsed = AnalysisPlanSchema.safeParse(plan);
    if (!parsed.success) return null;
    const p = parsed.data;

    const stepLines = p.steps.map((s) => {
        const deps = s.depends_on.length ? ` [deps: ${s.depends_on.join(", ")}]` : "";
        const agent = s.agent ? ` (${s.agent})` : "";
        return `- **${s.id}**${agent}: ${s.name} — ${s.question}${deps}`;
    });

    return [
        `## Prior Plan (${parentPlanId} — being iterated)`,
        "",
        ...(p.analytical_narrative ? [`**Analytical narrative:** ${p.analytical_narrative}`, ""] : []),
        "**Steps:**",
        ...stepLines,
        "",
        "The user is revising this plan, not asking for a new one. The changes are in `## User Constraints`. " +
            "Each step keeps its id, its agent, and its order, also a step that the user asked to change: apply the change to that step. " +
            "Thus `depends_on` and the stored artifacts survive. Give a new id to new work only.",
    ].join("\n");
}

// ── Data context (server-derived, never model-authored) ────────────

/**
 * What the planner actually holds about the dataset.
 *
 * Every lifecycle state is a variant because every one of them is ordinary: an
 * analysis can be planned before it has been profiled, while profiling is in
 * flight, after an attempt failed, and against a profile whose input files have
 * since changed. None of those is an error, and none of them may stop a plan
 * being produced — a planner told which state it is in can plan accordingly; a
 * planner told nothing plans on facts it cannot know are rotten.
 */
export type DataGrounding =
    /** The profiles of the index roots of the view, when an index root holds one. Each index root carries its own qualification. */
    | { kind: "index_roots"; indexRoots: readonly ProfiledIndexRoot[] }
    | { kind: "ready"; result: DataProfileResult }
    /** A profile IS available, but may not describe the analysis's current inputs. */
    | { kind: "provisional"; result: DataProfileResult; reasons: readonly string[] }
    /** Profiling is in flight and no earlier profile exists. */
    | { kind: "pending" }
    /** Profiling failed and no earlier profile exists. */
    | { kind: "failed"; error: string | null }
    /** Never profiled, cleared, or nothing to profile. */
    | { kind: "absent" };

/**
 * Read the profile ledger row into a grounding variant.
 *
 * A profile is re-invoked by the embedder when the input set changes, never derived
 * as stale on read, so the only qualification this can raise is one the ledger row
 * states outright: an attempt that superseded this result is running, or failed.
 */
function classifyGrounding(status: DataProfileStatus | null): DataGrounding {
    // `loadDataProfileStatus` collapses "no analysis row" and "profile cleared"
    // into one null, deliberately — both mean "no profile" to a consumer.
    if (!status) return { kind: "absent" };

    const result = status.result;
    if (!result) {
        if (status.status === "failed") return { kind: "failed", error: status.error };
        // `completed` with no result is the empty-manifest path: there were no
        // input files to profile. "Nothing is known about the data" is the honest
        // reading of that, not a failure.
        if (status.status === "completed") return { kind: "absent" };
        return { kind: "pending" };
    }

    // A result outlives the attempt that superseded it: `tryRerun` / `tryRetry`
    // preserve `data_profile_result` on purpose, so a non-`completed` status
    // carrying a result means what is on the row is the PREVIOUS profile.
    const reasons: string[] = [];
    if (status.status === "pending" || status.status === "running") {
        reasons.push("a re-profile is in progress — this is the previous profile");
    }
    if (status.status === "failed") {
        reasons.push(`the most recent profiling attempt failed (${status.error ?? "no reason recorded"}) — this is the previous profile`);
    }

    return reasons.length > 0 ? { kind: "provisional", result, reasons } : { kind: "ready", result };
}

/** The grounding of the profiles that the session reads. A failed read is no profile. */
function groundingOf(profiles: SessionProfiles | null): DataGrounding {
    if (profiles === null) return { kind: "absent" };
    if (profiles.kind === "analysis") return classifyGrounding(profiles.status);
    return profiles.indexRoots.some((indexRoot) => indexRoot.hasResult) ? { kind: "index_roots", indexRoots: profiles.indexRoots } : { kind: "absent" };
}

/** What a seed says when it has no dataset facts to give the planner. */
const NO_FACTS_GUIDANCE =
    "Plan from the research question alone, do not invent dataset specifics, and call " + "`ask` if a specific fact about the data is essential to the plan.";

/**
 * Render the seed's `## Data Context` from the grounding.
 *
 * The facts come from `buildDataProfileOrientation` — the same bounded projector
 * the sandbox step seed uses, so a step and the plan that produced it are oriented
 * by identical text. It is not re-derived here, and the planner cannot reach past
 * it: the planner has no `inspect_data_profile` tool, so what this section does not
 * say is simply not known to it.
 *
 * An absent profile renders NOTHING — no heading, no apology. Planning without
 * dataset facts is worse-grounded but entirely possible, and a section announcing
 * its own emptiness is an invitation to fill it. Every other state renders,
 * including the two that carry no facts either: a planner told that its record is
 * still being built, or that its facts may have moved, can act on that; one handed
 * stale facts silently cannot.
 *
 * Pure — the same grounding renders the same string.
 */
export function renderDataContext(grounding: DataGrounding, analysisId: string): string {
    switch (grounding.kind) {
        case "absent":
            return "";

        case "index_roots":
            return [
                "## Data Context",
                "",
                "From the persisted data profiles of the index roots of the project — the authoritative record of what the " +
                    "input data is, derived by profiling the files themselves. Nobody typed it; ground your plan in it. " +
                    "An index root marked PROVISIONAL may not describe its current files: plan on it, but keep the plan robust to any fact of it having moved.",
                "",
                buildIndexRootProfilesOrientation(grounding.indexRoots, DATA_PROFILE_ORIENTATION_MAX_CHARS) ?? "",
            ].join("\n");

        case "pending":
            return ["## Data Context", "", `This analysis is still being profiled — no dataset facts are available yet. ${NO_FACTS_GUIDANCE}`].join("\n");

        case "failed":
            return [
                "## Data Context",
                "",
                `Data profiling failed (${grounding.error ?? "no reason recorded"}) and no earlier profile exists, ` +
                    `so no dataset facts are available. ${NO_FACTS_GUIDANCE}`,
            ].join("\n");

        case "ready":
        case "provisional": {
            const lines = [
                "## Data Context",
                "",
                "From this analysis's persisted data profile — the authoritative record of what the input data " +
                    "is, derived by profiling the files themselves. Nobody typed it; ground your plan in it.",
                "",
                buildDataProfileOrientation(grounding.result, analysisId, DATA_PROFILE_ORIENTATION_MAX_CHARS),
            ];
            if (grounding.kind === "provisional") {
                lines.push(
                    "",
                    `PROVISIONAL — this profile may not describe the analysis's current inputs: ${grounding.reasons.join("; ")}. ` +
                        "Plan on it, but keep the plan robust to any fact above having moved.",
                );
            }
            return lines.join("\n");
        }
    }
}

// ── Persistence ─────────────────────────────────────────────────────

/** The id of the plan of one call. A rerun of the call gives the same id, thus the upsert keeps one plan. */
function planIdFor(ctx: PersistContext): string {
    return `pln-${createHash("sha256").update(`${ctx.analysisId}:${ctx.invocationId}`).digest("hex").slice(0, 8)}`;
}

/**
 * Persist a validated plan. Returns the planId, or an outcome-ready error
 * with a sanitized message — DB-shape errors never leak to the planner.
 *
 * The sanitization is for the model, not for the operator: "plan could not be
 * saved, please try again" is all the planner may see, and it is useless to
 * whoever has to fix the cause. The record here is the only place the real
 * failure survives, so it is written before the message is flattened.
 */
async function persistPlan(
    plan: PlannerPlan,
    claims: readonly ClaimView[],
    ctx: PersistContext,
    pool: Pool,
    logger: Logger,
): Promise<{ ok: true; planId: string } | { ok: false; message: string }> {
    try {
        const planId = planIdFor(ctx);
        unwrapOrThrow(
            await upsertPlan(pool, {
                planId,
                analysisId: ctx.analysisId,
                plan: { ...hydratePlanSteps(plan), request: ctx.request, claims: claims.length > 0 ? claims : undefined },
                parentPlanId: ctx.parentPlanId,
            }),
        );
        return { ok: true, planId };
    } catch (err) {
        const raw = errorMessageOf(err) ?? textOf(err);
        const lower = raw.toLowerCase();
        const isParentValidation = lower.startsWith("parent plan ") && (lower.endsWith("not found") || lower.endsWith("belongs to a different analysis"));
        logger.error("plan persistence failed", {
            parentPlanId: ctx.parentPlanId,
            stepCount: plan.steps.length,
            classified: isParentValidation ? "invalid_parent_plan" : "write_failed",
            ...logger.errorFields(err),
        });
        return {
            ok: false,
            message: isParentValidation ? "parentPlanId is not a valid plan for this analysis" : "plan could not be saved, please try again",
        };
    }
}

// ── Validation ──────────────────────────────────────────────────────

function zodIssuesToValidationIssues(error: z.ZodError, input: unknown, rootPath = "plan"): ValidationIssue[] {
    return error.issues.map((i) => ({
        path: [rootPath, ...i.path.map((p) => String(p))].join("."),
        code: "schema" as const,
        message: i.message,
        hint: hintForZodIssue(i, input),
    }));
}

/**
 * The last `knowledge_recommend` answer of one invocation: the skeleton steps
 * by step id, every claim id the answer returned, from the steps, their
 * alternatives, their disputed rules, the claim views, and the flags, the
 * view of each claim by its id, and the snapshot digest the answer came from.
 */
type RecommendMemory = {
    readonly steps: Map<string, SkeletonStep>;
    readonly claims: Set<string>;
    /** The view of each claim of the answer that parses, by claim id, with the digest of the answer. */
    readonly views: Map<string, ClaimView>;
    /** The digest of the last answer; `undefined` before the first. */
    digest?: string;
    /** A `knowledge_check` answered after the last recommend answer. */
    checked?: boolean;
};

function rememberAnswer(memory: RecommendMemory, answer: KnowledgeRecommendAnswer): void {
    memory.steps.clear();
    memory.claims.clear();
    memory.views.clear();
    memory.digest = answer.snapshot.digest;
    memory.checked = false;
    for (const step of answer.plan_skeleton) {
        memory.steps.set(step.id, step);
        for (const claim of step.grounding.claims) memory.claims.add(claim);
        for (const alternative of step.alternatives) for (const rule of alternative.rules) memory.claims.add(rule);
        if (step.disputed !== undefined) memory.claims.add(step.disputed.rule);
    }
    for (const claim of answer.claims) {
        memory.claims.add(claim.id);
        // The parse keeps the fields of a view and drops the rest of the loose service object.
        const view = ClaimViewSchema.safeParse({ ...claim, snapshot: answer.snapshot.digest });
        if (view.success) memory.views.set(claim.id, view.data);
    }
    for (const flag of answer.flags) memory.claims.add(flag.rule);
}

/**
 * The view of each claim that a step of the plan cites, in the order of the
 * steps, one per claim id. A step cites the release of its own snapshot, thus
 * only a step whose digest is the digest of the answer takes a view from it.
 * A claim the answer holds no view of stays an id on its step.
 */
function claimViewsOf(plan: PlannerPlan, memory: RecommendMemory): ClaimView[] {
    const views = new Map<string, ClaimView>();
    for (const step of plan.steps) {
        const grounding = step.grounding;
        if (grounding === undefined || grounding.snapshot !== memory.digest) continue;
        for (const claim of grounding.claims) {
            const view = memory.views.get(claim);
            if (view !== undefined && !views.has(claim)) views.set(claim, view);
        }
    }
    return [...views.values()];
}

/** The rule of a claim id: `R-0001` of `R-0001@e7d0`. */
function ruleOf(claim: string): string {
    return claim.split("@")[0] ?? claim;
}

/** One claim id per rule of the answer. A rule with two ids in one answer cannot be repaired, and it is absent. */
function claimsByRule(claims: ReadonlySet<string>): ReadonlyMap<string, string> {
    const byRule = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const claim of claims) {
        const rule = ruleOf(claim);
        if (byRule.has(rule)) ambiguous.add(rule);
        else byRule.set(rule, claim);
    }
    for (const rule of ambiguous) byRule.delete(rule);
    return byRule;
}

/** A claim id the model repaired on one step: the id it wrote and the id of the answer. */
type RepairedClaim = {
    readonly step: string;
    readonly from: string;
    readonly to: string;
};

/** True when a candidate step gives no settings: the field is absent, or it is an empty list. Any other value goes to the validation. */
function givesNoSettings(settings: unknown): boolean {
    return settings === undefined || (isUnknownArray(settings) && settings.length === 0);
}

/** The skeleton step with settings that renders a template, when the answer holds one. */
function skeletonStepOfTemplate(memory: RecommendMemory, template: string): SkeletonStep | undefined {
    return [...memory.steps.values()].find((step) => step.grounding.template === template && step.grounding.settings.length > 0);
}

/**
 * Restore the grounding fields the host owns on each candidate step, from the
 * last answer. A model copies the skeleton into the plan, and it drops the
 * template field at times, or it miscopies the 64-character digest or the
 * hash of a claim id, while it keeps the claims and the settings.
 *
 * On a step that copies a skeleton step, by step id, the host stamps the
 * snapshot digest of the answer and restores a dropped template: the digest
 * is what pins the step to the snapshot, and the template is what the host
 * binds the contract to. The host also writes the settings of the skeleton
 * step on a step that gives none: the settings are a copy of the answer, and
 * a model that types them again spends a large part of its output on them.
 * Settings that the model wrote stay as they are. A step under another id
 * that renders the template of a skeleton step and gives no settings is an
 * issue that rejects the plan. A step whose snapshot is `none` states that it does
 * not use the answer, and it stays as it is. A step whose status is
 * `ungrounded` states a departure from the answer: the digest is stamped,
 * and no template is restored, because the template realizes the method the
 * step left.
 *
 * On every step, a claim id the answer did not return is repaired when the
 * answer holds one claim of the same rule: one snapshot holds one version of
 * a rule, thus the rule names the claim. A claim of a rule the answer does
 * not hold is an issue that rejects the plan, so the model cites a claim of
 * the answer or removes it.
 *
 * A step the skeleton does not hold, for example a robustness step the model
 * adds under its own id, gets the digest stamped too when one of its claims
 * is a claim of the answer: the claim vouches that the step consulted the
 * answer, and the digest it typed is as prone to a miscopy as any other. A
 * step with no claim of the answer stays as the model wrote it, because
 * nothing of the answer vouches for it. Returns the stamped steps, the
 * restored steps, the steps with filled settings, the repaired claims, and the issues beside the new
 * candidate. A candidate that is not a plan-shaped object, or a plan with no
 * answer, comes back as it is.
 */
function restoreSkeletonGrounding(
    candidate: unknown,
    memory: RecommendMemory,
): {
    readonly candidate: unknown;
    readonly stamped: readonly string[];
    readonly restored: readonly string[];
    readonly filled: readonly string[];
    readonly repaired: readonly RepairedClaim[];
    readonly unknown: readonly ValidationIssue[];
} {
    const decoded = decodeObjectString(candidate);
    const decodedRecord = parseUnknownRecord(decoded);
    const decodedSteps = decodedRecord?.steps;
    if (!isUnknownArray(decodedSteps)) {
        return { candidate: decoded, stamped: [], restored: [], filled: [], repaired: [], unknown: [] };
    }
    const byRule = claimsByRule(memory.claims);
    const stamped: string[] = [];
    const restored: string[] = [];
    const filled: string[] = [];
    const repaired: RepairedClaim[] = [];
    const unknown: ValidationIssue[] = [];
    const steps = decodedSteps.map((step, index) => {
        const fields = parseUnknownRecord(step);
        if (fields === undefined) return step;
        const { id, grounding, kind, template } = fields;
        const current = parseUnknownRecord(grounding);
        const label = typeof id === "string" ? id : String(index);
        const existingTemplate = typeof template === "string" ? template : typeof current?.template === "string" ? current.template : undefined;
        let nextTemplate = existingTemplate;
        let next = current;
        const source = memory.steps.size > 0 && typeof id === "string" ? memory.steps.get(id) : undefined;
        if (current !== undefined && next !== undefined) {
            if (source !== undefined && current.snapshot !== "none") {
                if (next.snapshot !== source.grounding.snapshot) {
                    stamped.push(label);
                    next = { ...next, snapshot: source.grounding.snapshot };
                }
                const skeletonTemplate = source.template ?? source.grounding.template;
                // A step that the model made open writes its own scripts, thus its template is not restored.
                if (kind !== "open" && nextTemplate === undefined && skeletonTemplate !== undefined && current.status !== "ungrounded") {
                    restored.push(label);
                    nextTemplate = skeletonTemplate;
                    next = { ...next, template: skeletonTemplate };
                }
                // The settings of a skeleton step are a copy of the answer, thus the model leaves them out and the host writes them.
                if (givesNoSettings(next.settings) && source.grounding.settings.length > 0 && current.status !== "ungrounded") {
                    filled.push(label);
                    next = { ...next, settings: source.grounding.settings };
                }
            }
            if (memory.steps.size > 0 && isUnknownArray(current.claims)) {
                let changed: boolean | undefined;
                const claims = current.claims.map((claim, position) => {
                    if (typeof claim !== "string" || memory.claims.has(claim)) return claim;
                    const match = byRule.get(ruleOf(claim));
                    if (match !== undefined) {
                        repaired.push({ step: label, from: claim, to: match });
                        changed = true;
                        return match;
                    }
                    unknown.push({
                        path: `plan.steps.${index}.grounding.claims.${position}`,
                        code: "semantic",
                        message: `Claim ${claim} is not a claim of the knowledge_recommend answer of this run. Cite a claim id the answer returned, or remove it.`,
                    });
                    return claim;
                });
                if (changed) next = { ...next, claims };
            }
            // A step under another id gets no settings from the host. With the template of a skeleton step and no
            // settings, the plan would lose the settings of the answer in silence.
            const twin = source === undefined && typeof nextTemplate === "string" ? skeletonStepOfTemplate(memory, nextTemplate) : undefined;
            if (twin !== undefined && current.status !== "ungrounded" && givesNoSettings(next.settings)) {
                unknown.push({
                    path: `plan.steps.${index}.grounding.settings`,
                    code: "semantic",
                    message: `Step ${label} renders the template of the skeleton step ${twin.id} and gives no settings. Give the step the id ${twin.id}, or write its grounding.settings.`,
                });
            }
            if (memory.steps.size > 0) {
                next = repairDepartureRules(next, label, repaired);
                // The repaired claims are the ones compared, thus a step whose only claim was miscopied still gets the digest.
                const vouched = Array.isArray(next.claims) && next.claims.some((claim) => typeof claim === "string" && memory.claims.has(claim));
                if (source === undefined && vouched && memory.digest !== undefined && current.snapshot !== "none" && next.snapshot !== memory.digest) {
                    stamped.push(label);
                    next = { ...next, snapshot: memory.digest };
                }
            }
        }
        // A skeleton step with a template is a template step unless the model made it open.
        const kindOf = source !== undefined && kind === undefined && typeof nextTemplate === "string" ? "template" : kind;
        const templateChanged = nextTemplate !== template && nextTemplate !== undefined;
        if (next === current && kindOf === kind && !templateChanged) return step;
        const updated: Record<string, unknown> = { ...fields };
        if (kindOf !== undefined) updated.kind = kindOf;
        if (nextTemplate !== undefined) updated.template = nextTemplate;
        if (next !== undefined) updated.grounding = next;
        return updated;
    });
    return { candidate: { ...decodedRecord, steps }, stamped, restored, filled, repaired, unknown };
}

/**
 * A departure names its rule by the claim id that the step cites. A rule id
 * (`R-0147`), or a claim id with a miscopied hash, of exactly one claim of the
 * step takes the claim id of the step. Any other rule stays as the model wrote
 * it, and the validation of the plan refuses it with the claims of the step.
 */
function repairDepartureRules(grounding: Record<string, unknown>, step: string, repaired: RepairedClaim[]): Record<string, unknown> {
    const { claims, departures } = grounding;
    if (!isUnknownArray(departures) || !isUnknownArray(claims)) return grounding;
    const cited = claims.flatMap((claim) => (typeof claim === "string" ? [claim] : []));
    let changed: boolean | undefined;
    const next = departures.map((departure) => {
        const fields = parseUnknownRecord(departure);
        const rule = fields?.rule;
        if (fields === undefined || typeof rule !== "string" || cited.includes(rule)) return departure;
        const matches = cited.filter((claim) => ruleOf(claim) === ruleOf(rule));
        const match = matches[0];
        if (matches.length !== 1 || match === undefined) return departure;
        repaired.push({ step, from: rule, to: match });
        changed = true;
        return { ...fields, rule: match };
    });
    return changed ? { ...grounding, departures: next } : grounding;
}

/**
 * Full validation: Zod schema + semantic checks. The plan is valid only if
 * BOTH pass.
 */
function fullyValidate(candidate: unknown, executorIds: ReadonlySet<string>): { valid: true; plan: PlannerPlan } | { valid: false; issues: ValidationIssue[] } {
    // The permissive arg schema of the planner tools accepts a string, thus the
    // loop-boundary repair never sees a plan that a model sent as a JSON-encoded
    // string. A small model does this on a large nested schema. Decode it here,
    // the same as run-synthesis does, so the schema issues describe the plan
    // inside the string and not the string.
    const decoded = decodeObjectString(candidate);
    const parsed = PlannerPlanSchema.safeParse(decoded);
    if (!parsed.success) {
        return { valid: false, issues: zodIssuesToValidationIssues(parsed.error, decoded) };
    }

    // Semantic checks operate on the AnalysisPlan shape — PlannerPlan omits
    // maxSteps, so inject the execution-time default to satisfy the validator.
    const semantic = validatePlan({
        analytical_narrative: parsed.data.analytical_narrative,
        steps: parsed.data.steps.map((s) => ({
            ...s,
            status: "pending" as const,
            maxSteps: DEFAULT_SANDBOX_MAX_STEPS,
        })),
        created_at: parsed.data.created_at,
        omicsType: parsed.data.omicsType,
        omicsSubtype: parsed.data.omicsSubtype,
    });

    const unknownAgents: ValidationIssue[] = parsed.data.steps.flatMap((step, index) =>
        executorIds.has(step.agent)
            ? []
            : [
                  {
                      path: `plan.steps[${index}].agent`,
                      code: "semantic" as const,
                      message: `"${step.agent}" is not an available agent. Use one id of: ${[...executorIds].join(", ")}.`,
                  },
              ],
    );
    if (!semantic.valid || unknownAgents.length > 0) {
        return {
            valid: false,
            issues: [
                ...(semantic.valid
                    ? []
                    : semantic.errors.map((msg) => ({
                          path: "plan",
                          code: "semantic" as const,
                          message: msg,
                      }))),
                ...unknownAgents,
            ],
        };
    }

    return { valid: true, plan: parsed.data };
}

// ── Inner tools (fresh instance per outer tool invocation) ─────────

/**
 * The planner's inner tools. Only terminal tools enter the loop
 * (`submit`, `report`); environment
 * inventories are read before the loop and injected into its seed message.
 * The ids of the terminal list make the mask of the salvage, if one is needed.
 */
type InnerTools = {
    readonly terminal: Tool[];
};

/** The planner agent over its search tools, the tools of its instance, and its terminal tools. */
export function plannerAgentOf(
    deps: GeneratePlanDeps,
    setup: PlannerSetup,
    searchTools: readonly Tool[],
    terminal: readonly Tool[],
    instanceTools: readonly Tool[] = [],
): AgentDefinition {
    // The plans of the analysis: a brief can name an earlier plan by its planId.
    const readTools = [createReadPlanTool(deps.pool), ...(deps.toolOutputStore ? [createReadToolOutputTool(deps.toolOutputStore)] : [])];
    const { equipment } = setup;
    const instructions = [
        plannerInstructions(setup),
        ...(equipment.skillIndex === undefined ? [] : [equipment.skillIndex]),
        ...(setup.templateSection === undefined ? [] : [setup.templateSection]),
    ].join("\n\n");
    const skillTools = Object.values(createSkillTools({ store: equipment.skillStore, skills: equipment.skills }));
    const templateTools = setup.findTemplateTool === undefined ? [] : [setup.findTemplateTool];
    return {
        id: PLANNER_AGENT_ID,
        systemPrompt: composeSystemPrompt(instructions),
        model: deps.conversation.model,
        // The search tools come first, and the terminal tools come last. The order is the order of the prompt, and it
        // is stable across every invocation, thus the cached request prefix holds.
        tools: [...searchTools, ...templateTools, ...createReadSurfaceTools(deps.workspace), ...readTools, ...skillTools, ...instanceTools, ...terminal],
        scriptTools: [...createReadScriptTools(deps.workspace), ...equipment.mcp.script],
        scriptRuntime: deps.scriptRuntime,
        maxIterations: PLANNER_MAX_ITERATIONS,
    };
}

/**
 * The planner of one invocation. Its terminal tools and its knowledge tools share the memory of the run, thus
 * `submit` reads the last `knowledge_recommend` answer. `claimViews` gives the view of each claim that a plan
 * cites, from the same memory.
 */
export function plannerOfInvocation(
    deps: GeneratePlanDeps,
    logger: Logger,
    setup: PlannerSetup,
    instanceTools: readonly Tool[] = [],
): {
    readonly agent: AgentDefinition;
    readonly searchTools: readonly Tool[];
    readonly terminal: readonly Tool[];
    readonly claimViews: (plan: PlannerPlan) => ClaimView[];
} {
    const memory: RecommendMemory = { steps: new Map(), claims: new Set(), views: new Map() };
    // The census is read once for each call, at the first submit, from the same source as the census of the seed.
    let census: Promise<PackageResolver | undefined> | undefined;
    const readPackages = (analysisId: string): Promise<PackageResolver | undefined> => {
        census ??= readInventorySections(deps, { resourceType: "analysis", resourceId: analysisId }).then((read) =>
            read.kind === "sections" ? censusResolver(read.sections) : undefined,
        );
        return census;
    };
    const { terminal } = buildInnerTools(logger, memory, executorIdsOf(setup), readPackages, setup.templates);
    const searchTools = buildPlannerSearchTools(deps, setup.equipment, {
        onRecommend: (answer) => rememberAnswer(memory, answer),
        onCheck: () => {
            memory.checked = true;
        },
    });
    return {
        agent: plannerAgentOf(deps, setup, searchTools, terminal, instanceTools),
        searchTools,
        terminal,
        claimViews: (plan) => claimViewsOf(plan, memory),
    };
}

function executorIdsOf(setup: Pick<PlannerSetup, "catalog">): ReadonlySet<string> {
    return new Set(setup.catalog.map((agent) => agent.id));
}

/** The terminal tools of a planner with no knowledge answer, for a consumer that runs the planner outside this tool. */
export function plannerTerminalTools(logger: Logger, setup: Pick<PlannerSetup, "catalog">): Tool[] {
    return buildInnerTools(logger, { steps: new Map(), claims: new Set(), views: new Map() }, executorIdsOf(setup)).terminal;
}

/**
 * Build the planner's inner tools for one invocation. `memory` holds the last
 * `knowledge_recommend` answer of the run, which the loop folds after each round.
 */
/** What the package census of the session resolves a query to. */
type PackageResolver = (query: PackageQuery) => QueryResolution | { readonly kind: "untracked" };

/**
 * The issues of the `packages` entries that the census does not resolve to one package: a name that both tracks
 * hold, and a name that the pool does not hold. The launch links the same entries and refuses the same ones, thus
 * the planner repairs them here, with the census in its seed.
 */
function packageIssues(plan: PlannerPlan, resolve: PackageResolver): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    for (const [index, step] of plan.steps.entries()) {
        for (const [position, entry] of step.packages.entries()) {
            const parsed = parseQuery(entry);
            if (parsed.isErr()) continue;
            const resolution = resolve(parsed.value);
            const path = `plan.steps.${index}.packages.${position}`;
            if (resolution.kind === "ambiguous") {
                issues.push({
                    path,
                    code: "semantic",
                    message: `The pool holds "${entry}" in both tracks. Write "python:${parsed.value.spelling}" or "r:${parsed.value.spelling}".`,
                });
            } else if (resolution.kind === "unknown") {
                const suggestion = resolution.suggestion === undefined ? "" : ` The pool holds "${resolution.suggestion.track}:${resolution.suggestion.name}".`;
                issues.push({
                    path,
                    code: "semantic",
                    message: `The pool holds no package "${formatQuery(parsed.value)}".${suggestion} Name a package of the census, or remove the entry.`,
                });
            }
        }
    }
    return issues;
}

function buildInnerTools(
    logger: Logger,
    memory: RecommendMemory,
    executorIds: ReadonlySet<string>,
    readPackages?: (analysisId: string) => Promise<PackageResolver | undefined>,
    templates?: TemplateCatalog,
): InnerTools {
    const submitPlanTool = defineTool({
        id: SUBMIT_PLAN_TOOL_ID,
        description:
            "Submit the plan. Checks the plan; on success returns {accepted: true, steps} " +
            "with the count of the steps, the harness saves the plan, and the session ends. On " +
            "rejection returns {accepted: false, issues} — fix and call again, " +
            "or switch to report if the plan cannot be made valid. The last " +
            "accepted plan is the plan of this session. This arg schema is the " +
            "authoritative plan contract.",
        // Permissive on purpose: every candidate reaches `execute`, where the
        // model gets structured schema and semantic issues in one response.
        // The field-by-field contract remains visible in this tool's description
        // and the validation below is authoritative.
        inputSchema: z.object({
            // Keep the authoritative shape visible to the model while the
            // permissive branch lets malformed candidates reach execute for
            // structured issue reporting.
            plan: z.union([PlannerPlanSchema, z.unknown()]).describe("Candidate plan; malformed values are reported in issues."),
            runner_brief: RunnerBriefSchema.describe(
                "The brief of the runner, the agent that runs the approved plan: it answers the questions of the steps from this brief. " +
                    "State the goal of the request, what matters in the results, the limits that the user set, and the latitude.",
            ),
        }),
        view: "none",
        describeCall: "none",
        execute: async (input, ctx): Promise<Result<SubmitPlanOutput, ToolError>> => {
            // The host owns the grounding fields: it fills them from the last answer of the run.
            const { candidate, stamped, restored, filled, repaired, unknown } = restoreSkeletonGrounding(input.plan, memory);
            if (stamped.length > 0) logger.info("submit stamped the snapshot digest of the answer on steps", { steps: stamped });
            if (restored.length > 0) logger.info("submit restored the template of skeleton steps", { steps: restored });
            if (filled.length > 0) logger.info("submit wrote the settings of the answer on skeleton steps", { steps: filled });
            if (repaired.length > 0) logger.info("submit repaired the claim ids of plan steps", { claims: repaired });
            // The check is the review of the draft against the rules of the answer, thus a plan after an answer waits for it.
            if (memory.digest !== undefined && memory.checked !== true) {
                logger.warn("submit refused a plan that no knowledge_check reviewed");
                return Promise.resolve(ok({ accepted: false as const, issues: [UNCHECKED_ISSUE] }));
            }
            const result = fullyValidate(candidate, executorIds);
            // An unknown claim rejects a plan that the schema accepts, beside the
            // schema issues when the schema rejects it, thus one attempt shows both.
            if (!result.valid || unknown.length > 0) {
                const issues = [...(result.valid ? [] : result.issues), ...unknown];
                // `warn`, not `debug`: a rejection is non-terminal by design, so the model
                // reads the issues and the invocation carries on — nothing else reports that
                // an attempt was spent.
                logger.warn("submit rejected a plan", { issueCount: issues.length, paths: issues.slice(0, MAX_LOGGED_ISSUES).map((i) => i.path) });
                return Promise.resolve(ok({ accepted: false as const, issues }));
            }
            // An unreadable census refuses nothing: the launch links the packages again, and it refuses there.
            const resolve = await readPackages?.(scopeResource(ctx.session.scope).resourceId);
            const unresolved = resolve === undefined ? [] : packageIssues(result.plan, resolve);
            const templateIssues = await validateCustomTemplates(result.plan, templates);
            if (unresolved.length > 0 || templateIssues.length > 0) {
                const issues = [...unresolved, ...templateIssues];
                logger.warn("submit rejected a plan on packages or custom templates", {
                    paths: issues.slice(0, MAX_LOGGED_ISSUES).map((i) => i.path),
                });
                return ok({ accepted: false as const, issues });
            }
            await pinCustomTemplates(result.plan, templates);
            logger.info("submit accepted a plan", {
                stepCount: result.plan.steps.length,
                agents: [...new Set(result.plan.steps.map((s) => s.agent))],
            });
            return ok(
                withToolCallRecord(
                    { accepted: true as const, steps: result.plan.steps.length },
                    { plan: { ...result.plan, runner_brief: input.runner_brief } },
                ),
            );
        },
    });

    const reportBlockerTool = createReportBlockerToolFor({
        id: REPORT_TOOL_ID,
        blockedWhen:
            "Ends plan generation with no plan saved. Use it when no valid plan can " +
            "be produced for this data and research question (out of scope, data " +
            "incompatible with every available agent, etc.) — not for a plan you " +
            "could fix and submit.",
    });

    const terminal = [submitPlanTool, reportBlockerTool];
    return { terminal };
}

/**
 * Render one environment inventory into the seed, reporting a lookup that failed.
 *
 * A failed lookup is written INTO the prompt as prose the planner then plans
 * around — a silent degradation of its grounding that no caller is told about and
 * no outcome distinguishes. The record is what makes "the planner produced a plan
 * naming packages this install does not have" traceable to its cause.
 */
export function inventoryContent(label: string, result: Awaited<ReturnType<Tool["execute"]>>, logger: Logger): string {
    if (result.isErr()) {
        logger.warn("planner grounding inventory lookup failed", { inventory: label, error: result.error.error });
        return `## ${label}\n\nInventory lookup failed: ${result.error.error}`;
    }
    const value = result.value;
    const content = parseUnknownRecord(value)?.["content"];
    if (typeof content === "string") {
        return `## ${label}\n\n${content}`;
    }
    return `## ${label}\n\n${JSON.stringify(value)}`;
}

// ── Transcript reading (diagnostics only) ───────────────────────────

/**
 * The planner's own account of the run, read off the message array that the run
 * returns. Nothing else can produce it: the transcript is ephemeral — a sub-agent
 * loop persists no messages anywhere — so it is read here or it is lost with the
 * turn.
 *
 * `toolCalls` in order is what shows the SHAPE of a failure at a glance:
 * `[submit × 13]` is a planner thrashing on validation, `[]` is a planner
 * that never called anything, and a trailing `report` on a run that ended
 * with no outcome means the terminal call was cut off before it executed.
 */
function readTranscript(messages: readonly LoopMessage[]): { toolCalls: string[]; truncatedToolCalls: boolean; finalProse: string } {
    const toolCalls: string[] = [];
    let finalProse = "";
    for (const message of messages) {
        if (message.role !== "assistant" || typeof message.content === "string") {
            if (message.role === "assistant" && typeof message.content === "string" && message.content.length > 0) finalProse = message.content;
            continue;
        }
        for (const part of message.content) {
            if (part.type === "tool-call") toolCalls.push(part.toolName);
            // Last one wins: the closing text of the run is what explains a run that
            // stopped talking instead of calling its terminal tool.
            else if (part.type === "text" && part.text.trim().length > 0) finalProse = part.text;
        }
    }
    return {
        toolCalls: toolCalls.slice(0, MAX_LOGGED_TOOL_CALLS),
        truncatedToolCalls: toolCalls.length > MAX_LOGGED_TOOL_CALLS,
        finalProse: bounded(finalProse.trim(), MAX_LOGGED_PROSE_CHARS),
    };
}

/**
 * The loop half of the finish record: how the planner's run ended, and what it
 * did to get there.
 *
 * Without it, `no_outcome` is a single word covering three unrelated failures — a
 * budget spent on rejected submits (`max_iterations`), a planner that answered in
 * prose (`stop`), and a reply cut off at the output-token limit (`length`) — which
 * is why three identical-looking retries taught nobody anything.
 */
function loopFields(run: SalvagedResult, kind: OutcomeKind): LogFields {
    const transcript = readTranscript(run.messages);
    const fields: LogFields = {
        loop: {
            finishReason: run.finish.reason,
            cappedOut: run.finish.cappedOut,
            salvaged: run.salvage !== null,
            firstFinishReason: run.salvage === null ? undefined : run.salvage.firstFinish.reason,
            salvageFinishReason: run.salvage === null ? undefined : run.salvage.finish.reason,
            toolCalls: transcript.toolCalls,
            toolCallsTruncated: transcript.truncatedToolCalls ? true : undefined,
        },
    };
    if (PROSE_EXPLAINS_OUTCOME.has(kind)) Object.assign(fields, modelAuthored({ plannerFinalProse: transcript.finalProse }));
    return fields;
}

/**
 * The endings whose only account is what the planner said last.
 *
 * Everywhere else something better already explains the outcome: the selected
 * result carries its own argument, the blocker record gives its reason, or a
 * thrown cause carries the fault. Logging the
 * prose there would put model output describing the user's data into a record
 * that had no use for it — including on every successful plan, where the closing
 * text is the planner narrating work that demonstrably went fine.
 */
const PROSE_EXPLAINS_OUTCOME: ReadonlySet<OutcomeKind> = new Set<OutcomeKind>(["no_outcome", "loop_error", "timeout"]);

// ── Outcome shaping ─────────────────────────────────────────────────

type ShapeOutcomeArgs = {
    outcome: PlannerOutcome | null;
    runError: unknown;
    timedOut: boolean;
    outerAborted: boolean;
};

/**
 * How the invocation ended, at the granularity a diagnostic reader needs.
 *
 * Finer than `PlanningAgentOutput.event`, which collapses six distinct endings
 * into `"error"` because the conversation agent only needs to know it has no
 * plan. Whoever is asking *why* plan generation keeps failing needs the six kept
 * apart — a wall-clock guard elapsing and a planner stopping on prose call for
 * opposite responses.
 */
type OutcomeKind =
    | "plan_submitted"
    | "blocker"
    | "persist_error"
    | "timeout"
    | "cancelled"
    | "loop_error"
    | "no_outcome"
    /** Rejected before the planner ran — the parent plan named for iteration is not this analysis's. */
    | "invalid_parent_plan"
    /** Rejected before the planner ran — the parent plan could not be read. */
    | "parent_plan_load_failed";

type ShapedOutcome = {
    readonly output: PlanningAgentOutput;
    readonly kind: OutcomeKind;
};

/**
 * Translate the captured `PlannerOutcome` (plus any loop error) into the
 * `PlanningAgentOutput` contract the conversation agent consumes, alongside the
 * kind the diagnostic record carries.
 *
 * Both come out of one branch deliberately: deriving the kind separately would
 * be a second copy of this precedence order, free to drift from the answer the
 * caller actually returned.
 */
function shapeOutcome(args: ShapeOutcomeArgs): ShapedOutcome {
    const { outcome, runError, timedOut, outerAborted } = args;

    if (outcome?.kind === "plan_submitted") {
        const claims = outcome.claims.length > 0 ? claimTitlesOf(outcome.claims) : undefined;
        return {
            output: { event: "plan_complete", planId: outcome.planId, plan: outcome.plan, claims },
            kind: "plan_submitted",
        };
    }
    if (outcome?.kind === "blocker") {
        return { output: { event: "error", error: outcome.reason }, kind: "blocker" };
    }
    if (outcome?.kind === "persist_error") {
        return { output: { event: "error", error: `Failed to save plan: ${outcome.message}` }, kind: "persist_error" };
    }

    // No terminal outcome — something went wrong in the loop.
    if (timedOut) {
        return {
            output: {
                event: "error",
                error: "Plan generation timed out — the model may be overloaded.",
            },
            kind: "timeout",
        };
    }
    if (outerAborted) {
        return { output: { event: "error", error: "Plan generation was cancelled." }, kind: "cancelled" };
    }
    if (runError) {
        const msg = errorMessageOf(runError) ?? textOf(runError);
        return { output: { event: "error", error: `Plan generation failed: ${msg}` }, kind: "loop_error" };
    }
    return {
        output: {
            event: "error",
            error: "Plan generation completed without a terminal outcome — the planner " + "did not call submit or report.",
        },
        kind: "no_outcome",
    };
}

/**
 * Severity follows the ending, not the return type — which is uniformly `ok(...)`,
 * so it distinguishes nothing. A submitted plan is this tool working as designed; a blocker is a real answer that cost the
 * user their plan; the rest are failures.
 */
const OUTCOME_LEVEL: Record<OutcomeKind, "info" | "warn" | "error"> = {
    plan_submitted: "info",
    blocker: "warn",
    persist_error: "error",
    timeout: "error",
    cancelled: "error",
    loop_error: "error",
    no_outcome: "error",
    invalid_parent_plan: "warn",
    parent_plan_load_failed: "error",
};

// ── Outer tool ──────────────────────────────────────────────────────

export type GeneratePlanDeps = EnvironmentStorePaths & {
    /**
     * The conversation-role backend the planner is pinned to. Keeping the
     * provider and its model label in one value prevents composition roots from
     * accidentally pairing the planner with the sandbox or utility role.
     */
    readonly conversation: {
        readonly provider: ChatProvider;
        readonly model: string;
    };
    /** Database pool — plan persistence and prior-plan loading. */
    readonly pool: Pool;
    /** Diagnostic sink. Absent, the tool runs silently — see `LoopOptions.logger`. */
    readonly logger?: Logger;
    /** LLM usage-accounting seam for the planner loop; omitted falls back to the no-op recorder. */
    readonly usageRecorder?: UsageRecorder;
    /** The store of the planner loop and of its read tool. */
    readonly toolOutputStore?: ToolOutputStore;
    /** The agent catalog: the executors that a plan can assign, and the attachments of the planner. */
    readonly services: CatalogServices;
    /** The read-only workspace: the file tools, the search, the data profile, and the script reads of a PDF and a table. */
    readonly workspace: ReadSurfaceDeps & { readonly resolveWorkspaceRoot: ResolveWorkspaceRoot };
    /** Where the VM of `run_script` comes from, for the script reads. See `ScriptRuntime`. */
    readonly scriptRuntime?: ScriptRuntime;
    /**
     * The knowledge service client. Bound, the planner gains `knowledge_recommend`,
     * `knowledge_claims`, and `knowledge_check`. Absent, no knowledge tool attaches and no
     * description of one enters the context, which is the default state of
     * the open-source host.
     */
    readonly knowledge?: KnowledgeClient;
    /**
     * The agent instances of the runtime. Bound, the planner of a thread is its `planner` instance: a call sends a
     * message to it, and its turn runs as a background call. Absent, each call runs a fresh planner in the call.
     */
    readonly instances?: AgentInstances;
};

/**
 * The search tools of the planner — built one time, not per invocation.
 *
 * The set answers the two questions that a seed cannot. "What did a study of
 * this kind do before?" reaches the public dataset records and the literature.
 * "What does this package actually give me?" reaches the developer docs. The
 * planner reads its reference and package inventories from the seed, thus the
 * docs pair is what turns a package name into a real function.
 *
 * A tool here never writes and never computes. Thus the worst outcome of a
 * needless call is latency, and the prompt is what bounds that.
 */
export function buildPlannerSearchTools(
    deps: GeneratePlanDeps,
    equipment: AgentEquipment,
    hooks: { readonly onRecommend?: (answer: KnowledgeRecommendAnswer) => void; readonly onCheck?: () => void } = {},
): Tool[] {
    return [
        // The attached connectors: by default the comparable public studies (GEO), the prior methods in three
        // corpora that do not overlap, the published pipelines, and the API of a staged package.
        ...equipment.connectorTools,
        // The environment itself. The seed already carries a rendered census of
        // both stores. These two tools are for the narrow second look: one
        // collection of the reference store, or one batch of the package names
        // that the census leaves unclear.
        createListAvailableRefsTool({
            refStorePath: deps.refStorePath,
            resolveRefStores: deps.resolveRefStores,
            canDownload: deps.referenceDownloads !== undefined,
        }),
        // The planner is a conversation surface, thus the pool-scope reader binds
        // when the embedder gives one, and the answer names what the store HOLDS.
        createListAvailablePackagesTool({
            farmLockFile: deps.farmLockFile,
            imagePackagesFile: deps.imagePackagesFile,
            readPoolInventory: deps.readPoolInventory,
        }),
        // The knowledge plane: one cited procedure per situation, the full view of
        // a claim on demand, and one check of the draft. They attach only when the
        // planner attaches the connector and the embedder binds a client.
        ...(attachesKnowledge(equipment)
            ? createKnowledgeTools({
                  client: deps.knowledge,
                  farmLockFile: deps.farmLockFile,
                  imagePackagesFile: deps.imagePackagesFile,
                  refStorePath: deps.refStorePath,
                  readPoolInventory: deps.readPoolInventory,
                  onRecommend: hooks.onRecommend,
                  onCheck: hooks.onCheck,
              })
            : []),
        ...equipment.mcp.direct,
    ];
}

/**
 * The seed of the planner: the prior plan when the call revises one, the data context, the two censuses, and then
 * what the caller gave. Each block is optional where the call holds none.
 */
export function composePlannerSeed(parts: {
    readonly priorPlanBlock: string | null;
    readonly dataContextBlock: string;
    readonly groundingBlock: string;
    readonly budget: PlannerBudget;
    readonly input: PlannerStart;
}): string {
    const { priorPlanBlock, dataContextBlock, groundingBlock, budget, input } = parts;
    return [
        ...(priorPlanBlock ? [priorPlanBlock, ""] : []),
        ...(dataContextBlock ? [dataContextBlock, ""] : []),
        groundingBlock,
        "",
        renderPlannerBudget(budget),
        "",
        composePlannerRequest(input),
    ].join("\n");
}

/** The limits of one planner run. The loop enforces each one, thus the seed states them. */
export type PlannerBudget = { readonly maxRequests: number; readonly timeoutMs: number; readonly guard: CallGuardPolicy };

/** The limits of one planner run before a slow provider raises the time limit. */
export const PLANNER_BUDGET: PlannerBudget = { maxRequests: PLANNER_MAX_ITERATIONS, timeoutMs: PLAN_TIMEOUT_MS, guard: DEFAULT_CALL_GUARD };

function renderPlannerBudget({ maxRequests, timeoutMs, guard }: PlannerBudget): string {
    return [
        "## Budget",
        `- This plan has ${maxRequests} model requests and ${Math.round(timeoutMs / 60_000)} minutes. At the request cap, one more request asks you to submit the plan that you have. At the time limit, the run ends with no plan.`,
        `- The search tools take ${guard.identicalLimit} calls with the same input, ${guard.perToolLimit} calls of one tool, and ${guard.totalLimit} calls in total. A call over a limit is refused.`,
    ].join("\n");
}

/** What a planner starts from: the request of the user in the words of the user, and the brief of its parent. */
export type PlannerStart = { readonly request?: string; readonly brief?: string };

/** The payload of the planner: its start, and the instance thread of a planner that is an instance. */
type PlannerPayload = PlannerStart & { readonly instanceThreadId?: string };

/** The request and the brief, as the seed and the first message of a planner give them. */
function composePlannerRequest(input: PlannerStart): string {
    return [
        "## Research Question",
        input.request ?? "",
        ...(input.brief ? ["", "## Brief (from the agent that started you: the facts of the user, prior results, and constraints)", input.brief] : []),
    ].join("\n");
}

/** What the planner reads before its loop: the seed, or the outcome of a call that cannot plan. */
type PlannerSeed =
    | { readonly early: ShapedOutcome }
    | {
          readonly prompt: string;
          /** The request that the plan stores: the question of the call, else the request of the plan that it revises. */
          readonly request: string;
          readonly grounding: DataGrounding["kind"];
          readonly chars: { readonly priorPlan: number; readonly dataContext: number; readonly referenceData: number; readonly packages: number };
      };

/** The planner role of `start_agent`, bound to its provider and pool. */
export function createPlannerRole(deps: GeneratePlanDeps, registerSubAgent: SubAgentRegistrar): AgentRole {
    const baseLogger = (deps.logger ?? createNoopLogger()).named("generate-plan");
    const plan = registerSubAgent<PlannerPayload, PlanningAgentOutput>(
        PLANNER_AGENT_ID,
        async ({ payload: input, ctx, loop, durably, patched }) => {
            const analysisId = scopeResource(ctx.session.scope).resourceId;
            // Bound per invocation: `analysisId` comes from the call-time session, not from
            // the construction-time deps the factory closes over.
            const logger = baseLogger.with({ analysisId });
            const startedAt = Date.now();
            let trace: PlannerTrace = { submitAttempts: 0, rejectedAttempts: 0, rejections: [] };

            // Every exit routes through here, so "recorded exactly once per invocation" holds
            // by construction rather than by remembering. `elapsedMs` is what separates a
            // planner that gave up early from one still working when the guard cut it — the
            // fixed budget above makes the number readable without any other context.
            //
            // `extra` carries the loop account on the paths that reached the loop. The two
            // parent-plan early returns never do, and a record claiming `loop.finishReason`
            // for a run that never started would be worse than one that omits the field.
            const finish = (shaped: ShapedOutcome, extra: LogFields = {}): PlanningAgentOutput => {
                logger[OUTCOME_LEVEL[shaped.kind]]("plan generation finished", {
                    outcome: shaped.kind,
                    elapsedMs: Date.now() - startedAt,
                    submitAttempts: trace.submitAttempts,
                    rejectedAttempts: trace.rejectedAttempts,
                    rejections: trace.rejections,
                    rejectionsTruncated: trace.rejectedAttempts > trace.rejections.length ? true : undefined,
                    ...extra,
                });
                return shaped.output;
            };

            // A planner instance claims its thread, takes its new messages, and reads its history. The turn id is the id of
            // the child workflow, thus a replay claims and takes the same.
            const instances = deps.instances;
            const turnId = DBOS.isInWorkflow() ? (DBOS.workflowID ?? ctx.invocationId) : ctx.invocationId;
            // The wall-clock guard starts with the loop, and an ask stops it while the planner waits for its answer.
            const guarded: { deadline?: PausableDeadline } = {};
            const clock = { pause: () => guarded.deadline?.pause(), resume: () => guarded.deadline?.resume() };
            const turn =
                instances === undefined || input.instanceThreadId === undefined
                    ? undefined
                    : await beginInstanceTurn({
                          instances,
                          instanceThreadId: input.instanceThreadId,
                          turnId,
                          durably,
                          readInstance: async (threadId) => unwrapOrThrow(await readInstance(deps.pool, threadId)),
                          clock,
                      });
            const history = turn?.history ?? [];
            // A later turn of an instance revises the last plan of the instance.
            const parentPlanId = history.length > 0 ? turn?.instance.lastReportRef : undefined;
            /**
             * End a round of the turn of an instance with what it said. The last round gives the result with the handle and
             * the generation. A round whose end found new messages gives them, and the turn continues with them.
             */
            const endRound = async (
                result: PlanningAgentOutput,
                end: { readonly opening: readonly LoopMessage[]; readonly messages: readonly LoopMessage[]; readonly reported: boolean },
                round: number,
            ): Promise<{ readonly done: PlanningAgentOutput } | { readonly late: readonly LoopMessage[] }> => {
                if (turn === undefined) return { done: result };
                const ended = await turn.end({ ...end, reportRef: result.event === "plan_complete" ? result.planId : undefined }, round);
                if ("late" in ended) return { late: ended.late };
                const reported: PlanningAgentOutput = { ...result, from: turn.instance.handle, generation: ended.generation };
                return { done: reported };
            };

            const seed = await durably("planner.seed", async (): Promise<PlannerSeed> => {
                // If iterating, load the parent plan so the planner sees what it is
                // revising. Fails fast with the sanitized message submit would
                // have surfaced — saves a wasted planner run.
                let priorPlanBlock: string | null = null;
                let priorRequest: string | undefined;
                if (parentPlanId) {
                    try {
                        const priorPlan = unwrapOrThrow(
                            await loadPlan(deps.pool, parentPlanId, {
                                analysisId,
                            }),
                        );
                        if (!priorPlan) {
                            return {
                                early: {
                                    output: { event: "error", error: "parentPlanId is not a valid plan for this analysis" },
                                    kind: "invalid_parent_plan",
                                },
                            };
                        }
                        priorPlanBlock = formatPriorPlan(parentPlanId, priorPlan);
                        const stored = z.looseObject({ request: z.string() }).safeParse(priorPlan);
                        priorRequest = stored.success ? stored.data.request : undefined;
                        // `formatPriorPlan` returns null on a stored plan that no longer parses as an
                        // `AnalysisPlan`. Iteration then silently becomes generation-from-scratch, and
                        // the user gets a plan that ignored everything they asked to keep.
                        if (priorPlanBlock === null) {
                            logger.warn("prior plan did not parse — iterating without it", { parentPlanId });
                        }
                    } catch (err) {
                        logger.error("parent plan could not be loaded", { parentPlanId, ...logger.errorFields(err) });
                        return {
                            early: {
                                output: { event: "error", error: "Plan iteration failed — parent plan could not be loaded." },
                                kind: "parent_plan_load_failed",
                            },
                        };
                    }
                }

                // The dataset's facts come from the ledger, not from a string a model
                // typed: the profile is the only durable record of what the input data
                // is, and every re-transcription of it loses fidelity.
                //
                // A read failure degrades to "no profile" rather than throwing. Planning
                // without dataset facts is a real, supported state (see `renderDataContext`),
                // so a ledger read or a view that fails must cost the planner its grounding — never
                // the user their plan.
                const profiles = await readSessionProfiles(
                    { pool: deps.pool, viewOf: (session) => deps.workspace.workspaceFs.readAccess.view(session) },
                    ctx.session,
                    { fullResults: MAX_PROJECTED_INDEX_ROOTS },
                ).match(
                    (read) => read,
                    (failure) => {
                        // Degrading to "no profile" is correct behaviour and indistinguishable, from
                        // the outcome, from an analysis that genuinely has none — so the read failure
                        // is reported here or it is never known to have happened.
                        if (failure.kind === "view") {
                            logger.warn("the view of the session could not be resolved — planning without dataset facts", {
                                viewFailure: failure.failure.kind,
                            });
                            return null;
                        }
                        const error = failure.error;
                        const fields = { dbErrorType: error.type, dbOp: error.op };
                        if ("cause" in error) Object.assign(fields, logger.errorFields(error.cause));
                        logger.warn("data profile read failed — planning without dataset facts", fields);
                        return null;
                    },
                );
                const grounding = groundingOf(profiles);
                const dataContextBlock = renderDataContext(grounding, analysisId);

                // Reference data and package availability are mandatory grounding,
                // not optional planner lookups. Read both inventories host-side before
                // the loop and put their rendered content in the planner's seed.
                const listAvailableRefs = createListAvailableRefsTool({
                    refStorePath: deps.refStorePath,
                    resolveRefStores: deps.resolveRefStores,
                    canDownload: deps.referenceDownloads !== undefined,
                });
                const listAvailablePackages = createListAvailablePackagesTool({
                    farmLockFile: deps.farmLockFile,
                    imagePackagesFile: deps.imagePackagesFile,
                    readPoolInventory: deps.readPoolInventory,
                });
                // A path-separator query matches every reference path and selects the
                // tool's recursive leaf scan, so the seed contains usable file paths,
                // not only top-level directory summaries.
                const [refsResult, packagesResult] = await Promise.all([
                    listAvailableRefs.execute({ query: "/" }, ctx),
                    listAvailablePackages.execute({}, ctx),
                ]);
                const refsBlock = inventoryContent("Available Reference Data", refsResult, logger);
                const packagesBlock = inventoryContent("Available Packages", packagesResult, logger);
                const groundingBlock = [refsBlock, packagesBlock].join("\n\n");

                const prompt = composePlannerSeed({
                    priorPlanBlock,
                    dataContextBlock,
                    groundingBlock,
                    budget: { ...PLANNER_BUDGET, timeoutMs: effectiveDeadlineMs(deps.conversation.provider, PLAN_TIMEOUT_MS) },
                    input: { request: input.request ?? priorRequest ?? "", brief: input.brief },
                });
                return {
                    prompt,
                    request: input.request ?? priorRequest ?? "",
                    grounding: grounding.kind,
                    chars: {
                        priorPlan: priorPlanBlock?.length ?? 0,
                        dataContext: dataContextBlock.length,
                        referenceData: refsBlock.length,
                        packages: packagesBlock.length,
                    },
                };
            });
            // A turn that ends before its run stores no turn: its next turn is then the first one, with the seed.
            if ("early" in seed) {
                const ended = await endRound(finish(seed.early), { opening: [], messages: [], reported: false }, MAX_LATE_ROUNDS);
                if ("done" in ended) return ended.done;
                throw new Error("The last round of a planner turn gave messages that arrived late.");
            }
            // The first turn of an instance, and a planner with no instance, start from the seed. A later turn of an instance
            // continues its history with its new messages.
            const opening: readonly LoopMessage[] = turn === undefined ? [{ role: "user", content: seed.prompt }] : turn.openingWith(seed.prompt);
            const { prompt } = seed;

            const planTimeoutMs = effectiveDeadlineMs(deps.conversation.provider, PLAN_TIMEOUT_MS);

            // Opens the invocation. Two things are only knowable here and both are
            // first-order suspects when a planner runs long and returns nothing: the size
            // of the seed it was handed, and which of its blocks made it that size. The
            // reference inventory in particular is a recursive leaf scan of whatever this
            // install has staged — a quantity the harness does not control and no other
            // record reports. The census is sizes only: the seed carries the user's
            // research question and dataset facts, which belong in the model's context and
            // not in a log file.
            logger.info("plan generation started", {
                model: deps.conversation.model,
                maxIterations: PLANNER_MAX_ITERATIONS,
                salvageRequests: DEFAULT_SALVAGE_REQUESTS,
                timeoutMs: planTimeoutMs,
                grounding: seed.grounding,
                parentPlanId,
                seedChars: {
                    total: prompt.length,
                    ...seed.chars,
                    request: input.request?.length ?? 0,
                    brief: input.brief?.length ?? 0,
                },
            });

            const persistCtx: PersistContext = {
                analysisId,
                parentPlanId: parentPlanId ?? null,
                invocationId: ctx.invocationId,
                request: seed.request,
            };
            // The last recommend answer of this invocation, thus `submit`
            // stamps the snapshot digest, restores a template the model dropped,
            // and repairs or refuses a claim id the answer did not return. The loop
            // folds each answer after its round, on the first run and on a replay.
            // Built here rather than at construction: a `describeCall` hook reads no
            // dep, thus the tool must stay constructible from an empty bag. The tool
            // definitions are identical across invocations, thus the request prefix
            // that the cache keys on does not move.
            const instanceTools = turn?.tools ?? [];
            const {
                agent: planner,
                searchTools,
                terminal,
                claimViews,
            } = plannerOfInvocation(
                deps,
                logger,
                await plannerSetupOf(deps.services, catalogOf(deps.services, ownerOf("planner", ctx.session), ctx.session)),
                instanceTools,
            );

            // A round of the turn runs the planner. A message that arrives before the end of the round opens the next round, which
            // revises the plan of the round before it under its own id.
            let conversation: readonly LoopMessage[] = [...history, ...opening];
            // The messages that the end of the round before took. The next round stores them before its own messages.
            let late: readonly LoopMessage[] = [];
            let lastPlanId: string | undefined;
            // A run that started before this change made one more request after its accepted plan, and its replay makes it again.
            const stopsAtPlan = await patched("planner-stops-at-accepted-plan");
            for (let round = 0; ; round += 1) {
                const roundCtx: PersistContext =
                    round === 0
                        ? persistCtx
                        : { ...persistCtx, invocationId: `${ctx.invocationId}:${round}`, parentPlanId: lastPlanId ?? persistCtx.parentPlanId };
                // Merge the outer abort signal with a wall-clock timeout — either
                // cancels the planner promptly.
                const guard = createPausableDeadline(planTimeoutMs);
                guarded.deadline = guard;
                const signal = AbortSignal.any([ctx.signal, guard.signal]);

                // The guard bounds the repeated calls of one plan: the third call with
                // an input the plan already sent, or the call past the budget of one
                // tool, answers a refusal that says to continue. The terminal tools
                // stay outside it, because a refused submit would strand the plan.
                let refusals = 0;
                let runError: unknown = null;
                let run: SalvagedResult | null = null;
                try {
                    run = await runWithSalvage(
                        planner,
                        [...conversation],
                        forSubAgent(ctx.session, PLANNER_AGENT_ID),
                        {
                            ...loop,
                            provider: deps.conversation.provider,
                            signal,
                            policy: {
                                guard: {
                                    tools: searchTools.map((tool) => tool.id),
                                    onRefusal: (refusal) => {
                                        refusals += 1;
                                        logger.warn("planner call refused by the guard", { ...refusal, refusals });
                                    },
                                },
                            },
                            // A planner the guard refused too many times is looping:
                            // the early cap ends the search, and the salvage request
                            // submits the plan it has.
                            capWhen: () => refusals >= PLANNER_REFUSAL_LIMIT,
                            // An accepted plan is the outcome. One more request would give prose that no surface reads.
                            stopWhen: stopsAtPlan ? endsWithAcceptedPlan : undefined,
                            // No forced tool choice: some Claude models reject it with a
                            // 400. The prompt names the terminal tools, and the salvage
                            // request below recovers a run that ends on prose.
                            logger,
                            usageRecorder: deps.usageRecorder,
                            toolOutputStore: deps.toolOutputStore,
                            // The messages that arrive while the round runs enter it at each step boundary.
                            inbox: turn?.inboxFor(round),
                        },
                        {
                            tools: terminal.map((tool) => tool.id),
                            nudge:
                                "You ended without a terminal outcome. Call submit with " +
                                "your final plan now, or report " +
                                "if you cannot. Do not reply with prose.",
                            hasOutcome: (steps) => selectedOutcomeOf(steps) !== null,
                            stopWhen: stopsAtPlan ? endsWithAcceptedPlan : undefined,
                        },
                    );
                } catch (err) {
                    runError = err;
                } finally {
                    guard.dispose();
                }

                let outcome: PlannerOutcome | null = null;
                if (run !== null) {
                    trace = traceOf(run.steps);
                    const selected = selectedOutcomeOf(run.steps);
                    if (selected?.kind === "plan") {
                        // The memory folds each answer on a replay too, thus the views are the same on each run of the body.
                        const claims = claimViews(selected.plan);
                        const persisted = await durably("planner.persist", () => persistPlan(selected.plan, claims, roundCtx, deps.pool, logger));
                        outcome = persisted.ok
                            ? { kind: "plan_submitted", planId: persisted.planId, plan: selected.plan, claims }
                            : { kind: "persist_error", message: persisted.message };
                    } else {
                        outcome = selected;
                    }
                    if (selected?.kind === "blocker") {
                        // A blocker after several rejected submits is a planner giving up on a plan it
                        // could not make valid — a validation problem wearing a blocker's clothes. The
                        // attempt count is what tells those apart, and only this record carries both.
                        logger.warn("planner reported a blocker", {
                            submitAttempts: trace.submitAttempts,
                            ...modelAuthored({ blockerReason: bounded(selected.reason, MAX_LOGGED_PROSE_CHARS) }),
                        });
                    }
                }

                const shaped = shapeOutcome({
                    outcome,
                    runError,
                    timedOut: guard.signal.aborted && !ctx.signal.aborted,
                    outerAborted: ctx.signal.aborted,
                });
                const extra: LogFields = {};
                if (run) Object.assign(extra, loopFields(run, shaped.kind));
                // A throw leaves no result to read the transcript off, so the cause takes its
                // place — `shapeOutcome` folds it into one prose sentence for the model, and
                // this is the only place its type and stack survive.
                if (runError) Object.assign(extra, logger.errorFields(runError));
                const newMessages = run === null ? [] : run.messages.slice(conversation.length);
                const ended = await endRound(
                    finish(shaped, extra),
                    {
                        opening: round === 0 ? opening : [],
                        messages: [...late, ...newMessages],
                        reported: shaped.kind === "plan_submitted" || shaped.kind === "blocker",
                    },
                    round,
                );
                if ("done" in ended) return ended.done;
                if (outcome?.kind === "plan_submitted") lastPlanId = outcome.planId;
                late = ended.late;
                conversation = [...conversation, ...newMessages, ...late];
            }
        },
        { summaryOf: (result) => reportOfResult(result) },
    );
    return {
        kind: "planner",
        purpose:
            "the planner makes an analysis plan, a graph of steps, and saves it. It reads the data profile, the reference data, and the packages itself. " +
            "Give it `request` and a brief. Its report gives the planId and the outline of the plan. Show the plan to the user with show_plan. " +
            "A plan runs only through execute_analysis, after the approval of the user. Send a change of a plan to the planner that made it.",
        refuseStart: (start) => (start.request === undefined ? "A planner needs request: the request of the user in the words of the user." : undefined),
        firstMessage: (start) => composePlannerRequest(start),
        direct: async (start, ctx) => modelViewOf(await plan(start, ctx)),
        turn: async (instance, start, ctx) => modelViewOf(await plan({ ...start, instanceThreadId: instance.threadId }, ctx)),
    };
}

/** The result of a planner as the end of its call gives it: the report of the planner, or the result of a planner with no instance. */
function reportOfResult(result: PlanningAgentOutput): string {
    const view = JSON.stringify(modelViewOf(result));
    return result.from === undefined || result.generation === undefined ? view : agentReportSummary(result.from, result.generation, view);
}

/** What the model reads of a planner result: no claim views, and the outline of the plan. */
function modelViewOf(result: PlanningAgentOutput): GeneratePlanOutput {
    return { ...result, plan: result.plan === undefined ? undefined : planOutline(result.plan) };
}
