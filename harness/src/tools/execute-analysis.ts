/**
 * Unified async edge for approved plans and explicitly requested one-step ad
 * hoc analyses. Both modes launch the ordinary executeAnalysis workflow.
 */

import { randomUUID } from "node:crypto";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { type Connectable, tryQuery, withTransaction, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { errorNameOf } from "../lib/thrown.js";
import type { Querier } from "../state/db.js";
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
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { subscribeThread } from "../state/run-subscriptions.js";
import { insertRunAgent } from "../state/agent-instances.js";
import { defaultRunnerBrief, runAgentHandleOf } from "../agents/run-agent.js";
import type { RunLauncher } from "../execution/run-launcher.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { deliverNotice, passGate } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { buildRunCardData } from "../memory/card-builders.js";
import { bindSessionEmit, type ProvenanceSeam, type SessionProvenanceEvent } from "../provenance/seam.js";
import { formatQuery, parseQuery, type PackageQuery } from "../sandbox/package-identity.js";
import type { ExtendAnalysisFarm } from "../sandbox/types.js";
import { AnalysisPlanSchema, type AnalysisPlan } from "../schemas/workflow-state.js";
import { validatePlan } from "../schemas/validate-plan.js";
import {
    RunDedupCollisionError,
    abortRunLaunchIntent,
    deleteRunLaunchIntent,
    insertRun,
    loadPlan,
    queryActiveRun,
    queryNewestPlanRun,
    queryRun,
    queryRunWorkflowExists,
    reserveRunById,
    saveRunLaunchIntent,
    updateRunStatus,
    upsertPlan,
    type RunLaunchApproval,
    type RunStatus,
} from "../state/index.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../workflows/execute-analysis.js";
import { validateAdHocPackages, type DroppedPackage, type ResolvePackages } from "./ad-hoc-packages.js";
import { adHocPlanId, adHocRunId, callRunId, durableCallKey } from "./analysis-invocation.js";
import { defineTool, type Tool } from "./define-tool.js";
import { queryPackages, readInventorySections, type ListAvailablePackagesDeps } from "./sandbox/list-available-packages.js";
import { callExtendAnalysisFarm } from "./sandbox/link-packages.js";

import { PLAN_ID_RE } from "../contracts/schemas/chat-parts.js";
import { collapseWhitespace } from "../lib/text.js";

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

function isDedupCollision(err: unknown): boolean {
    return err instanceof RunDedupCollisionError || errorNameOf(err) === "RunDedupCollisionError";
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
    "pool" | "executeAnalysisWorkflow" | "runAuthorizer" | "runLauncher" | "extendAnalysisFarm" | "logger" | "services" | "runModels"
> & {
    /** Optional provenance sink so an approval launch emits `approve-plan` before deleting the launch intent. */
    readonly provenance?: ProvenanceSeam;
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
    | { type: "not_authorized"; kind: "failed"; transient: boolean; reason: string }
    | { type: "not_authorized"; kind: "credential"; reason: string }
    | { type: "suspended"; reason: string }
    | { type: "template_not_shared"; name: string; owner: string }
    | { type: "store_failed"; cause: unknown }
    | { type: "launch_failed"; cause: unknown }
    /** The scope of the session is not an analysis scope, or it holds an id that the harness refuses. */
    | { type: "scope_refused"; reason: string };

/** Refusals of a retry launch, adding live eligibility and thread ownership checks inside the reservation transaction. */
export type RetryLaunchRefusal =
    | LaunchPlanRunRefusal
    | { type: "run_not_failed"; runId: string; status: RunStatus }
    | { type: "thread_not_found" }
    | { type: "not_thread_owner" };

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
    return plan.title?.trim() || plan.analytical_narrative.trim().slice(0, 280);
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
        synthesisEnabled: boolean;
        runMode: "plan" | "adhoc";
        setup: RunSetupSnapshot;
        reusedStepRunById?: Readonly<Record<string, string>>;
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
        synthesisEnabled: args.synthesisEnabled,
        runMode: args.runMode,
        // A stored plan with no brief, and an ad hoc plan, give the run agent the request with no latitude to change a step.
        runnerBrief:
            plan.runner_brief ??
            defaultRunnerBrief(plan.request ?? (args.runMode === "plan" ? plan.analytical_narrative : (plan.steps[0]?.question ?? plan.analytical_narrative))),
        reusedStepRunById: args.reusedStepRunById === undefined ? undefined : reusedStepsOfPlan(plan, args.reusedStepRunById),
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
                name: "Ad hoc analysis",
                track: "ad-hoc",
                step_type: "analysis",
                question: request,
                constraints: [
                    "Use the staged analysis inputs and persisted data profile; do not invent missing data.",
                    "Complete only this targeted request; do not expand it into a multi-step plan.",
                ],
                acceptance_criteria: [
                    "Persist every script needed to reproduce the computation.",
                    "Persist machine-readable result file(s), even when the answer is a single scalar.",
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
    const existing = unwrapOrThrow(await loadPlan(deps.pool, args.planId, { analysisId: args.analysisId }));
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
    unwrapOrThrow(await upsertPlan(deps.pool, { planId: args.planId, analysisId: args.analysisId, plan: candidate }));
    const stored = unwrapOrThrow(await loadPlan(deps.pool, args.planId, { analysisId: args.analysisId }));
    if (!stored) throw new Error(`Internal ad hoc plan ${args.planId} could not be reloaded`);
    return validateStoredPlan(stored, args.planId);
}

type LaunchTailArgs<E = LaunchPlanRunRefusal> = {
    session: AgentSession;
    planId: string;
    plan: AnalysisPlan;
    mode: "plan" | "adhoc";
    /** The run of this launch. A rerun of one tool call gives the same id. */
    runId: string;
    /** Whether to subscribe the caller's thread when an existing run already holds the plan slot. Default: true. */
    subscribeOnExisting?: boolean;
    /** The completed steps of the source run of a retry, each mapped to the run that ran it. */
    reusedStepRunById?: Readonly<Record<string, string>>;
    /** Optional plan-approval metadata persisted alongside the launch intent so boot recovery emits `approve-plan` idempotently. */
    approval?: RunLaunchApproval;
    /**
     * Reserves the row of `runId`, or finds the row that a first attempt of the same call reserved. A
     * different run id names the run that holds the slot of the plan.
     */
    reserve: (frame: { analysisId: string; threadId: string | null; userId: string }) => Promise<Result<PlanLaunch, E>>;
};

/**
 * The half of a launch that the plan mode and the ad hoc mode share: the link pass, the reservation,
 * the authorization, and the workflow start. It gives each outcome as a `Result`.
 *
 * A launch of the run of this call always authorizes and starts, also when its row exists. A rerun of
 * the call can come after the reservation and before the start, and the launcher starts one workflow for
 * each run id. A rerun after the start mints a second mandate that no run uses.
 */
/** The analysis scope of a launch, or the refusal of a scope that is not an analysis scope or that holds a refused id. */
function launchScopeOf(session: AgentSession): Result<AnalysisScope, LaunchPlanRunRefusal> {
    if (session.scope.kind !== "analysis") return err({ type: "scope_refused", reason: "a run runs only in an analysis scope" });
    const refused = scopeRefusal(session.scope);
    return refused === undefined ? ok(session.scope) : err({ type: "scope_refused", reason: refused });
}

async function launchReservedRun<E = LaunchPlanRunRefusal>(
    deps: LaunchPlanRunDeps,
    args: LaunchTailArgs<E>,
): Promise<Result<PlanLaunch, LaunchPlanRunRefusal | E>> {
    const logger = (deps.logger ?? createNoopLogger()).named("execute-analysis-tool");
    const { session, planId, plan } = args;
    const scope = launchScopeOf(session);
    if (scope.isErr()) return err(scope.error);
    const { analysisId } = scope.value;
    const threadId = scope.value.threadId ?? null;

    // The link pass comes before the run reserves anything, thus a pool
    // miss leaves no run row and no revoked authorization behind.
    const launchSession = { ...session, runFrame: { runId: args.runId } };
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
    const packageQueries = linked.value;

    const reservation = await args.reserve({ analysisId, threadId, userId: session.identity.user });
    if (reservation.isErr()) return err(reservation.error);
    // A different run holds the slot of the plan, or the view of the caller is stale: this call starts nothing.
    if (reservation.value.runId !== args.runId) {
        if (args.subscribeOnExisting !== false) await subscribeLauncher(deps, session, reservation.value.runId);
        return reservation;
    }
    const runId = args.runId;

    let authorized: Awaited<ReturnType<typeof passGate<ExecuteAnalysisInput["runSession"]>>>;
    try {
        authorized = await passGate(
            "RunAuthorizer.authorize",
            deps.runAuthorizer.authorize({
                auth: session.auth,
                scope: session.scope,
                provenance: session.provenance,
                frame: { runId },
                pinnedVersionIds: pinnedVersionIdsOf(setup.value),
            }),
        );
    } catch (cause) {
        logger.error("RunAuthorizer.authorize rejected unexpectedly", { runId, ...logger.errorFields(cause) });
        await updateRunStatus(deps.pool, runId, "failed", "authorization failed").match(
            () => {},
            () => {},
        );
        return err({ type: "not_authorized", kind: "failed", transient: false, reason: "authorization failed" });
    }
    if (authorized.isErr()) {
        // The refusal ends the run before a workflow exists, thus the reserved row must not stay `running`. No work
        // exists yet, thus a refusal with the suspend flag does not pause, and it marks no analysis.
        const refusal = authorized.error;
        const { reason } = refusal;
        await updateRunStatus(deps.pool, runId, "failed", reason).match(
            () => {},
            () => {},
        );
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
    const runSession = authorized.value;

    const wfInput = workflowInput(planId, plan, {
        analysisId,
        threadId,
        runSession,
        synthesisEnabled: true,
        runMode: args.mode,
        setup: setup.value,
        reusedStepRunById: args.reusedStepRunById,
    });
    const savedIntent = await saveRunLaunchIntent(deps.pool, runId, wfInput, {
        ownerExecutorId: DBOS.executorID,
        approval: args.approval,
    });
    if (savedIntent.isErr()) {
        await deliverNotice(logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(runSession, "workflow-start-failed"));
        await updateRunStatus(deps.pool, runId, "failed", "launch intent persistence failed").match(
            () => {},
            (error) => logger.warn("the failed status of a run whose intent save failed was not written", { runId, ...logger.errorFields(error) }),
        );
        return err({ type: "launch_failed", cause: savedIntent.error });
    }
    try {
        await deps.runLauncher.launch(deps.executeAnalysisWorkflow, { workflowId: runId }, wfInput);
    } catch (cause) {
        // Atomically delete the intent and fail `cortex_runs` (when still `running`) BEFORE
        // revoking authorization. If the DB compensation itself fails (e.g. transient Postgres outage),
        // skip revocation so boot recovery does not resume a run whose mandate was revoked.
        const aborted = await abortRunLaunchIntent(deps.pool, runId, "workflow start failed");
        if (aborted.isErr()) {
            logger.warn("could not abort launch intent after workflow start failure; skipping revoke so boot recovery remains valid", {
                runId,
                ...logger.errorFields(aborted.error),
            });
        } else if (aborted.value) {
            await deliverNotice(logger, "RunAuthorizer.revoke", deps.runAuthorizer.revoke(runSession, "workflow-start-failed"));
        } else {
            // The start can throw after its workflow row commits: the run then lives, and its approval is a fact.
            const launched = await queryRunWorkflowExists(deps.pool, runId);
            if (launched.isOk() && launched.value) {
                await settleStartedLaunch(deps, logger, { analysisId, planId, runId, approval: args.approval });
            } else {
                logger.warn("run is no longer running after launch error; skipping revoke", { runId });
            }
        }
        return err({ type: "launch_failed", cause });
    }

    await settleStartedLaunch(deps, logger, { analysisId, planId, runId, approval: args.approval });
    logger.info("analysis launched", { analysisId, runId, planId, mode: args.mode, packageQueries });
    return ok({ runId, started: true });
}

/**
 * Emit the `approve-plan` of a started run, and then delete its launch intent. A SIGKILL between the two leaves
 * `approval_json` in Postgres, thus the next boot of this executor emits the approval again.
 */
async function settleStartedLaunch(
    deps: LaunchPlanRunDeps,
    logger: Logger,
    params: { analysisId: string; planId: string; runId: string; approval: RunLaunchApproval | undefined },
): Promise<void> {
    const { analysisId, planId, runId, approval } = params;
    if (approval !== undefined) {
        const baseEvent = { analysisId, threadId: approval.threadId, planId, runId, atMs: approval.approvedAtMs, approvedBy: approval.approvedBy };
        const event: SessionProvenanceEvent =
            approval.actorId === undefined ? { type: "approve-plan", ...baseEvent } : { type: "approve-plan", ...baseEvent, actorId: approval.actorId };
        bindSessionEmit(deps.provenance, logger)(event);
    }
    await deleteRunLaunchIntent(deps.pool, runId).match(
        () => {},
        (error) => logger.warn("could not remove launch intent after workflow start", { runId, ...logger.errorFields(error) }),
    );
}

/** Subscribe the thread of a launch to its run with the mode `wake`, in the transaction of the reservation. */
function subscribeLaunchingThread(client: TransactionQuerier, runId: string, threadId: string | null): ResultAsync<void, DbError> {
    return threadId === null ? okAsync(undefined) : subscribeThread(client, { runId, threadId, mode: "wake" });
}

/**
 * Subscribe the thread of the launch to its run with the mode `wake`, thus the run puts its events into the inbox of the
 * thread. A failed write costs the items of the run, never the launch.
 */
async function subscribeLauncher(deps: LaunchPlanRunDeps, session: AgentSession, runId: string): Promise<void> {
    const { threadId } = analysisScopeOf(session.scope);
    if (threadId === undefined) return;
    const subscribed = await subscribeThread(deps.pool, { runId, threadId, mode: "wake" });
    if (subscribed.isErr()) {
        const logger = (deps.logger ?? createNoopLogger()).named("execute-analysis-tool");
        logger.warn("the thread of a launch did not subscribe to its run", { runId, threadId, op: subscribed.error.op });
    }
}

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
    return status === "failed" || status === "partial" || status === "canceled";
}

type PlanSlot = { type: "reserved" } | { type: "stale"; view: StaleView } | { type: "refused"; refusal: RetryLaunchRefusal };

type RetryLineageOutcome = { readonly ok: true; readonly threadId: string | null } | { readonly ok: false; readonly refusal: RetryLaunchRefusal };

function checkRetryLineageInTx(
    client: TransactionQuerier,
    args: {
        analysisId: string;
        planId: string;
        runId: string;
        retriedFromRunId: string;
        threadId: string | null;
        explicitThread: boolean;
        userId: string;
    },
): ResultAsync<RetryLineageOutcome, DbError> {
    if (args.retriedFromRunId === args.runId) {
        return okAsync({ ok: false, refusal: { type: "run_not_found", runId: args.retriedFromRunId } });
    }
    return tryQuery("execute-analysis.checkRetryParent", async () => {
        const { rows } = await client.query<{ analysis_id: string; status: RunStatus; plan_id: string | null }>(
            "SELECT analysis_id, status, plan_id FROM cortex_runs WHERE run_id = $1 FOR SHARE",
            [args.retriedFromRunId],
        );
        return rows[0] ?? null;
    }).andThen((parent): ResultAsync<RetryLineageOutcome, DbError> => {
        if (parent === null || parent.analysis_id !== args.analysisId || parent.plan_id !== args.planId) {
            return okAsync({ ok: false, refusal: { type: "run_not_found", runId: args.retriedFromRunId } });
        }
        if (!isRetryableRunStatus(parent.status)) {
            return okAsync({ ok: false, refusal: { type: "run_not_failed", runId: args.retriedFromRunId, status: parent.status } });
        }
        if (args.threadId === null) return okAsync({ ok: true, threadId: null });
        return tryQuery("execute-analysis.checkRetryThread", async () => {
            const { rows } = await client.query<{ analysis_id: string; user_id: string | null; deleted_at: string | null }>(
                "SELECT analysis_id, user_id, deleted_at FROM cortex_analysis_threads WHERE thread_id = $1 FOR SHARE",
                [args.threadId],
            );
            return rows[0] ?? null;
        }).map((thread): RetryLineageOutcome => {
            if (thread === null || thread.deleted_at !== null || thread.analysis_id !== args.analysisId) {
                return args.explicitThread ? { ok: false, refusal: { type: "thread_not_found" } } : { ok: true, threadId: null };
            }
            if (thread.user_id !== args.userId) {
                return args.explicitThread ? { ok: false, refusal: { type: "not_thread_owner" } } : { ok: true, threadId: null };
            }
            return { ok: true, threadId: args.threadId };
        });
    });
}

function lockPlanLaunch(client: TransactionQuerier, planId: string): ResultAsync<void, DbError> {
    return tryQuery("execute-analysis.lockPlanLaunch", () => client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`plan-launch:${planId}`])).map(
        () => undefined,
    );
}

/**
 * Reserve the run `runId` for a plan under the lock of the plan, thus the reservations of one plan occur
 * one after the other. A row of `runId` that exists is the reservation of a first attempt of the same
 * call. A caller with a `newestRunId` reserves nothing when the newest run of the plan is a different run.
 * The new row starts after the newest start, thus it is the newest run of the plan. A concurrent launch of
 * the same plan can hold the active-plan slot, and its run is the answer.
 */
async function reservePlanRun(
    deps: LaunchPlanRunDeps,
    args: {
        analysisId: string;
        threadId: string | null;
        explicitThread?: boolean;
        userId: string;
        planId: string;
        runId: string;
        newestRunId?: string | null;
        retriedFromRunId?: string;
    },
): Promise<Result<PlanLaunch, RetryLaunchRefusal>> {
    const { runId } = args;
    try {
        const reserved = await withTransaction(deps.pool, "execute-analysis.reservePlanRun", (client) =>
            lockPlanLaunch(client, args.planId)
                .andThen(() => queryRun(client, runId))
                .andThen((own): ResultAsync<{ slot: PlanSlot; effectiveThreadId: string | null }, DbError> => {
                    if (own !== null && args.retriedFromRunId === undefined) return okAsync({ slot: { type: "reserved" }, effectiveThreadId: args.threadId });
                    const checkLineage: ResultAsync<RetryLineageOutcome, DbError> =
                        args.retriedFromRunId === undefined
                            ? okAsync({ ok: true, threadId: args.threadId })
                            : checkRetryLineageInTx(client, {
                                  analysisId: args.analysisId,
                                  planId: args.planId,
                                  runId,
                                  retriedFromRunId: args.retriedFromRunId,
                                  threadId: args.threadId,
                                  explicitThread: args.explicitThread ?? true,
                                  userId: args.userId,
                              });
                    return checkLineage.andThen((lineage): ResultAsync<{ slot: PlanSlot; effectiveThreadId: string | null }, DbError> => {
                        if (!lineage.ok) return okAsync({ slot: { type: "refused", refusal: lineage.refusal }, effectiveThreadId: null });
                        const effectiveThreadId = lineage.threadId;
                        return queryNewestPlanRun(client, { analysisId: args.analysisId, planId: args.planId }).andThen(
                            (newest): ResultAsync<{ slot: PlanSlot; effectiveThreadId: string | null }, DbError> => {
                                const stale = args.newestRunId === undefined ? null : staleViewOf(newest?.runId ?? null, args.newestRunId);
                                if (stale) return okAsync({ slot: { type: "stale", view: stale }, effectiveThreadId });
                                const startedAt = newest === null ? undefined : new Date(Math.max(Date.now(), Date.parse(newest.startedAt) + 1)).toISOString();
                                return insertRun(client, {
                                    runId,
                                    analysisId: args.analysisId,
                                    threadId: effectiveThreadId,
                                    workflowName: "executeAnalysis",
                                    planId: args.planId,
                                    userId: args.userId,
                                    startedAt,
                                    retriedFromRunId: args.retriedFromRunId ?? null,
                                }).map((): { slot: PlanSlot; effectiveThreadId: string | null } => ({
                                    slot: { type: "reserved" },
                                    effectiveThreadId,
                                }));
                            },
                        );
                    });
                })
                // The run agent and the subscription of the thread commit with the row of the run, thus the run never ends unseen.
                .andThen(({ slot, effectiveThreadId }) =>
                    slot.type === "reserved"
                        ? insertRunAgent(client, { runId, analysisId: args.analysisId, userId: args.userId })
                              .andThen(() => subscribeLaunchingThread(client, runId, effectiveThreadId))
                              .map(() => slot)
                        : okAsync(slot),
                ),
        );
        if (reserved.isErr()) return err({ type: "store_failed", cause: reserved.error });
        if (reserved.value.type === "refused") return err(reserved.value.refusal);
        if (reserved.value.type === "stale") return refuseStaleView(reserved.value.view);
        return ok({ runId, started: true });
    } catch (cause) {
        // `insertRun` rejects its promise on a collision of the active-plan index, and on nothing else. The
        // transaction is rolled back and released by now, so the read goes to the pool.
        if (!isDedupCollision(cause)) return err({ type: "store_failed", cause });
        const active = await queryActiveRun(deps.pool, args.analysisId, args.planId);
        if (active.isErr()) return err({ type: "store_failed", cause: active.error });
        // The slot was free again when the read ran, so no run holds it and the collision stays the cause.
        if (!active.value) return err({ type: "store_failed", cause });
        return ok({ runId: active.value.runId, started: false });
    }
}

/**
 * Reserve the run of an ad hoc call under its deterministic id, and treat a reservation that exists
 * as a redelivery of the same call.
 */
async function reserveAdHocRun(
    deps: LaunchPlanRunDeps,
    args: { analysisId: string; threadId: string | null; userId: string; planId: string; runId: string },
): Promise<Result<PlanLaunch, LaunchPlanRunRefusal>> {
    try {
        const reservation = await withTransaction(deps.pool, "execute-analysis.reserveAdHocRun", (client) =>
            reserveRunById(client, {
                runId: args.runId,
                analysisId: args.analysisId,
                threadId: args.threadId,
                workflowName: "executeAnalysis",
                planId: args.planId,
                userId: args.userId,
            }).andThen((reserved) =>
                insertRunAgent(client, { runId: reserved.row.runId, analysisId: args.analysisId, userId: args.userId })
                    .andThen(() => subscribeLaunchingThread(client, reserved.row.runId, args.threadId))
                    .map(() => reserved),
            ),
        );
        if (reservation.isErr()) return err({ type: "store_failed", cause: reservation.error });
        return ok({ runId: reservation.value.row.runId, started: reservation.value.inserted });
    } catch (cause) {
        // `reserveRunById` rejects its promise when the run id belongs to another analysis.
        return err({ type: "store_failed", cause });
    }
}

async function launchStoredPlanInternal(
    deps: LaunchPlanRunDeps,
    input: LaunchPlanRunInput & {
        readonly retriedFromRunId?: string;
        readonly reusedStepRunById?: Readonly<Record<string, string>>;
        readonly explicitThread?: boolean;
    },
): Promise<Result<PlanLaunch, RetryLaunchRefusal>> {
    const { session, planId, newestRunId, retriedFromRunId, reusedStepRunById, explicitThread } = input;
    const scope = launchScopeOf(session);
    if (scope.isErr()) return err(scope.error);
    const { analysisId } = scope.value;
    // Retry launches always allocate a fresh run id and never reuse caller-supplied ids.
    const runId = retriedFromRunId === undefined ? (input.runId ?? randomUUID()) : randomUUID();

    const raw = await loadPlan(deps.pool, planId, { analysisId });
    if (raw.isErr()) return err({ type: "store_failed", cause: raw.error });
    if (!raw.value) return err({ type: "plan_not_found", planId });
    const plan = parseStoredPlan(raw.value, planId);
    if (plan.isErr()) return err(plan.error);

    const subscribeOnExisting = retriedFromRunId === undefined;
    if (newestRunId !== undefined && retriedFromRunId === undefined) {
        const newest = await queryNewestPlanRun(deps.pool, { analysisId, planId });
        if (newest.isErr()) return err({ type: "store_failed", cause: newest.error });
        const stale = staleViewOf(newest.value?.runId ?? null, newestRunId);
        if (stale) {
            const refused = refuseStaleView(stale);
            if (refused.isOk() && subscribeOnExisting) await subscribeLauncher(deps, session, refused.value.runId);
            return refused;
        }
    }

    const active = await queryActiveRun(deps.pool, analysisId, planId);
    if (active.isErr()) return err({ type: "store_failed", cause: active.error });
    if (active.value && active.value.runId !== runId) {
        // A rerun of a call whose run ended keeps its run, also when a later launch holds the slot.
        const own = await queryRun(deps.pool, runId);
        if (own.isErr()) return err({ type: "store_failed", cause: own.error });
        if (own.value === null) {
            if (subscribeOnExisting) await subscribeLauncher(deps, session, active.value.runId);
            return ok({ runId: active.value.runId, started: false });
        }
    }

    return launchReservedRun(deps, {
        session,
        planId,
        plan: plan.value,
        mode: "plan",
        runId,
        subscribeOnExisting,
        reusedStepRunById,
        approval: input.approval,
        reserve: (frame) =>
            reservePlanRun(deps, {
                ...frame,
                planId,
                runId,
                newestRunId: retriedFromRunId === undefined ? newestRunId : undefined,
                retriedFromRunId,
                explicitThread,
            }),
    });
}

/**
 * `newestRunId` is the newest run of the plan that the caller saw, or `null` when the caller saw no run.
 * Without it, the launch compares no run. `runId` is the id of the run that this launch starts, and a
 * second launch with the same id starts nothing new. Without it, the launch takes a random id.
 */
export type LaunchPlanRunInput = {
    session: AgentSession;
    planId: string;
    newestRunId?: string | null;
    runId?: string;
    approval?: RunLaunchApproval;
};

/**
 * Start the run of a stored plan. It reads the plan under the analysis of the session, validates it,
 * compares the newest run of the plan with `newestRunId`, links its packages, reserves a run,
 * authorizes it, and starts the workflow. It gives the run id, or the refusal, and it emits no chat
 * part. `started` is false when this call started nothing: a run of the plan was already active, or the
 * newest run of the plan is not the run that the caller saw. `runId` then names that run.
 *
 * This is an API boundary: a host calls it outside a tool body, thus no outcome above rejects the
 * promise.
 */
export function launchPlanRun(deps: LaunchPlanRunDeps, input: LaunchPlanRunInput): ResultAsync<PlanLaunch, LaunchPlanRunRefusal> {
    return new ResultAsync(
        launchStoredPlanInternal(deps, input).then((res): Result<PlanLaunch, LaunchPlanRunRefusal> => {
            if (res.isOk()) return ok(res.value);
            const refusal = res.error;
            if (refusal.type === "run_not_failed") return err({ type: "run_not_found", runId: refusal.runId });
            if (refusal.type === "thread_not_found" || refusal.type === "not_thread_owner") {
                return err({ type: "run_not_found", runId: "" });
            }
            return err(refusal);
        }),
    );
}

/**
 * Internal retry launch: always allocates a fresh run id, never subscribes on existing runs, and enforces retry lineage in tx.
 * The run dispatches no step of `reusedStepRunById`, and it reads each of them from the run that ran it.
 */
export function launchRetryPlanRun(
    deps: LaunchPlanRunDeps,
    input: {
        readonly session: AgentSession;
        readonly planId: string;
        readonly retriedFromRunId: string;
        readonly reusedStepRunById?: Readonly<Record<string, string>>;
        readonly explicitThread: boolean;
    },
): ResultAsync<PlanLaunch, RetryLaunchRefusal> {
    return new ResultAsync(launchStoredPlanInternal(deps, input));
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
            // The cause is the value that the launcher threw, and the tool rethrows it unchanged.
            throw refusal.cause;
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
                return launchReservedRun(deps, {
                    session: ctx.session,
                    planId,
                    plan,
                    mode: "adhoc",
                    runId,
                    reserve: (frame) => reserveAdHocRun(deps, { ...frame, planId, runId }),
                });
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
