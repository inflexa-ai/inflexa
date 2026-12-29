/**
 * Unified async edge for approved plans and explicitly requested one-step ad
 * hoc analyses. Both modes launch the ordinary executeAnalysis workflow.
 */

import { randomUUID } from "node:crypto";
import { err, errAsync, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { isUncertainCommit, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { endPausedRun } from "../state/paused-work.js";
import { queryStepsByRun, type StepRowQuerier } from "../state/step-executions.js";
import { z } from "zod";

import type { PlannerAgentMeta } from "../agents/sandbox-catalog.js";
import { catalogOf, resolveOwned, type CatalogServices } from "../catalog/equip.js";
import { ownerOf } from "../catalog/owner.js";
import { pinnedVersionIdsOf, snapshotOfRun, type RunModels, type RunSetupSnapshot } from "../catalog/snapshot.js";
import { templateNotSharedMessage } from "../catalog/templates.js";
import type { ResolvedAgent, ResolvedCatalog } from "../catalog/resolve.js";
import type { CatalogSession } from "../catalog/types.js";
import { scopeRefusal } from "../auth/scope.js";
import { analysisScopeOf, type AgentSession, type AnalysisScope } from "../auth/types.js";
import type { EnvironmentStorePaths } from "../config/environment-stores.js";
import { DEFAULT_SANDBOX_MAX_STEPS } from "../config/resource-limits.js";
import type { ProvFactKeeper } from "../provenance/recorder.js";
import { emitApproval, type ProvenanceSeam } from "../provenance/seam.js";
import type { AuthorizedRun, RunAuthorizer } from "../execution/run-authorizer.js";
import { subscribeThread } from "../state/run-subscriptions.js";
import { insertRunAgent } from "../state/agent-instances.js";
import { defaultRunnerBrief, runAgentHandleOf } from "../agents/run-agent.js";
import { EXTERNAL_CANCEL_REASON, type EndDeadRun } from "../execution/run-canceler.js";
import { finishRunEnd } from "../execution/run-facts.js";
import type { RunLauncher } from "../execution/run-launcher.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { deliverNotice, passGate } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { buildRunCardData } from "../memory/card-builders.js";
import { formatQuery, parseQuery, type PackageQuery } from "../sandbox/package-identity.js";
import type { ExtendAnalysisFarm } from "../sandbox/types.js";
import { AnalysisPlanSchema, type AnalysisPlan } from "../schemas/workflow-state.js";
import { validatePlan } from "../schemas/validate-plan.js";
import {
    insertRun,
    loadPlan,
    lockAnalysis,
    lockForLaunch,
    queryActiveRun,
    queryNewestPlanRun,
    queryRun,
    upsertPlan,
    type CortexRunRow,
    type RunStatus,
} from "../state/index.js";
import { RETRYABLE_RUN_STATUSES } from "../state/schema.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../workflows/execute-analysis.js";
import { validateAdHocPackages, type DroppedPackage, type ResolvePackages } from "./ad-hoc-packages.js";
import { adHocPlanId, adHocRunId, callRunId, durableCallKey } from "./analysis-invocation.js";
import { defineTool, type Tool } from "./define-tool.js";
import { queryPackages, readInventorySections, type ListAvailablePackagesDeps } from "./sandbox/list-available-packages.js";
import { callExtendAnalysisFarm } from "./sandbox/link-packages.js";

import { PLAN_ID_RE } from "../contracts/schemas/chat-parts.js";
import { collapseWhitespace, cutText } from "../lib/text.js";

/** The executor of an ad hoc step that names none. */
const AD_HOC_DEFAULT_AGENT_ID = "analyst";

const planIdSchema = z.string().regex(PLAN_ID_RE, "planId must be a pln-<8hex> value");

/** The ids of the executors, as the non-empty tuple that `z.enum` takes. The analyst is always on, thus the list holds it. */
function executorIdTuple(executors: readonly PlannerAgentMeta[]): readonly [string, ...string[]] {
    const [first, ...rest] = executors.map((executor) => executor.id);
    return first === undefined ? [AD_HOC_DEFAULT_AGENT_ID] : [first, ...rest];
}

/** The input of `execute_analysis`. The ad hoc `agent` is an id of an executor that is on when the turn starts. */
type ExecuteAnalysisToolInput = {
    mode: "plan" | "adhoc";
    planId?: string;
    request?: string;
    title?: string;
    agent?: string;
    packages?: string[];
};

function inputSchemaFor(executors: readonly PlannerAgentMeta[]): z.ZodType<ExecuteAnalysisToolInput> {
    return z
        .object({
            mode: z
                .enum(["plan", "adhoc"])
                .describe("`plan` runs a stored plan that the user approved. `adhoc` runs one targeted step for an explicit user request."),
            planId: planIdSchema
                .optional()
                .describe("mode=plan only, and required there: the `pln-<8hex>` id of the approved stored plan. Omit it for mode=adhoc."),
            request: z
                .string()
                .min(1)
                .optional()
                .describe("mode=adhoc only, and required there: the computational request of the user, in the words of the user. Omit it for mode=plan."),
            title: z
                .string()
                .trim()
                .min(1)
                .max(80)
                .optional()
                .describe(
                    'mode=adhoc only, and required there: the name of the run, 3-8 words that name the scientific task, for example "Marker genes of cluster 4". It is the heading of the run in the UI. Never copy the request. Omit it for mode=plan.',
                ),
            agent: z
                .enum(executorIdTuple(executors))
                .optional()
                .describe(
                    "mode=adhoc only: the agent of the step, the one whose work covers the request. Omit it, and the step runs on `analyst`. The agents: " +
                        executors.map((executor) => `\`${executor.id}\` — ${executor.description}`).join(" "),
                ),
            packages: z
                .array(z.string())
                .optional()
                .describe(
                    "mode=adhoc only: the packages that the scripts of the step import, each as `[python:|r:]<name>[==<version>]`. An empty array is valid.",
                ),
        })
        .superRefine((value, ctx) => {
            if (
                value.mode === "plan" &&
                (value.planId === undefined ||
                    value.request !== undefined ||
                    value.title !== undefined ||
                    value.agent !== undefined ||
                    value.packages !== undefined)
            ) {
                ctx.addIssue({ code: "custom", message: "plan mode requires planId and forbids request, title, agent, and packages" });
            }
            if (value.mode === "adhoc" && (value.request === undefined || value.title === undefined || value.planId !== undefined)) {
                ctx.addIssue({ code: "custom", message: "adhoc mode requires request and title, and forbids planId" });
            }
        });
}

type ExecuteAnalysisWorkflow = (input: ExecuteAnalysisInput) => Promise<ExecuteAnalysisResult>;

export type ExecuteAnalysisToolDeps = Pick<EnvironmentStorePaths, "farmLockFile" | "imagePackagesFile" | "readPoolInventory"> & {
    readonly pool: Querier & Connectable;
    /** The agent catalog: the launch resolves the agent of each step, and the run keeps the identity of each. */
    readonly services: CatalogServices;
    readonly executeAnalysisWorkflow: ExecuteAnalysisWorkflow;
    readonly runAuthorizer: RunAuthorizer;
    readonly runLauncher: RunLauncher;
    /** End a run that holds the slot of its plan and whose workflow ended ({@link EndDeadRun}). */
    readonly endDeadRun: EndDeadRun;
    readonly logger?: Logger;
    /**
     * The farm-extension seam of the embedder. When it is bound, the launch
     * links the packages of the plan into the farm of the analysis before the
     * run reserves anything. Without it, the link pass returns at once.
     */
    readonly extendAnalysisFarm?: ExtendAnalysisFarm;
    /** The model of the step agents and of the run agent that the host serves now. The launch keeps them in the setup of the run. */
    readonly runModels: RunModels;
};

export class PlanNotFoundError extends Error {
    constructor(planId: string) {
        super(`Plan ${planId} not found for this analysis. Generate a new plan; a retry of this planId fails the same way.`);
        this.name = "PlanNotFoundError";
    }
}

export class PlanMalformedError extends Error {
    constructor(planId: string) {
        super(`Plan ${planId} is malformed. Generate a new plan; a retry of this planId fails the same way.`);
        this.name = "PlanMalformedError";
    }
}

export class PlanValidationError extends Error {
    constructor(
        planId: string,
        readonly errors: string[],
    ) {
        super(`Plan ${planId} failed validation: ${errors.length} error(s). Generate a new plan; a retry of this planId fails the same way.`);
        this.name = "PlanValidationError";
    }
}

export class PlanAgentUnavailableError extends Error {
    constructor(
        planId: string,
        readonly steps: readonly { stepId: string; agentId: string }[],
    ) {
        const named = steps.map((step) => `step ${step.stepId} names "${step.agentId}"`).join(", ");
        super(`Plan ${planId} names an agent that is not available: ${named}. Generate a new plan with an available agent.`);
        this.name = "PlanAgentUnavailableError";
    }
}

/** A template of the plan exists, and the person who starts the run cannot use it. */
export class PlanTemplateNotSharedError extends Error {
    constructor(
        readonly template: string,
        readonly owner: string,
    ) {
        super(templateNotSharedMessage({ kind: "not_shared", name: template, owner }));
        this.name = "PlanTemplateNotSharedError";
    }
}

/**
 * A pool miss at the pre-launch link pass. The message names the missing
 * packages and no remedy command — the remedy belongs to the embedder, and
 * its wrapper appends it.
 */
export class PlanPackagesMissingError extends Error {
    constructor(
        readonly missing: string[],
        readonly collisions: string[],
        readonly unavailable?: string,
    ) {
        const parts = [
            // The store-level reason FIRST, because it invalidates the rest: with an
            // unreadable graph, no per-package claim below it is trustworthy.
            unavailable !== undefined
                ? `the store cannot answer (${unavailable}) — this says nothing about the packages themselves, so do not re-request them`
                : null,
            missing.length > 0 ? `the pool does not hold: ${missing.join(", ")}` : null,
            collisions.length > 0 ? `a collision refused: ${collisions.join(", ")}` : null,
        ].filter((p) => p !== null);
        super(`The packages of this plan cannot link — ${parts.join("; ")}`);
        this.name = "PlanPackagesMissingError";
    }
}

/** The deps that start the run of a stored plan. */
export type LaunchPlanRunDeps = Pick<
    ExecuteAnalysisToolDeps,
    "pool" | "executeAnalysisWorkflow" | "runAuthorizer" | "runLauncher" | "endDeadRun" | "extendAnalysisFarm" | "logger" | "services" | "runModels"
> & {
    /** Receives the approval of a plan. Absent: the launch emits nothing. */
    readonly provenance?: ProvenanceSeam;
    /**
     * Keeps the approval of a plan, and the end of the paused run that a retry continues. Absent: the host has no log. No later
     * writer keeps the two, thus a host with a log starts a run through `CoreRuntime.approvePlan`, `CoreRuntime.launchPlanRun`,
     * or `CoreRuntime.retryRun`, which have the recorder.
     */
    readonly provRecorder?: ProvFactKeeper;
};

/**
 * The run of a stored plan. `started` is false when this call started nothing: `runId` then names the
 * active run of the plan, or the newest run of the plan when the view of the caller was stale.
 */
export type PlanLaunch = { runId: string; started: boolean };

/**
 * Why a stored plan did not start a run. `store_failed.cause` and `launch_failed.cause` are the
 * values as the failing call gave them, thus a caller that must throw them keeps their class.
 */
export type LaunchPlanRunRefusal =
    | { type: "plan_not_found"; planId: string }
    | { type: "plan_invalid"; planId: string; malformed: boolean; errors: string[] }
    | { type: "agent_unavailable"; planId: string; steps: { stepId: string; agentId: string }[] }
    | { type: "packages_missing"; missing: string[]; collisions: string[]; unavailable?: string }
    | { type: "run_not_found"; runId: string }
    /** The thread of a retry is archived. A launch that is not a retry never gives it. */
    | { type: "thread_not_found" }
    | { type: "not_authorized"; kind: "failed"; transient: boolean; reason: string }
    | { type: "not_authorized"; kind: "credential"; reason: string }
    | { type: "suspended"; reason: string }
    | { type: "template_not_shared"; name: string; owner: string }
    | { type: "store_failed"; cause: unknown }
    | { type: "launch_failed"; cause: unknown }
    /** The scope of the session is not an analysis scope, or it holds an id that the harness refuses. */
    | { type: "scope_refused"; reason: string };

/**
 * Link the packages of the plan into the farm of the analysis, before the
 * run reserves anything. The linked set is the union of the queries of each
 * step. A pool miss and a collision refuse the launch with the spellings.
 * Without a bound seam, the pass returns at once.
 *
 * @returns How many queries reached the seam. Zero says that nothing was
 * checked — an unbound seam, or a plan whose steps declare no package — which
 * is what the launch record must carry to tell a checked launch from an
 * unchecked one.
 */
async function linkPlanPackages(
    extendAnalysisFarm: ExtendAnalysisFarm | undefined,
    analysisId: string,
    planId: string,
    plan: AnalysisPlan,
): Promise<Result<number, LaunchPlanRunRefusal>> {
    if (!extendAnalysisFarm) return ok(0);
    // The union dedupes EQUAL queries only: two entries are one ask when their
    // spelling, their track, and their version are equal. A bare entry beside a
    // qualified entry of one spelling stays two asks, because the bare one
    // carries its own refusal — an absorption would drop the pin of one entry
    // and silence a wrong track.
    const union = new Map<string, PackageQuery>();
    for (const step of plan.steps) {
        for (const entry of step.packages ?? []) {
            const parsed = parseQuery(entry);
            if (parsed.isErr()) {
                // `validatePlan` parsed every entry of this plan already, thus a
                // refusal here means that the two readers disagree.
                return err({
                    type: "plan_invalid",
                    planId,
                    malformed: false,
                    errors: [`Step "${step.id}" carries the package entry "${entry}", which the plan validation should have refused`],
                });
            }
            const query = parsed.value;
            const key = formatQuery(query);
            if (!union.has(key)) union.set(key, query);
        }
    }
    const queries = [...union.values()];
    if (queries.length === 0) return ok(0);
    const linked = await callExtendAnalysisFarm(extendAnalysisFarm, analysisId, queries);
    if (linked.isErr()) {
        // A call that gave no answer is an `unavailable` answer, not a driver
        // error: the planner can act on "the store cannot answer".
        return err({ type: "packages_missing", missing: [], collisions: [], unavailable: linked.error });
    }
    const outcomes = linked.value;
    // An `unavailable` outcome preempts everything: the link pass could not
    // answer at all (an unreadable graph, a locked farm), so a per-package
    // absence list would be a fabrication. One reason covers the batch.
    const unavailable = outcomes.find((o) => o.kind === "unavailable");
    if (unavailable !== undefined) {
        return err({ type: "packages_missing", missing: [], collisions: [], unavailable: unavailable.reason });
    }
    // A seam-supplied detail classifies the miss in host terms (in flight,
    // failed with its reason, never requested), and it rides beside the name
    // so the agent replans from the true state instead of re-asking. A
    // collision's detail names the two pins and what needs each side — the
    // remedy is to drop or re-pin a DEPENDENT, so the refusal must name it.
    const missing = outcomes.filter((o) => o.kind === "absent").map((o) => (o.detail === undefined ? o.spelling : `${o.spelling} — ${o.detail}`));
    // A collision names the two store directories AND the two prefixed forms.
    // One spelling that both tracks hold is the common cause, and the prefix is
    // the remedy that a plan can write. `formatQuery` writes the two forms,
    // thus the refusal quotes the grammar that the plan reads.
    //
    // The prefix carries its CONDITION, because the outcome shape cannot tell
    // the two collisions apart: two versions of one distribution collide too,
    // and a prefix there resolves nothing. An unconditional instruction would
    // send the agent through a second launch that refuses identically.
    const collisions = outcomes
        .filter((o) => o.kind === "collision")
        .map(
            (o) =>
                `${o.spelling} — two store directories claim it, ${o.storeDirs[0]} and ${o.storeDirs[1]}` +
                (o.detail === undefined ? "" : ` (${o.detail})`) +
                `; when the two directories are one spelling in two tracks, name the track in the plan, as ` +
                `${formatQuery({ spelling: o.spelling, track: "python" })} or ${formatQuery({ spelling: o.spelling, track: "r" })}`,
        );
    if (missing.length > 0 || collisions.length > 0) {
        return err({ type: "packages_missing", missing, collisions });
    }
    return ok(queries.length);
}

function planSummary(plan: AnalysisPlan): string {
    return plan.title?.trim() || cutText(plan.analytical_narrative.trim(), 280);
}

/**
 * The executor of each step, from the catalog when the run starts. A step whose agent is not an enabled executor
 * refuses the launch, and the refusal names the step and the agent.
 */
function stepExecutors(resolved: ResolvedCatalog, planId: string, plan: AnalysisPlan): Result<ReadonlyMap<string, ResolvedAgent>, LaunchPlanRunRefusal> {
    const executors = new Map<string, ResolvedAgent>();
    const missing: { stepId: string; agentId: string }[] = [];
    for (const step of plan.steps) {
        const agentId = step.agent ?? "";
        const agent = resolved.agents.get(agentId);
        if (agent?.role !== "executor") {
            missing.push({ stepId: step.id, agentId });
            continue;
        }
        executors.set(agentId, agent);
    }
    return missing.length > 0 ? err({ type: "agent_unavailable", planId, steps: missing }) : ok(executors);
}

function workflowInput(
    planId: string,
    plan: AnalysisPlan,
    args: {
        analysisId: string;
        threadId: string | null;
        runSession: ExecuteAnalysisInput["runSession"];
        launchedBy: string;
        synthesisEnabled: boolean;
        runMode: "plan" | "adhoc";
        setup: RunSetupSnapshot;
        reusedStepRunById?: Readonly<Record<string, string>>;
        endsRunId?: string;
        approval?: ExecuteAnalysisInput["approval"];
    },
): ExecuteAnalysisInput {
    return {
        analysisId: args.analysisId,
        planId,
        planSummary: planSummary(plan),
        threadId: args.threadId,
        steps: plan.steps.map((step) => ({ id: step.id, depends_on: step.depends_on })),
        planStepById: Object.fromEntries(plan.steps.map((step) => [step.id, step])),
        request: plan.request,
        claims: plan.claims,
        agentByStepId: Object.fromEntries(plan.steps.map((step) => [step.id, step.agent ?? ""])),
        setup: args.setup,
        runSession: args.runSession,
        launchedBy: args.launchedBy,
        synthesisEnabled: args.synthesisEnabled,
        runMode: args.runMode,
        // A stored plan with no brief, and an ad hoc plan, give the run agent the request with no latitude to change a step.
        runnerBrief:
            plan.runner_brief ??
            defaultRunnerBrief(plan.request ?? (args.runMode === "plan" ? plan.analytical_narrative : (plan.steps[0]?.question ?? plan.analytical_narrative))),
        reusedStepRunById: args.reusedStepRunById === undefined ? undefined : reusedStepsOfPlan(plan, args.reusedStepRunById),
        endsRunId: args.endsRunId,
        approval: args.approval,
    };
}

/** The plan with only the steps that the run dispatches: each step that a retry did not reuse. */
function unfinishedStepsOf(plan: AnalysisPlan, reused: Readonly<Record<string, string>> | undefined): AnalysisPlan {
    if (reused === undefined) return plan;
    return { ...plan, steps: plan.steps.filter((step) => !Object.hasOwn(reused, step.id)) };
}

/** The reused steps that the plan holds. The ledger of a run also holds the row of the synthesis, which is no plan step. */
function reusedStepsOfPlan(plan: AnalysisPlan, reused: Readonly<Record<string, string>>): Record<string, string> {
    const stepIds = new Set(plan.steps.map((step) => step.id));
    return Object.fromEntries(Object.entries(reused).filter(([stepId]) => stepIds.has(stepId)));
}

/** The completed steps of a run, each mapped to the run that ran it. */
export function completedStepsOf(q: StepRowQuerier, runId: string): ResultAsync<Record<string, string>, DbError> {
    return queryStepsByRun(q, runId).map((steps) =>
        Object.fromEntries(steps.filter((step) => step.status === "completed").map((step) => [step.stepId, step.reusedFromRunId ?? runId])),
    );
}

function parseStoredPlan(raw: unknown, planId: string): Result<AnalysisPlan, Extract<LaunchPlanRunRefusal, { type: "plan_invalid" }>> {
    const parsed = AnalysisPlanSchema.safeParse(raw);
    if (!parsed.success) return err({ type: "plan_invalid", planId, malformed: true, errors: [] });
    const result = validatePlan(parsed.data);
    if (!result.valid) return err({ type: "plan_invalid", planId, malformed: false, errors: result.errors });
    return ok(parsed.data);
}

/** The error that a tool body throws for a stored plan that the parse refused. */
function validateStoredPlan(raw: unknown, planId: string): AnalysisPlan {
    const parsed = parseStoredPlan(raw, planId);
    if (parsed.isErr()) return throwLaunchRefusal(parsed.error, planId);
    return parsed.value;
}

/** How a dropped entry reads to the step agent, in the terms of its own reason. */
const DROP_REASON_TEXT: Record<DroppedPackage["reason"], string> = {
    unparsable: "does not parse",
    absent: "the pool does not hold it",
};

/** The agent and the validated packages of an ad hoc step. */
export type AdHocStep = {
    readonly agentId: string;
    /** The runaway cap of the agent of the step. Absent: the default of a sandbox step. */
    readonly maxSteps?: number;
    /** The validated package entries of the step. Empty is a normal answer. */
    readonly packages: readonly string[];
    /** Every entry that the validation removed, with the reason for the caveat. */
    readonly droppedPackages: readonly DroppedPackage[];
};

/**
 * What the step agent must know about the packages that it did not choose.
 * The conversation agent guessed them, and no person reviewed that guess, thus
 * a drop and an empty list are facts the agent needs before its first import.
 */
function adHocCaveats(step: AdHocStep): string[] {
    const caveats: string[] = [];
    if (step.droppedPackages.length > 0) {
        const drops = step.droppedPackages.map((drop) => `\`${drop.entry}\` (${DROP_REASON_TEXT[drop.reason]})`).join(", ");
        caveats.push(`The launch dropped these package entries: ${drops}.`);
    }
    if (step.packages.length === 0) {
        caveats.push(
            "This step declares no packages, thus the pre-launch link pass linked nothing. Confirm that each library you intend to use imports before you rely on it.",
        );
    }
    return caveats;
}

export function buildAdHocPlan(
    { request, title }: { readonly request: string; readonly title: string },
    step: AdHocStep,
    createdAt = new Date().toISOString(),
): AnalysisPlan {
    const caveats = adHocCaveats(step);
    const plan: AnalysisPlan = {
        title: collapseWhitespace(title),
        analytical_narrative: `Execute one targeted analysis step for the explicit request: ${request}`,
        created_at: createdAt,
        steps: [
            {
                id: "T1S1",
                name: collapseWhitespace(title),
                track: "ad-hoc",
                step_type: "analysis",
                question: request,
                constraints: [
                    "Use the files of the project and the persisted data profile; do not invent missing data.",
                    "Complete only this targeted request; do not expand it into a multi-step plan.",
                ],
                acceptance_criteria: [
                    "Persist every script needed to reproduce the computation.",
                    "Write the files that the request names, with their names and their fields. When it names none, write the result as one file, also when it is one number.",
                    "Provide a direct result summary grounded in the persisted outputs.",
                ],
                caveats: caveats.length > 0 ? caveats : undefined,
                packages: [...step.packages],
                depends_on: [],
                status: "pending",
                agent: step.agentId,
                maxSteps: step.maxSteps ?? DEFAULT_SANDBOX_MAX_STEPS,
            },
        ],
    };
    return AnalysisPlanSchema.parse(plan);
}

/**
 * The targeted presence check of the package names of an ad hoc step, against
 * the same inventory that `list_available_packages` reads.
 *
 * It binds only when the embedder gives an inventory source. The unbound
 * defaults name a container mountpoint, and a host that mounts nothing there
 * would pay a file read on every ad hoc launch to learn nothing — while the
 * validation, with no resolution, already keeps every entry that parses.
 */
function adHocPackageResolver(deps: ExecuteAnalysisToolDeps, analysisId: string): ResolvePackages | undefined {
    if (!deps.farmLockFile && !deps.imagePackagesFile && !deps.readPoolInventory) return undefined;
    const inventory: ListAvailablePackagesDeps = {
        farmLockFile: deps.farmLockFile,
        imagePackagesFile: deps.imagePackagesFile,
        readPoolInventory: deps.readPoolInventory,
    };
    return async (names) => {
        const read = await readInventorySections(inventory, { resourceType: "analysis", resourceId: analysisId });
        // An inventory that cannot answer must not drop a name: the validation
        // keeps every parsed entry, and the link pass judges at launch.
        if (read.kind === "unavailable") return null;
        const answer = queryPackages(read.sections, { names });
        return "checked" in answer ? answer.checked : null;
    };
}

async function persistedAdHocPlan(
    deps: ExecuteAnalysisToolDeps,
    args: { analysisId: string; request: string; title: string; agent: string; packages: readonly string[]; planId: string; session: CatalogSession },
): Promise<AnalysisPlan> {
    // Two calls can give one plan id, thus the person of the call reads the plan: the draft of another person is no plan of this call.
    const own = { analysisId: args.analysisId, viewer: { userId: args.session.identity.user } };
    const existing = unwrapOrThrow(await loadPlan(deps.pool, args.planId, own));
    if (existing) return validateStoredPlan(existing, args.planId);

    const logger = (deps.logger ?? createNoopLogger()).named("execute-analysis-tool").with({ analysisId: args.analysisId });
    const { packages, droppedPackages } = await validateAdHocPackages(args.packages, adHocPackageResolver(deps, args.analysisId), logger);
    const resolved = await resolveOwned(catalogOf(deps.services, ownerOf("executor", args.session), args.session));
    const candidate = buildAdHocPlan(args, {
        agentId: args.agent,
        maxSteps: resolved.agents.get(args.agent)?.defaultMaxSteps,
        packages,
        droppedPackages,
    });
    unwrapOrThrow(
        await upsertPlan(deps.pool, {
            planId: args.planId,
            analysisId: args.analysisId,
            threadId: analysisScopeOf(args.session.scope).threadId,
            adHoc: true,
            plan: candidate,
        }),
    );
    const stored = unwrapOrThrow(await loadPlan(deps.pool, args.planId, own));
    if (!stored) throw new Error(`Internal ad hoc plan ${args.planId} could not be reloaded`);
    return validateStoredPlan(stored, args.planId);
}

type StartRunArgs = {
    readonly session: AgentSession;
    readonly planId: string;
    readonly plan: AnalysisPlan;
    readonly mode: "plan" | "adhoc";
    /** The run of this launch. A rerun of one tool call and a replay of one retry give the same id. */
    readonly runId: string;
    /** The newest run of the plan in the view of the caller. Absent: the launch compares no run. */
    readonly newestRunId?: string | null;
    readonly retriedFromRunId?: string;
    /** The completed steps of the source run of a retry, each mapped to the run that ran it. */
    readonly reusedStepRunById?: Readonly<Record<string, string>>;
    /** The paused run that the transaction of the launch ends. */
    readonly endsRunId?: string;
    readonly approvedAtMs?: number;
};

/** The analysis scope of a launch, or the refusal of a scope that is not an analysis scope or that holds a refused id. */
function launchScopeOf(session: AgentSession): Result<AnalysisScope, LaunchPlanRunRefusal> {
    if (session.scope.kind !== "analysis") return err({ type: "scope_refused", reason: "a run runs only in an analysis scope" });
    const refused = scopeRefusal(session.scope);
    return refused === undefined ? ok(session.scope) : err({ type: "scope_refused", reason: refused });
}

/** What a run keeps of the launch that started it. A second launch with its id is the same launch when each part is equal. */
type LaunchIdentity = {
    readonly runId: string;
    readonly analysisId: string;
    readonly planId: string;
    readonly userId: string;
    readonly threadId: string | null;
    readonly retriedFromRunId: string | null;
};

function isRunOfLaunch(run: CortexRunRow, launch: LaunchIdentity): boolean {
    return (
        run.analysisId === launch.analysisId &&
        run.planId === launch.planId &&
        run.userId === launch.userId &&
        run.retriedFromRunId === launch.retriedFromRunId &&
        // A retry that named no thread starts with no thread when the thread of its source run is archived.
        (run.threadId === launch.threadId || (launch.retriedFromRunId !== null && (run.threadId === null || launch.threadId === null)))
    );
}

/** The run that an earlier delivery of the same launch started, or `null`. A run of a different launch refuses the id. */
function runOfThisLaunch(read: ResultAsync<CortexRunRow | null, DbError>, launch: LaunchIdentity): ResultAsync<CortexRunRow | null, LaunchPlanRunRefusal> {
    return read
        .mapErr((cause): LaunchPlanRunRefusal => ({ type: "store_failed", cause }))
        .andThen((run) =>
            run === null || isRunOfLaunch(run, launch) ? ok(run) : err<never, LaunchPlanRunRefusal>({ type: "run_not_found", runId: launch.runId }),
        );
}

/**
 * The half of a launch that the plan mode and the ad hoc mode share: the snapshot, the link pass, the authorization, and
 * the one transaction that writes the run and starts its workflow. It gives each outcome as a `Result`.
 *
 * The authorization needs the live credential of the caller, which goes into no durable state. Thus it comes before the
 * transaction, and a launch that started no run revokes it.
 */
async function startRun(deps: LaunchPlanRunDeps, args: StartRunArgs): Promise<Result<PlanLaunch, LaunchPlanRunRefusal>> {
    const logger = (deps.logger ?? createNoopLogger()).named("execute-analysis-tool");
    const { session, planId, plan, runId } = args;
    const scope = launchScopeOf(session);
    if (scope.isErr()) return err(scope.error);
    const { analysisId } = scope.value;
    const threadId = scope.value.threadId ?? null;
    const userId = session.identity.user;

    const launchSession = { ...session, runFrame: { runId } };
    const owned = catalogOf(deps.services, ownerOf("executor", launchSession), launchSession);
    const resolved = await resolveOwned(owned);
    // A step that a retry reused does not run again, thus it needs no executor, no template, and no package.
    const runnable = unfinishedStepsOf(plan, args.reusedStepRunById);
    const executors = stepExecutors(resolved, planId, runnable);
    if (executors.isErr()) return err(executors.error);
    // The run builds each agent from this snapshot, thus an edit of the analysis after the launch never changes the run.
    const setup = await snapshotOfRun(owned, resolved, executors.value, runnable.steps, deps.runModels);
    if (setup.isErr()) return err({ type: "template_not_shared", name: setup.error.name, owner: setup.error.owner });

    const linked = await linkPlanPackages(deps.extendAnalysisFarm, analysisId, planId, runnable);
    if (linked.isErr()) return err(linked.error);

    let authorized: Awaited<ReturnType<typeof passGate<AuthorizedRun>>>;
    try {
        authorized = await passGate(
            "RunAuthorizer.authorize",
            deps.runAuthorizer.authorize({
                auth: session.auth,
                scope: scope.value,
                provenance: session.provenance,
                frame: { runId },
                pinnedVersionIds: pinnedVersionIdsOf(setup.value),
            }),
        );
    } catch (cause) {
        logger.error("RunAuthorizer.authorize rejected unexpectedly", { runId, ...logger.errorFields(cause) });
        return err({ type: "not_authorized", kind: "failed", transient: false, reason: "authorization failed" });
    }
    if (authorized.isErr()) {
        const refusal = authorized.error;
        const { reason } = refusal;
        switch (refusal.kind) {
            case "suspended":
                return err({ type: "suspended", reason });
            case "credential":
                return err({ type: "not_authorized", kind: "credential", reason });
            case "failed":
                return err({ type: "not_authorized", kind: "failed", transient: refusal.transient, reason });
            default: {
                const exhaustive: never = refusal;
                return exhaustive;
            }
        }
    }
    const { runSession, mandateId } = authorized.value; // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)

    const identity: LaunchIdentity = { runId, analysisId, planId, userId, threadId, retriedFromRunId: args.retriedFromRunId ?? null };
    const input = workflowInput(planId, plan, {
        analysisId,
        threadId,
        runSession,
        launchedBy: userId,
        synthesisEnabled: true,
        runMode: args.mode,
        setup: setup.value,
        reusedStepRunById: args.reusedStepRunById,
        endsRunId: args.endsRunId,
        approval: args.approvedAtMs === undefined || threadId === null ? undefined : { threadId, atMs: args.approvedAtMs, approvedBy: userId },
    });
    // The thread of the source run can be archived, and a retry never subscribes an archived thread.
    const { endsRunId } = args;
    /** End the paused run as each writer that ends a run does, and give the input with the steps that completed until its lock. */
    const inputAfterEnd = (client: TransactionQuerier): ResultAsync<ExecuteAnalysisInput, DbError | StaleView> =>
        endsRunId === undefined
            ? okAsync(input)
            : endPausedRun(client, { runId: endsRunId, analysisId }, EXTERNAL_CANCEL_REASON)
                  .andThen((ended): ResultAsync<Record<string, string>, DbError | StaleView> => {
                      if (!ended) return errAsync({ type: "newer", runId: endsRunId });
                      return finishRunEnd({ recorder: deps.provRecorder, logger }, client, endsRunId, { reason: EXTERNAL_CANCEL_REASON }).andThen(() =>
                          completedStepsOf(client, endsRunId),
                      );
                  })
                  .map((reused) => ({ ...input, reusedStepRunById: reusedStepsOfPlan(plan, reused) }));
    const retryThread = identity.retriedFromRunId === null || threadId === null ? undefined : { threadId, userId };
    const committed = await deps.runLauncher.launchWith(deps.executeAnalysisWorkflow, { workflowId: runId, endsRunId }, (client) =>
        // Without the lock, a run that starts and ends between the read and the insert is in neither the read nor the index.
        lockForLaunch(client, { analysisId, planId, thread: retryThread })
            .andThen(({ threadIsLive, planExists }): Result<undefined, ThreadGone | PlanGone> => {
                if (!threadIsLive) return err({ type: "thread_not_found" });
                return planExists ? ok(undefined) : err({ type: "plan_not_found", planId });
            })
            .andThen(() => queryNewestPlanRun(client, { analysisId, planId }))
            .andThen((newest): ResultAsync<ExecuteAnalysisInput, DbError | StaleView | ThreadGone | PlanGone> => {
                const stale = args.newestRunId === undefined ? null : staleViewOf(newest?.runId ?? null, args.newestRunId);
                if (stale) return errAsync(stale);
                return inputAfterEnd(client).andThen((launched) =>
                    insertRun(client, {
                        ...identity,
                        workflowName: "executeAnalysis",
                        approvedAt: input.approval === undefined ? undefined : new Date(input.approval.atMs).toISOString(),
                        // The new run is the newest run of its plan, also when the clock of a different host is ahead.
                        startedAt: newest === null ? undefined : new Date(Math.max(Date.now(), Date.parse(newest.startedAt) + 1)).toISOString(),
                        mandateId, // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
                    })
                        .andThen(() => keepApproval(deps.provRecorder, client, { analysisId, runId, planId }, input.approval))
                        .andThen(() => insertRunAgent(client, { runId, analysisId, userId }))
                        .andThen(() => (threadId === null ? okAsync(undefined) : subscribeThread(client, { runId, threadId, mode: "wake" })))
                        .map(() => launched),
                );
            }),
    );
    // The body emits the approval again. This emit covers a run that a person cancels before its body starts.
    const started = (): Result<PlanLaunch, never> => {
        emitApproval(deps.provenance, logger, input);
        logger.info("analysis launched", { analysisId, runId, planId, mode: args.mode, packageQueries: linked.value });
        return ok({ runId, started: true });
    };
    if (committed.isOk()) return started();

    const failure = committed.error;
    if ("op" in failure && isUncertainCommit(failure)) {
        // The lock waits for the end of the transaction whose answer is lost, thus the read tells its outcome.
        const settled = await withTransaction(deps.pool, "execute-analysis.settleLaunch", (client) =>
            lockForLaunch(client, { analysisId, planId }).andThen(() => queryRun(client, runId)),
        );
        if (settled.isErr()) {
            logger.warn("the start of a run is unresolved, and its authorization stays", { runId, ...logger.errorFields(settled.error) });
            return err({ type: "launch_failed", cause: failure });
        }
        if (settled.value !== null && settled.value.mandateId === mandateId) return started(); // oss-core-managed-ok: run-mandate ledger (nullable; OSS leaves null)
    }
    await deliverNotice(logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(runSession, "run-not-started"));

    // An equal launch can win the run id.
    const own = await runOfThisLaunch(queryRun(deps.pool, runId), identity);
    if (own.isErr()) return err(own.error);
    if (own.value !== null) return ok({ runId, started: true });

    if (failure.type === "thread_not_found" || failure.type === "plan_not_found") return err(failure);
    if (failure.type === "newer" || failure.type === "missing") {
        if (failure.type === "newer" && args.retriedFromRunId === undefined) await subscribeLauncher(deps, session, failure.runId);
        return refuseStaleView(failure);
    }
    if (failure.type !== "constraint_violation" || failure.constraint !== "idx_cortex_runs_active_plan") return err({ type: "launch_failed", cause: failure });
    const active = await queryActiveRun(deps.pool, analysisId, planId);
    if (active.isErr()) return err({ type: "store_failed", cause: active.error });
    // The run that held the slot ended before this read, thus the collision stays the cause.
    if (active.value === null) return err({ type: "store_failed", cause: failure });
    if (args.retriedFromRunId === undefined) await subscribeLauncher(deps, session, active.value.runId);
    return ok({ runId: active.value.runId, started: false });
}

function keepApproval(
    recorder: ProvFactKeeper | undefined,
    client: TransactionQuerier,
    launch: { readonly analysisId: string; readonly runId: string; readonly planId: string },
    approval: ExecuteAnalysisInput["approval"],
): ResultAsync<void, DbError> {
    if (recorder === undefined || approval === undefined) return okAsync(undefined);
    const { threadId, approvedBy, atMs } = approval;
    return recorder.recordIn(client, [{ type: "plan_approved", ...launch, threadId, userId: approvedBy, atMs }]);
}

/**
 * Subscribe the thread of the launch to a run of the plan with the mode `wake`, thus the run puts its events into the
 * inbox of the thread. The lock excludes a purge, which deletes the subscriptions before the run. A failed write costs
 * the items of the run, never the launch.
 */
async function subscribeLauncher(deps: LaunchPlanRunDeps, session: AgentSession, runId: string): Promise<void> {
    const { analysisId, threadId } = analysisScopeOf(session.scope);
    if (threadId === undefined) return;
    const subscribed = await withTransaction(deps.pool, "execute-analysis.subscribeLauncher", (client) =>
        lockAnalysis(client, analysisId).andThen(() => subscribeThread(client, { runId, threadId, mode: "wake" })),
    );
    if (subscribed.isErr()) {
        const logger = (deps.logger ?? createNoopLogger()).named("execute-analysis-tool");
        logger.warn("the thread of a launch did not subscribe to its run", { runId, threadId, op: subscribed.error.op });
    }
}

type ThreadGone = { readonly type: "thread_not_found" };
type PlanGone = { type: "plan_not_found"; planId: string };

/** A caller whose view of the plan does not match the newest run: `runId` is the newest run, or the run that a plan without a run was said to have. */
type StaleView = { type: "newer"; runId: string } | { type: "missing"; runId: string };

function staleViewOf(newest: string | null, seen: string | null): StaleView | null {
    if (newest !== null) return newest === seen ? null : { type: "newer", runId: newest };
    return seen === null ? null : { type: "missing", runId: seen };
}

/** A stale view starts nothing: it gives the newest run with `started: false`, or `run_not_found` when the plan has no run. */
function refuseStaleView(view: StaleView): Result<PlanLaunch, LaunchPlanRunRefusal> {
    return view.type === "newer" ? ok({ runId: view.runId, started: false }) : err({ type: "run_not_found", runId: view.runId });
}

/** A retry accepts a run that ended with no full result: failed, partial, or canceled. */
export function isRetryableRunStatus(status: RunStatus): boolean {
    return RETRYABLE_RUN_STATUSES.includes(status);
}

/**
 * `newestRunId` is the newest run of the plan that the caller saw, or `null` when the caller saw no run.
 * Without it, the launch compares no run. `runId` is the id of the run that this launch starts, and a
 * second launch with the same id gives that run. Without it, the launch takes a random id.
 */
export type LaunchPlanRunInput = {
    session: AgentSession;
    planId: string;
    newestRunId?: string | null;
    runId?: string;
    /** The time at which a person approved the plan. The body of the run then emits the approval before its start. */
    approvedAtMs?: number;
};

/** The retry of a run: the run that it replaces, and each completed step of it, mapped to the run that ran the step. */
export type RetryOfRun = {
    readonly retriedFromRunId: string;
    readonly reusedStepRunById: Readonly<Record<string, string>>;
    /** The run that it replaces, when that run is paused. The launch ends it, or starts nothing. */
    readonly endsRunId?: string;
};

async function launchStoredPlan(deps: LaunchPlanRunDeps, input: LaunchPlanRunInput, retry?: RetryOfRun): Promise<Result<PlanLaunch, LaunchPlanRunRefusal>> {
    const { session, planId, newestRunId } = input;
    const scope = launchScopeOf(session);
    if (scope.isErr()) return err(scope.error);
    const { analysisId } = scope.value;

    const raw = await loadPlan(deps.pool, planId, { analysisId, viewer: { userId: session.identity.user } });
    if (raw.isErr()) return err({ type: "store_failed", cause: raw.error });
    if (!raw.value) return err({ type: "plan_not_found", planId });
    const plan = parseStoredPlan(raw.value, planId);
    if (plan.isErr()) return err(plan.error);

    const runId = input.runId ?? randomUUID();
    const identity: LaunchIdentity = {
        runId,
        analysisId,
        planId,
        userId: session.identity.user,
        threadId: scope.value.threadId ?? null,
        retriedFromRunId: retry?.retriedFromRunId ?? null,
    };
    if (input.runId !== undefined) {
        const own = await runOfThisLaunch(queryRun(deps.pool, runId), identity);
        if (own.isErr()) return err(own.error);
        if (own.value !== null) return ok({ runId, started: true });
    }

    if (newestRunId !== undefined) {
        const newest = await queryNewestPlanRun(deps.pool, { analysisId, planId });
        if (newest.isErr()) return err({ type: "store_failed", cause: newest.error });
        const stale = staleViewOf(newest.value?.runId ?? null, newestRunId);
        if (stale) {
            if (stale.type === "newer") await subscribeLauncher(deps, session, stale.runId);
            return refuseStaleView(stale);
        }
    }

    const active = await queryActiveRun(deps.pool, analysisId, planId);
    if (active.isErr()) return err({ type: "store_failed", cause: active.error });
    if (active.value && active.value.runId !== retry?.endsRunId) {
        // An equal launch committed the run of this id after the read of the run above.
        if (active.value.runId === runId) return isRunOfLaunch(active.value, identity) ? ok({ runId, started: true }) : err({ type: "run_not_found", runId });
        if (!(await deps.endDeadRun(active.value.runId, session))) {
            if (retry === undefined) await subscribeLauncher(deps, session, active.value.runId);
            return ok({ runId: active.value.runId, started: false });
        }
    }

    return startRun(deps, {
        session,
        planId,
        plan: plan.value,
        mode: "plan",
        runId,
        newestRunId,
        approvedAtMs: input.approvedAtMs,
        ...retry,
    });
}

/**
 * Start the run of a stored plan. It reads the plan under the analysis of the session, validates it,
 * compares the newest run of the plan with `newestRunId`, links its packages, authorizes the run, and
 * commits the run with the start of its workflow. It gives the run id, or the refusal, and it emits no chat
 * part. `started` is false when this call started nothing: a run of the plan was already active, or the
 * newest run of the plan is not the run that the caller saw. `runId` then names that run.
 *
 * This is an API boundary: a host calls it outside a tool body, thus no outcome above rejects the
 * promise.
 */
export function launchPlanRun(deps: LaunchPlanRunDeps, input: LaunchPlanRunInput): ResultAsync<PlanLaunch, LaunchPlanRunRefusal> {
    return new ResultAsync(launchStoredPlan(deps, input));
}

/** Start the run of a retry. It never subscribes the thread of the caller to a run of a different launch. */
export function launchRetryPlanRun(
    deps: LaunchPlanRunDeps,
    input: { readonly session: AgentSession; readonly planId: string; readonly runId: string } & RetryOfRun,
): ResultAsync<PlanLaunch, LaunchPlanRunRefusal> {
    const { session, planId, runId, ...retry } = input;
    return new ResultAsync(launchStoredPlan(deps, { session, planId, runId }, retry));
}

/** Throw the error that the tool body threw before the launch gave a `Result`. */
function throwLaunchRefusal(refusal: Exclude<LaunchPlanRunRefusal, { type: "not_authorized" | "suspended" }>, planId: string): never {
    switch (refusal.type) {
        case "run_not_found":
            throw new Error(`Plan ${planId} has no run ${refusal.runId}`);
        case "plan_not_found":
            throw new PlanNotFoundError(refusal.planId);
        case "plan_invalid":
            throw refusal.malformed ? new PlanMalformedError(refusal.planId) : new PlanValidationError(refusal.planId, refusal.errors);
        case "agent_unavailable":
            throw new PlanAgentUnavailableError(refusal.planId, refusal.steps);
        case "packages_missing":
            throw new PlanPackagesMissingError(refusal.missing, refusal.collisions, refusal.unavailable);
        case "template_not_shared":
            throw new PlanTemplateNotSharedError(refusal.name, refusal.owner);
        case "store_failed":
            return unwrapOrThrow(err(refusal.cause));
        case "launch_failed":
            throw new Error("The run did not start, and nothing is running. Launch it again.", { cause: refusal.cause });
        case "thread_not_found":
            throw new Error("The thread of the run is not there any more.");
        case "scope_refused":
            throw new Error(`The run was refused: ${refusal.reason}.`);
        default: {
            const unreachable: never = refusal;
            return unreachable;
        }
    }
}

/**
 * The launch tool of a chat turn. `executors` is the list of the enabled executors when the turn starts, thus the
 * ad hoc `agent` field names each agent that a step can run on now.
 */
export function createExecuteAnalysisTool(
    deps: ExecuteAnalysisToolDeps,
    executors: readonly PlannerAgentMeta[],
): Tool<ExecuteAnalysisToolInput, { runId: string; agent: string; status: "in_progress" }> {
    const inputSchema = inputSchemaFor(executors);
    return defineTool({
        id: "execute_analysis",
        description:
            "Launch analysis computation asynchronously. Use mode=plan with the planId only after the user approved that stored plan. " +
            "Use mode=adhoc with the user's exact targeted computational request when they explicitly asked to run/compute/test/compare it; " +
            "that explicit request is consent and needs no synthetic-plan approval. If computation is merely your suggestion, ask first. " +
            "An ad hoc step runs on `analyst` unless `agent` names another agent, and it links the `packages` that you name. " +
            "Returns runId with status=in_progress, and the handle of the run agent that owns the run. Its asks, its notes, and its report arrive in this conversation as notifications. " +
            "Send a question of why, or a change for the run, to the run agent with send_to_agent. " +
            "A plan that already has an active run returns that run, so a second run of one plan does not start. " +
            "The launch fails with an error, and no run starts, when the plan is not found or fails validation, when a package of the plan cannot link, when a template of the plan is not shared with the user, or when the run is not authorized.",
        inputSchema,
        view: {
            input: (input) => input,
            error: true,
        },
        // The mode is what a user most needs to see here — an approved plan
        // running is a different event from an ad hoc request.
        describeCall: (input) => (input.mode === "plan" ? `plan ${input.planId ?? ""}` : `ad hoc: ${input.title ?? ""}`),
        execute: async (input, ctx) => {
            const { analysisId } = analysisScopeOf(ctx.session.scope);
            let planId: string;
            if (input.mode === "plan") {
                if (input.planId === undefined) throw new Error("plan mode requires planId");
                planId = input.planId;
            } else {
                planId = adHocPlanId(analysisId, ctx.invocationId);
            }
            const emitRunCard = async (runId: string): Promise<void> => {
                const card = await buildRunCardData(deps.pool, { planId, analysisId, runId }).unwrapOr(null);
                if (card) await ctx.emit({ type: "data-run-card", source: ctx.session.provenance, data: card });
            };

            const launch = async (): Promise<Result<PlanLaunch, LaunchPlanRunRefusal>> => {
                if (input.mode === "plan") {
                    const callKey = durableCallKey(ctx.invocationId);
                    return launchPlanRun(deps, { session: ctx.session, planId, runId: callKey === undefined ? undefined : callRunId(callKey) });
                }
                if (input.request === undefined || input.title === undefined) throw new Error("adhoc mode requires request and title");
                const plan = await persistedAdHocPlan(deps, {
                    analysisId,
                    request: input.request,
                    title: input.title,
                    agent: input.agent ?? AD_HOC_DEFAULT_AGENT_ID,
                    packages: input.packages ?? [],
                    planId,
                    session: ctx.session,
                });
                const runId = adHocRunId(analysisId, ctx.invocationId);
                const own = await runOfThisLaunch(queryRun(deps.pool, runId), {
                    runId,
                    analysisId,
                    planId,
                    userId: ctx.session.identity.user,
                    threadId: analysisScopeOf(ctx.session.scope).threadId ?? null,
                    retriedFromRunId: null,
                });
                if (own.isErr()) return err(own.error);
                if (own.value !== null) return ok({ runId, started: true });
                return startRun(deps, { session: ctx.session, planId, plan, mode: "adhoc", runId });
            };
            const launched = await launch();
            if (launched.isErr()) {
                const refusal = launched.error;
                if (refusal.type === "suspended") return err({ error: `The host refused the run: ${refusal.reason}`, retryable: false });
                if (refusal.type === "not_authorized")
                    return err({
                        error: `The run was not authorized: ${refusal.reason}`,
                        retryable: refusal.kind === "failed" && refusal.transient,
                    });
                return throwLaunchRefusal(refusal, planId);
            }

            await emitRunCard(launched.value.runId);
            return ok({ runId: launched.value.runId, agent: runAgentHandleOf(launched.value.runId), status: "in_progress" as const });
        },
    });
}
