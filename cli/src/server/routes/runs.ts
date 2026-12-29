import { existsSync } from "node:fs";
import { join } from "node:path";

import { Hono, type Context } from "hono";
import { err, ok, ResultAsync, type Result } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";
import {
    countArtifactsByRuns,
    countStepsByRuns,
    countStepsKeptByRetry,
    countRunsByAnalysis,
    createRunEventStream,
    createThreadStore,
    FARM_LOCK_FILE,
    loadPlan,
    loadPlanRecord,
    makeLocalAuth,
    planGraphOf,
    planPartOf,
    queryActiveRunsByAnalysis,
    queryRun,
    queryRunIdsByPlan,
    queryPlanPage,
    queryRunsByAnalysis,
    queryStepsByRun,
    readRunSynthesis,
    templateNotSharedMessage,
    UnknownRunError,
    type AgentSession,
    type ApprovePlanInput,
    type ApprovePlanRefusal,
    type CortexRunRow,
    type DbError,
    type LaunchPlanRunRefusal,
    type PlanApproval,
    type PlanPage,
    type PlanRecord,
    type RunArtifactCount,
    type RunStepCounts,
    type RunEventSubscribeOptions,
    type RetryRunInput,
    type RetryRunRefusal,
    type RunRetry,
    type StepExecutionRow,
} from "@inflexa-ai/harness";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import type { RunSynthesisPart } from "@inflexa-ai/harness/contracts/index.js";
import { CONVERSATION_AGENT_ID } from "@inflexa-ai/harness/agents/conversation-agent.js";
import { queryRunsByThread } from "@inflexa-ai/harness/state/runs.js";
import type { RunAskAnswerOutcome } from "@inflexa-ai/harness/agents/run-asks.js";
import { readRunMethods } from "@inflexa-ai/harness/execution/run-methods.js";
import { createDiskFiles } from "@inflexa-ai/harness/workspace/disk-files.js";
import { isSafeId } from "@inflexa-ai/harness/workspace/paths.js";
import { createReadAccess } from "@inflexa-ai/harness/workspace/read-access.js";

import { describeBusyReason, type BusyReason } from "../../api/analyses.ts";
import type { PageQuery } from "../../api/common.ts";
import type {
    ApprovePlanBody,
    CancelRunResult,
    ChatContext,
    FarmHealOutcome,
    FarmHealResult,
    PlanApprovalConflict,
    PlanApprovalResult,
    PlanLaunchConflict,
    PlanList,
    PlanSummary,
    PlanView,
    AnswerRunAskBody,
    AnswerRunAskResponse,
    RunAskView,
    RetryRunBody,
    RetryRunResult,
    RunDecisionList,
    RunDetail,
    RunPlan,
    RunRetryConflict,
    RunSeenResponse,
    RunStatus,
    RunStepSummary,
    RunSummary,
    RunMethodsView,
    RunSynthesisView,
    SandboxReadiness,
    TerminalRunStatus,
} from "../../api/runs.ts";
import type { UsageTotals } from "../../api/usage.ts";
// The SQLite error of the cli, aliased: `DbError` above is the Postgres error of the harness ledger.
import type { DbError as LocalDbError } from "../../db/errors.ts";
import { findAnalysesByRef, getAnalysis, getRunUsageTotals, listAnalysisUsageByRun, listRunUsageByStep, getProjectSource } from "../../db/primary_query.ts";
import { recordRunSeen } from "../../db/primary_mutation.ts";
import { env } from "../../lib/env.ts";
import { unknownRecordSchema } from "../../lib/json_record.ts";
import { getLogger } from "../../lib/log.ts";
import { holdProjectFolder } from "../../modules/project/folders.ts";
import { sourceWork } from "../source_queue.ts";
import { noteAnalysisActivity } from "../../modules/analysis/activity.ts";
import { readSessionOf } from "../../modules/harness/artifact_open.ts";
import { diskFileKeys } from "../../modules/harness/disk_file_keys.ts";
import type { HarnessRuntime } from "../../modules/harness/runtime.ts";
import { buildChatSession } from "../../modules/harness/turn.ts";
import { lockProjectOfAnalysis, resolveProjectViewPort } from "../../modules/project/project.ts";
import { moveLegacySiblings } from "../../modules/project/legacy_inputs.ts";
import { analysisFarmPath, catalogFarmPath, composeFullFarm, describeFarmCompositionError } from "../../modules/libs/composition.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { ServerBoot } from "../boot.ts";
import {
    apiError,
    filterValue,
    holdConnection,
    internalError,
    listEnvelope,
    parsePage,
    readBody,
    requireRuntime,
    sseResponse,
    type PoolRuntime,
    type ServerEnv,
} from "../http.ts";
import { readSandboxReadiness } from "../sandbox_gate.ts";
import { newTurnsRefused, runningTurnsByThread } from "../turns.ts";
import { threadOfNewRun, workspaceRoot } from "./conversation.ts";

/**
 * How many plans one runs page loads at the same time. A page holds up to 200 runs, and each distinct plan is
 * one Postgres read, thus the width bounds the pool connections that one request takes.
 */
const PLAN_LOAD_CONCURRENCY = 4;

/** The most run ids that `GET {A}/plans/:planId` gives. The route reads one more, to tell if the plan has more. */
const PLAN_RUN_IDS_LIMIT = 100;

/**
 * The harness reads and the machine probes that the routes call. Tests replace each one, because each needs Postgres, DBOS, or the container engine.
 * `R` is the runtime handle: the routes read through its `reads`, and pass it to the stream, the cancel, the drives, and the approval. A test gives a small handle for `R`.
 */
export type RunRoutesOpts<R extends PoolRuntime = HarnessRuntime> = {
    /** One page of the runs of an analysis that the text `q` selects, newest first, and the count of all the runs that it selects. */
    readonly listRuns: (
        pool: Querier,
        analysisId: string,
        query: { q?: string; limit: number; offset: number },
    ) => ResultAsync<{ rows: CortexRunRow[]; total: number }, DbError>;
    /** One page of the runs that the turns of one thread launched and that the text `q` selects, newest first. */
    readonly listThreadRuns: (
        pool: Querier,
        analysisId: string,
        threadId: string,
        query: { q?: string; limit: number; offset: number },
    ) => ResultAsync<CortexRunRow[], DbError>;
    /** Each run of the analysis that is not terminal and that the text `q` selects. The set is bounded by the live concurrency, not by the history. */
    readonly listActiveRuns: (pool: Querier, analysisId: string, filter: { q?: string }) => ResultAsync<CortexRunRow[], DbError>;
    readonly getRun: (pool: Querier, runId: string) => ResultAsync<CortexRunRow | null, DbError>;
    /** The methods of the steps of one run, or of the steps of `stepIds`. */
    readonly readMethods: typeof readRunMethods;
    /** The step-output count of each run of the list, in one read. A run with no step output has no entry. */
    readonly countArtifacts: (pool: Querier, analysisId: string, runIds: readonly string[]) => ResultAsync<RunArtifactCount[], DbError>;
    /** The step counts of each run of the list, in one read. A run with no step has no entry. */
    readonly countSteps: (pool: Querier, analysisId: string, runIds: readonly string[]) => ResultAsync<RunStepCounts[], DbError>;
    /** The count of the plan steps that a retry of each run of the list keeps, in one read. A run that no retry accepts has no entry. */
    readonly countKeptSteps: (pool: Querier, analysisId: string, runIds: readonly string[]) => ResultAsync<ReadonlyMap<string, number>, DbError>;
    /** The flat synthesis part of the record, or `null` when the record cannot be read. The route asks only for a run whose outcome is `produced`. */
    readonly readSynthesis: (analysisId: string, runId: string) => Promise<RunSynthesisPart | null>;
    readonly listSteps: (pool: Querier, runId: string) => ResultAsync<StepExecutionRow[], DbError>;
    /** The stored plan document, or `null` when it is gone. */
    readonly loadPlan: (pool: Querier, planId: string, analysisId: string) => ResultAsync<unknown, DbError>;
    /** The stored plan with its parent and the plan that replaced it, or `null` when the plan is gone or belongs to another analysis. */
    readonly loadPlanRecord: (pool: Querier, planId: string, analysisId: string) => ResultAsync<PlanRecord | null, DbError>;
    /** The ids of the runs of one plan, newest first, at most `limit`. */
    readonly listPlanRunIds: (pool: Querier, analysisId: string, planId: string, limit: number) => ResultAsync<string[], DbError>;
    /** One page of the plans of an analysis, newest first, and the count of all its plans. */
    readonly listPlans: (pool: Querier, analysisId: string, query: { limit: number; offset: number }) => ResultAsync<PlanPage, DbError>;
    /** Deliver each part of the run, and of its children, until the run is terminal or the signal aborts. */
    readonly subscribeRun: (pool: R["reads"], options: RunEventSubscribeOptions) => Promise<void>;
    /** Cancel the run and its children, and converge the ledgers. Rejects with {@link UnknownRunError} for an unknown run. */
    readonly cancelRun: (runtime: R, runId: string, session: AgentSession) => Promise<CancelRunResult>;
    /** The open ask of each run agent of the analysis, by run id. It rejects on a failure. Real: `CoreRuntime.runs.openAsksOf`. */
    readonly runAsks: (runtime: R, analysisId: string) => Promise<ReadonlyMap<string, RunAskView>>;
    /** The answer of the person to the open ask of a run agent. The first answer wins. Real: `CoreRuntime.runs.answerAsk`. */
    readonly answerRunAsk: (
        runtime: R,
        input: { session: AgentSession; runId: string; askId: string; reply: AnswerRunAskBody },
    ) => Promise<RunAskAnswerOutcome>;
    /** The decisions of a run in their order. It rejects on a failure. Real: `CoreRuntime.runs.decisionsOf`. */
    readonly decisionsOf: (runtime: R, runId: string) => Promise<RunDecisionList["decisions"]>;
    /** The marks of the messages of persons to a run. It rejects on a failure. Real: `CoreRuntime.runs.personMessagesOf`. */
    readonly personMessagesOf: (runtime: R, runId: string) => Promise<RunDetail["personMessages"]>;
    /** Start the legacy move of the marked analyses of a project in the background. Real: `moveLegacySiblings`. */
    readonly moveLegacySiblings: (projectId: string) => void;
    /** Queue a pass of each source of a project that a sandbox mounts, at the open of a chat. Real: the queues of the sources. */
    readonly passSources: (projectId: string) => Promise<void>;
    /** The thread that a new run reports to, or `null` when the analysis takes no work on the thread. Real: `threadOfNewRun`. */
    readonly threadOfNewRun: (runtime: R, analysisId: string, threadId: string | undefined) => ResultAsync<string | null, DbError>;
    /** Approve a stored plan and start its run with no model call. Each outcome rides the `Result`. */
    readonly approvePlan: (runtime: R, input: ApprovePlanInput) => ResultAsync<PlanApproval, ApprovePlanRefusal>;
    /** Retry a run with its stored plan and no model call. Each outcome rides the `Result`. */
    readonly retryRun: (runtime: R, input: RetryRunInput) => ResultAsync<RunRetry, RetryRunRefusal>;
    /** The image, the store, and the farm verdict for a sandbox of the analysis. */
    readonly readiness: (analysisId: string) => Promise<SandboxReadiness>;
    /** Compose the farm of the analysis from the catalog closure, when the farm is missing. */
    readonly healFarm: (analysisId: string) => Promise<FarmHealOutcome>;
};

/**
 * The pool reads that the helpers of the routes call. They do not depend on the runtime handle, thus a helper takes
 * this part and each {@link RunRoutesOpts} satisfies it.
 */
type RunReads = Pick<
    RunRoutesOpts<PoolRuntime>,
    "listRuns" | "listThreadRuns" | "listActiveRuns" | "getRun" | "countArtifacts" | "countSteps" | "countKeptSteps" | "loadPlan"
>;

/**
 * The production {@link RunRoutesOpts}. The approval and the cancel name the one member of the runtime that
 * they call, thus a test calls them with a handle that has that member only.
 */
export const DEFAULT_RUN_ROUTES_OPTS = {
    listRuns: (pool, analysisId, query) =>
        ResultAsync.combine([
            queryRunsByAnalysis(pool, analysisId, query),
            countRunsByAnalysis(pool, analysisId, query.q === undefined ? {} : { q: query.q }),
        ]).map(([rows, total]) => ({ rows, total })),
    listThreadRuns: queryRunsByThread,
    listActiveRuns: queryActiveRunsByAnalysis,
    getRun: queryRun,
    countArtifacts: (pool, analysisId, runIds) => countArtifactsByRuns(pool, analysisId, runIds, "step_output"),
    countSteps: countStepsByRuns,
    countKeptSteps: countStepsKeptByRetry,
    readSynthesis: readSynthesisOf,
    readMethods: readRunMethods,
    listSteps: queryStepsByRun,
    loadPlan: (pool, planId, analysisId) => loadPlan(pool, planId, { analysisId, viewer: "system" }),
    loadPlanRecord: (pool, planId, analysisId) => loadPlanRecord(pool, planId, { analysisId, viewer: { userId: "local" } }),
    listPlanRunIds: (pool, analysisId, planId, limit) => queryRunIdsByPlan(pool, { analysisId, planId, limit }),
    listPlans: queryPlanPage,
    subscribeRun: (pool, options) => createRunEventStream({ pool }).subscribe(options),
    cancelRun: (runtime: Pick<HarnessRuntime, "runCanceler">, runId, session) => runtime.runCanceler.cancel(runId, session),
    decisionsOf: (runtime: Pick<HarnessRuntime, "runs">, runId) => runtime.runs.decisionsOf(runId),
    personMessagesOf: (runtime: Pick<HarnessRuntime, "runs">, runId) => runtime.runs.personMessagesOf(runId),
    runAsks: (runtime: Pick<HarnessRuntime, "runs">, analysisId) => runAsksOf(runtime.runs, analysisId),
    answerRunAsk: (runtime: Pick<HarnessRuntime, "runs">, input) => runtime.runs.answerAsk(input),
    readiness: readSandboxReadiness,
    healFarm: healAnalysisFarm,
    threadOfNewRun: (runtime: Pick<HarnessRuntime, "pool">, analysisId, threadId) => threadOfNewRun(createThreadStore(runtime.pool), analysisId, threadId),
    approvePlan: (runtime: Pick<HarnessRuntime, "approvePlan">, input) => runtime.approvePlan(input),
    retryRun: (runtime: Pick<HarnessRuntime, "retryRun">, input) => runtime.retryRun(input),
    moveLegacySiblings: (projectId) => void moveLegacySiblings(projectId),
    passSources: async (projectId) => {
        const held = await holdProjectFolder(projectId);
        // A pass of the items that the project has is still correct.
        if (held.isErr()) getLogger("server").warn({ err: held.error, projectId }, "the project folder was not made an item of the Local files");
        const source = getProjectSource(projectId);
        if (source.isErr()) {
            getLogger("server").warn({ err: source.error, projectId }, "the source of a project was not read at the open of a chat");
            return;
        }
        if (source.value !== null) void sourceWork.pass(source.value.source.id, "chat_open");
    },
} satisfies RunRoutesOpts;

/** The open ask of each run agent of the analysis, by run id. */
export async function runAsksOf(runs: Pick<HarnessRuntime["runs"], "openAsksOf">, analysisId: string): Promise<ReadonlyMap<string, RunAskView>> {
    return new Map((await runs.openAsksOf(analysisId)).map(({ runId, ...ask }) => [runId, ask] as const));
}

const threadIdOfBody = z.string().refine(isSafeId, "The thread id is not valid.");

const answerRunAskBody: z.ZodType<AnswerRunAskBody> = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("answer"), text: z.string().min(1) }),
    z.object({ kind: z.literal("option"), id: z.string().min(1) }),
    z.object({ kind: z.literal("fallback") }),
]);

/**
 * The routes of draft 2.4 under `/api/v1/analyses/:analysisId`: the runs, the run stream, the cancel, and the retry, the
 * data profile, the sandbox readiness, and the farm heal. Each run route gives 404 `not_found` for a run of a
 * different analysis. The sandbox readiness and the farm heal need no runtime.
 */
export function runRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: RunRoutesOpts<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    // The synthesis read of each run that is in flight. A read that a hung mount holds keeps its pool thread whatever
    // the request does, thus a client that tries again after its deadline joins this read and adds none.
    const synthesisReads = new Map<string, Promise<RunSynthesisPart | null>>();
    function readSynthesisOnce(analysisId: string, runId: string): Promise<RunSynthesisPart | null> {
        const key = `${analysisId}\0${runId}`;
        const pending = synthesisReads.get(key);
        if (pending !== undefined) return pending;
        const read = opts.readSynthesis(analysisId, runId).finally(() => synthesisReads.delete(key));
        synthesisReads.set(key, read);
        return read;
    }
    const runtimeGate = requireRuntime(boot);

    routes.get("/runs", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const pool = c.get("runtime").reads;
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const q = filterValue(c.req.query("q"));
        const listed = await listRunPage(pool, analysisId, { active: c.req.query("active") === "true", threadId: c.req.query("threadId"), q }, page, opts);
        if (listed.isErr()) return internalError(c, listed.error, "list the runs");

        const [runs, asks] = await Promise.all([
            summarizeRuns(pool, analysisId, listed.value.rows, opts),
            // A failed read costs the asks, never the list.
            opts.runAsks(c.get("runtime"), analysisId).catch((error: unknown) => {
                getLogger("server").warn({ err: error, analysisId }, "could not read the open asks of the run agents");
                return new Map<string, RunAskView>();
            }),
        ]);
        const withAsks = runs.map((run) => {
            const ask = asks.get(run.runId);
            return ask === undefined ? run : { ...run, ask };
        });
        return c.json(listEnvelope("runs", withAsks, listed.value.total, page));
    });

    routes.get("/run/:runId", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const pool = c.get("runtime").reads;
        const row = await opts.getRun(pool, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);
        const run = row.value;

        const stepsRead = opts.listSteps(pool, runId);
        const personMessagesRead = ResultAsync.fromPromise(opts.personMessagesOf(c.get("runtime"), runId), (cause) => cause);
        // A plan that cannot be read costs the title and the step names, never the run.
        const planDoc = run.planId === null ? null : (await opts.loadPlan(pool, run.planId, analysisId)).unwrapOr(null);
        const steps = await stepsRead;
        if (steps.isErr()) return internalError(c, steps.error, "read the steps of the run");
        const personMessages = await personMessagesRead;
        if (personMessages.isErr()) return internalError(c, personMessages.error, "read the messages of persons to the run");
        const stepNames = planStepNames(planDoc);

        const [artifactCounts, keptSteps] = await Promise.all([
            readArtifactCounts(pool, analysisId, [runId], opts),
            readKeptSteps(pool, analysisId, [runId], opts),
        ]);
        const stepUsage = listRunUsageByStep(analysisId, runId).unwrapOr([]);
        const usageByStep = new Map(stepUsage.flatMap((group) => (group.stepId === null ? [] : [[group.stepId, group.totals] as const])));
        const runUsage = getRunUsageTotals(analysisId, runId).unwrapOr(null);

        const detail: RunDetail = {
            ...toRunSummary(
                run,
                planTitleOf(planDoc),
                runUsage,
                artifactCountsOf(artifactCounts, runId),
                countStepRows(steps.value),
                keptStepsOf(keptSteps, runId),
            ),
            steps: steps.value.map((step) => toStepSummary(step, stepNames.get(step.stepId), usageByStep.get(step.stepId))),
            plan: planOf(run.planId, planDoc),
            // SQLite groups the NULL step ids as one group: the calls of the run outside each step.
            unattributedUsage: stepUsage.find((group) => group.stepId === null)?.totals ?? null,
            personMessages: personMessages.value,
        };
        return c.json(detail);
    });

    routes.get("/plans", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const listed = await opts.listPlans(c.get("runtime").reads, analysisId, { limit: page.perPage, offset: page.page * page.perPage });
        if (listed.isErr()) return internalError(c, listed.error, "list the plans");

        const plans = listed.value.entries.map((entry): PlanSummary => ({ ...entry, title: trimmedTitle(entry.title) }));
        return c.json<PlanList>(listEnvelope("plans", plans, listed.value.total, page));
    });

    routes.get("/plans/:planId", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const planId = c.req.param("planId");
        const pool = c.get("runtime").reads;
        // Both reads start before either is awaited, thus the route costs one round trip of latency.
        const read = await ResultAsync.combine([
            opts.loadPlanRecord(pool, planId, analysisId),
            opts.listPlanRunIds(pool, analysisId, planId, PLAN_RUN_IDS_LIMIT + 1),
        ]);
        if (read.isErr()) return internalError(c, read.error, "read the plan");
        const [record, runIds] = read.value;
        if (record === null) return apiError(c, "not_found", `This analysis has no plan ${planId}.`);

        // The plan row exists, thus a document that gives no part degrades the body and never the status.
        const plan = planPartOf(record);
        if (plan === null) getLogger("server").warn({ analysisId, planId }, "the stored plan does not give a data-plan part");
        return c.json<PlanView>({
            plan,
            parentPlanId: record.parentPlanId,
            supersededBy: record.supersededBy,
            runIds: runIds.slice(0, PLAN_RUN_IDS_LIMIT),
            hasMoreRuns: runIds.length > PLAN_RUN_IDS_LIMIT,
        });
    });

    routes.post("/plans/:planId/approve", runtimeGate, async (c) => {
        // The stop refuses new work before the body is read.
        if (newTurnsRefused())
            return apiError(c, "draining", "The Inflexa server is stopping and approves no plan. Approve the plan again after the server starts again.");
        const analysisId = analysisParam(c);
        const planId = c.req.param("planId");
        const body = await readBody<ApprovePlanBody>(c, z.object({ threadId: threadIdOfBody, newestRunId: z.string().min(1).nullable() }));
        if (body.isErr()) return body.error;
        const { threadId, newestRunId } = body.value;
        // The record of the approval lands in the thread between two rounds of a running turn, at the earliest. The
        // approval waits for the turn instead. The check is not a lock: a turn that starts after it still sees a
        // valid sequence of messages.
        if (runningTurnsByThread().has(threadId)) {
            const busy: BusyReason[] = ["chat_turn"];
            return apiError(c, "busy", `Cannot approve a plan while ${describeBusyReason("chat_turn")}.`, { reasons: busy });
        }

        // The lock of the project holds while the approval starts the run (project-view): a move of the analysis
        // cannot pass between the read of its project and the start of the work.
        const held = await lockProjectOfAnalysis(analysisId);
        if (held.isErr()) return internalError(c, held.error, "lock the project of the analysis");
        if (held.value === null) return apiError(c, "not_found", "Analysis not found.");
        const { projectId, release } = held.value;
        let approval: Result<PlanApproval, ApprovePlanRefusal>;
        try {
            const thread = await opts.threadOfNewRun(c.get("runtime"), analysisId, threadId);
            if (thread.isErr()) return internalError(c, thread.error, "read the thread");
            if (thread.value === null) return apiError(c, "not_found", "Thread not found.");
            const { identity, auth } = buildChatSession(analysisId, projectId, threadId);
            approval = await opts.approvePlan(c.get("runtime"), { analysisId, projectId, threadId, planId, newestRunId, identity, auth });
        } finally {
            release();
        }
        return approval.match(
            (result) => {
                // An approval that found the run active, or a stale view, changed nothing, thus it is no activity.
                if (result.started) noteAnalysisActivity(analysisId, Date.now());
                return c.json<PlanApprovalResult>(result, 201);
            },
            (refusal) => approvalRefusal(c, planId, refusal),
        );
    });

    routes.get("/run/:runId/synthesis", runtimeGate, async (c) => {
        // A folder on a hung mount can stop the record read for more than 10 s.
        holdConnection(c);
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const row = await opts.getRun(c.get("runtime").reads, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);

        // The run row is the authority on whether a synthesis exists. A record on disk from a synthesis that
        // later failed, or from a run with no recorded outcome, must not show as one.
        const { synthesisStatus: status, synthesisReason: reason } = row.value;
        const synthesis = status === "produced" ? await readSynthesisOnce(analysisId, runId) : null;
        if (status === "produced" && synthesis === null) {
            getLogger("server").warn({ analysisId, runId }, "the run recorded a produced synthesis, but its record could not be read");
        }
        return c.json<RunSynthesisView>({ status, reason, synthesis });
    });

    routes.get("/run/:runId/methods", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const pool = c.get("runtime").reads;
        const row = await opts.getRun(pool, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);

        const stepIds = c.req.queries("stepId");
        const read = await opts.readMethods({ pool, analysisId, runId, planId: row.value.planId, stepIds });
        if (read.isErr()) return internalError(c, read.error, "read the methods of the run");
        return c.json<RunMethodsView>({ steps: read.value.map(({ stepId, methods }) => ({ stepId, methods })) });
    });

    routes.post("/run/:runId/asks/:askId/answer", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const { runId, askId } = c.req.param();
        const body = await readBody(c, answerRunAskBody);
        if (body.isErr()) return body.error;
        const row = await opts.getRun(c.get("runtime").reads, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);
        const session = personSession(analysisId, "run-ask-answer");
        if (session.isErr()) return session.error(c);
        const answered = await ResultAsync.fromPromise(
            opts.answerRunAsk(c.get("runtime"), { session: session.value, runId, askId, reply: body.value }),
            (cause) => cause,
        );
        if (answered.isErr()) return internalError(c, answered.error, "answer the ask of the run agent");
        const outcome = answered.value;
        switch (outcome.kind) {
            case "applied":
                noteAnalysisActivity(analysisId, Date.now());
                return c.json<AnswerRunAskResponse>({ kind: "applied", text: outcome.text });
            case "not_found":
                return runNotFound(c, runId);
            case "already_answered":
                return apiError(c, "conflict", "The ask is already answered.");
            case "invalid":
                return apiError(c, "validation_error", outcome.error);
            case "refused":
                return apiError(c, "forbidden", "Only the person who started the run answers its asks.");
            default: {
                const exhaustive: never = outcome;
                throw new Error(`unhandled answer outcome: ${JSON.stringify(exhaustive)}`);
            }
        }
    });

    routes.get("/run/:runId/decisions", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const row = await opts.getRun(c.get("runtime").reads, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);
        const decisions = await ResultAsync.fromPromise(opts.decisionsOf(c.get("runtime"), runId), (cause) => cause);
        return decisions.match(
            (list) => c.json<RunDecisionList>({ decisions: list }),
            (cause) => internalError(c, cause, "read the decisions of the run"),
        );
    });

    routes.get("/run/:runId/stream", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const pool = c.get("runtime").reads;
        const row = await opts.getRun(pool, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);
        return sseResponse((writer) =>
            opts.subscribeRun(pool, {
                runId,
                onPart: (part) => writer.send(part),
                signal: writer.signal,
            }),
        );
    });

    routes.post("/run/:runId/cancel", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const pool = c.get("runtime").reads;
        const row = await opts.getRun(pool, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);

        // The noop run charge and the local run authorizer close and revoke nothing.
        const session = personSession(analysisId, "run-cancel");
        if (session.isErr()) return session.error(c);
        // `cancel` rejects: on an unknown run, and when the engine cancel fails, which is safe to retry.
        const canceled = await ResultAsync.fromPromise(opts.cancelRun(c.get("runtime"), runId, session.value), (cause) => cause);
        return canceled.match(
            (result) => c.json(result),
            (cause) => (cause instanceof UnknownRunError ? runNotFound(c, runId) : internalError(c, cause, "cancel the run")),
        );
    });

    routes.post("/run/:runId/retry", runtimeGate, async (c) => {
        if (newTurnsRefused())
            return apiError(c, "draining", "The Inflexa server is stopping and starts no run. Retry the run again after the server starts again.");
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const body = await readBody<RetryRunBody>(c, z.object({ attemptId: z.uuid().toLowerCase(), threadId: threadIdOfBody.optional() }));
        if (body.isErr()) return body.error;
        const { attemptId } = body.value;

        // The lock of the project holds while the retry starts the run, as for the approval of a plan.
        const held = await lockProjectOfAnalysis(analysisId);
        if (held.isErr()) return internalError(c, held.error, "lock the project of the analysis");
        if (held.value === null) return apiError(c, "not_found", "Analysis not found.");
        const { projectId, release } = held.value;
        let retried: Result<RunRetry, RetryRunRefusal>;
        try {
            // The same request again must give the same run, also when a different conversation is the current one by then.
            const attempt = await opts.getRun(c.get("runtime").reads, attemptId);
            if (attempt.isErr()) return internalError(c, attempt.error, "read the attempt");
            let { threadId } = body.value;
            if (attempt.value?.analysisId !== analysisId) {
                const thread = await opts.threadOfNewRun(c.get("runtime"), analysisId, threadId);
                if (thread.isErr()) return internalError(c, thread.error, "read the thread");
                if (thread.value === null) return apiError(c, "not_found", "Thread not found.");
                threadId = thread.value;
            }
            const { identity, auth } = buildChatSession(analysisId, projectId, threadId);
            retried = await opts.retryRun(c.get("runtime"), { attemptId, analysisId, projectId, runId, threadId, identity, auth });
        } finally {
            release();
        }
        return retried.match(
            (result) => {
                noteAnalysisActivity(analysisId, Date.now());
                return c.json<RetryRunResult>(result, 201);
            },
            (refusal) => retryRefusal(c, refusal),
        );
    });

    routes.post("/run/:runId/seen", runtimeGate, async (c) => {
        const analysisId = analysisParam(c);
        const runId = c.req.param("runId");
        const row = await opts.getRun(c.get("runtime").reads, runId);
        if (row.isErr()) return internalError(c, row.error, "read the run");
        if (row.value === null || row.value.analysisId !== analysisId) return runNotFound(c, runId);
        if (!isTerminalRunStatus(row.value.status)) return apiError(c, "conflict", "The run has not ended.");
        // A mark is not an activity, thus the activity time of the analysis stays as it is.
        return recordRunSeen(runId, analysisId, Date.now()).match(
            () => c.json<RunSeenResponse>({ seen: true }),
            (e) => internalError(c, e, "mark the run as seen"),
        );
    });

    routes.get("/chat-context", runtimeGate, (c) => {
        const analysisId = analysisParam(c);
        const analysis = loadAnalysis(analysisId);
        if (analysis.isErr()) return internalError(c, analysis.error, "read the analysis");
        if (analysis.value === null) return analysisNotFound(c, analysisId);
        // A sibling whose disk returned joins the view after its legacy move, and each source of the project gets a
        // pass. The chat waits for neither.
        opts.moveLegacySiblings(analysis.value.projectId);
        void opts.passSources(analysis.value.projectId);
        return c.json<ChatContext>({ analysisId, agentId: CONVERSATION_AGENT_ID });
    });

    routes.get("/sandbox-readiness", async (c) => {
        holdConnection(c);
        const body: SandboxReadiness = await opts.readiness(analysisParam(c));
        return c.json(body);
    });

    routes.post("/farm/heal", async (c) => {
        holdConnection(c);
        const body: FarmHealResult = { outcome: await opts.healFarm(analysisParam(c)) };
        return c.json(body, 202);
    });

    return routes;
}

/** True for a status that a run keeps once it ended. */
export function isTerminalRunStatus(status: RunStatus): status is TerminalRunStatus {
    // The switch lists each status, so the predicate holds for exactly the members of `TerminalRunStatus`.
    switch (status) {
        case "completed":
        case "partial":
        case "failed":
        case "canceled":
            return true;
        case "running":
            return false;
        default: {
            const exhaustive: never = status;
            throw new Error(`unhandled run status: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The `analysisId` of the mount path. A route outside that mount reads an empty id, which matches no row. */
function analysisParam(c: Context): string {
    return c.req.param("analysisId") ?? "";
}

/** The response for a refusal of the approval of a plan. */
function approvalRefusal(c: Context, planId: string, refusal: ApprovePlanRefusal): Response {
    switch (refusal.type) {
        case "run_not_found":
            return apiError(c, "not_found", `Plan ${planId} has no run ${refusal.runId}.`);
        case "superseded":
            return apiError(c, "conflict", `Plan ${planId} was replaced by plan ${refusal.supersededBy}.`, {
                reason: "superseded",
                supersededBy: refusal.supersededBy,
            } satisfies PlanApprovalConflict);
        default:
            return launchRefusal(c, refusal);
    }
}

/** The response for a refusal of the retry of a run. */
function retryRefusal(c: Context, refusal: RetryRunRefusal): Response {
    const conflict = (message: string, details: RunRetryConflict): Response => apiError(c, "conflict", message, details);
    switch (refusal.type) {
        case "run_not_found":
            return runNotFound(c, refusal.runId);
        case "not_thread_owner":
            return apiError(c, "forbidden", "Only the owner of the thread can use it for a retry.");
        case "run_not_failed":
            return conflict(`Run ${refusal.runId} is ${refusal.status}. Only a failed, partial, canceled, or paused run is retried.`, {
                reason: "run_not_failed",
                status: refusal.status,
            });
        case "run_has_no_plan":
            return conflict(`Run ${refusal.runId} has no plan to retry.`, { reason: "run_has_no_plan" });
        case "plan_already_running":
            return conflict(`A run of plan ${refusal.planId} is active.`, { reason: "plan_already_running", activeRunId: refusal.activeRunId });
        case "retry_attempt_conflict":
            return conflict("The attempt id belongs to a different request.", { reason: "retry_attempt_conflict" });
        default:
            return launchRefusal(c, refusal);
    }
}

/** The response for a refusal of the launch of a plan. The refusals of the plan are 409; the failures of the store and of the start are 500. */
function launchRefusal(c: Context, refusal: Exclude<LaunchPlanRunRefusal, { type: "run_not_found" }>): Response {
    const conflict = (message: string, details: PlanLaunchConflict): Response => apiError(c, "conflict", message, details);
    switch (refusal.type) {
        case "thread_not_found":
            return apiError(c, "not_found", "Thread not found.");
        case "plan_not_found":
            return apiError(c, "not_found", `This analysis has no plan ${refusal.planId}.`);
        case "plan_invalid":
            return conflict(`Plan ${refusal.planId} is not valid.`, { reason: "plan_invalid", errors: refusal.errors });
        case "packages_missing":
            return conflict("The packages of the plan cannot link.", {
                reason: "packages_missing",
                missing: refusal.missing,
                collisions: refusal.collisions,
                unavailable: refusal.unavailable,
            });
        case "agent_unavailable":
            return conflict(`Plan ${refusal.planId} names an agent that is not available.`, { reason: "agent_unavailable", steps: refusal.steps });
        case "template_not_shared":
            return conflict(templateNotSharedMessage({ kind: "not_shared", name: refusal.name, owner: refusal.owner }), {
                reason: "template_not_shared",
                template: refusal.name,
                owner: refusal.owner,
            });
        case "not_authorized":
            return conflict(
                `The run was not authorized: ${refusal.reason}`,
                refusal.kind === "credential"
                    ? { reason: "not_authorized", kind: "credential" }
                    : { reason: "not_authorized", kind: "failed", transient: refusal.transient },
            );
        case "suspended":
            return conflict(`The analysis is suspended: ${refusal.reason}`, { reason: "suspended" });
        case "store_failed":
            return internalError(c, refusal.cause, "read the plan and its runs");
        case "launch_failed":
            return internalError(c, refusal.cause, "start the run of the plan");
        case "scope_refused":
            // The route checks each id of the client, thus a refusal is a defect of the server.
            return internalError(c, new Error(refusal.reason), "start the run of the plan");
        default: {
            const exhaustive: never = refusal;
            throw new Error(`unhandled launch refusal: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The session of the person for an action on a run of the analysis: the local identity, the scope with the project
 * of the analysis now, and the provenance `agentId`. The error is the response of a read that failed or of an
 * analysis that is gone.
 */
function personSession(analysisId: string, agentId: string): Result<AgentSession, (c: Context) => Response> {
    return getAnalysis(analysisId)
        .mapErr((e) => (c: Context) => internalError(c, e, "read the analysis"))
        .andThen((analysis) =>
            analysis === null
                ? err((c: Context) => apiError(c, "not_found", "Analysis not found."))
                : ok({
                      identity: { user: "local", org: "local" },
                      scope: { kind: "analysis" as const, analysisId, projectId: analysis.projectId },
                      provenance: { agentId, callPath: [agentId] },
                      auth: makeLocalAuth(),
                  }),
        );
}

function runNotFound(c: Context, runId: string): Response {
    return apiError(c, "not_found", `This analysis has no run ${runId}.`);
}

function analysisNotFound(c: Context, analysisId: string): Response {
    return apiError(c, "not_found", `No analysis ${analysisId}.`);
}

/** The analysis row, or `null` when it is gone. */
function loadAnalysis(analysisId: string): Result<Analysis | null, LocalDbError> {
    return findAnalysesByRef(analysisId).map((candidates) => candidates.find((candidate) => candidate.id === analysisId) ?? null);
}

/**
 * One page of the runs that the text `q` selects. `q` narrows each branch, and the harness does the filter before
 * the page. `active` comes first and ignores `threadId`: it gives each run that is not terminal, paged in
 * memory, because the set is bounded by the live concurrency. `threadId` reads one row past the page to tell if
 * a later page has runs, and with no count of a thread, `total` is a lower bound (the RunList contract).
 */
function listRunPage(
    pool: Querier,
    analysisId: string,
    filter: { active: boolean; threadId: string | undefined; q: string | undefined },
    page: PageQuery,
    opts: RunReads,
): ResultAsync<{ rows: CortexRunRow[]; total: number }, DbError> {
    const offset = page.page * page.perPage;
    // The harness reads take an absent `q` as no filter, and `exactOptionalPropertyTypes` bars an explicit `undefined`.
    const text = filter.q === undefined ? {} : { q: filter.q };
    if (filter.active)
        return opts.listActiveRuns(pool, analysisId, text).map((rows) => ({ rows: rows.slice(offset, offset + page.perPage), total: rows.length }));
    if (filter.threadId !== undefined) {
        return opts
            .listThreadRuns(pool, analysisId, filter.threadId, { ...text, limit: page.perPage + 1, offset })
            .map((rows) => ({ rows: rows.slice(0, page.perPage), total: offset + rows.length }));
    }
    return opts.listRuns(pool, analysisId, { ...text, limit: page.perPage, offset });
}

/**
 * Map a page of run rows to their summaries: the plan title of each distinct plan, read through a queue of
 * fixed width, and the usage of each run from one grouped read of the local ledger. A failed plan read or
 * usage read costs that figure, never the row.
 */
async function summarizeRuns(pool: Querier, analysisId: string, rows: readonly CortexRunRow[], opts: RunReads): Promise<RunSummary[]> {
    const planIds = [...new Set(rows.flatMap((row) => (row.planId === null ? [] : [row.planId])))];
    const queue = new PQueue({ concurrency: PLAN_LOAD_CONCURRENCY });
    const titles = new Map<string, string>();
    await Promise.all(
        planIds.map((planId) =>
            queue.add(() =>
                opts.loadPlan(pool, planId, analysisId).match(
                    (plan) => {
                        const title = planTitleOf(plan);
                        if (title !== null) titles.set(planId, title);
                    },
                    () => undefined,
                ),
            ),
        ),
    );
    const usageByRun = new Map(
        listAnalysisUsageByRun(analysisId)
            .unwrapOr([])
            .map((group) => [group.runId, group.totals] as const),
    );
    const runIds = rows.map((row) => row.runId);
    const [artifactCounts, stepCounts, keptSteps] = await Promise.all([
        readArtifactCounts(pool, analysisId, runIds, opts),
        readStepCounts(pool, analysisId, runIds, opts),
        readKeptSteps(pool, analysisId, runIds, opts),
    ]);
    return rows.map((row) =>
        toRunSummary(
            row,
            row.planId === null ? null : (titles.get(row.planId) ?? null),
            usageByRun.get(row.runId) ?? null,
            artifactCountsOf(artifactCounts, row.runId),
            stepCountsOf(stepCounts, row.runId),
            keptStepsOf(keptSteps, row.runId),
        ),
    );
}

/**
 * The step-output count of each run of the list, from one grouped read. A failed read gives `null` and a log
 * line: the runs then carry no count, because a false 0 would state that a run has no files.
 */
async function readArtifactCounts(
    pool: Querier,
    analysisId: string,
    runIds: readonly string[],
    opts: RunReads,
): Promise<ReadonlyMap<string, RunArtifactCount> | null> {
    return opts.countArtifacts(pool, analysisId, runIds).match(
        (counts) => new Map(counts.map((entry) => [entry.runId, entry] as const)),
        (error) => {
            getLogger("server").warn({ err: error, analysisId }, "could not count the artifacts of the runs");
            return null;
        },
    );
}

type ArtifactCounts = Pick<RunSummary, "artifactCount" | "resultCount">;

/** The counts of one run, 0 for a run with no entry, and none when the read failed. */
function artifactCountsOf(counts: ReadonlyMap<string, RunArtifactCount> | null, runId: string): ArtifactCounts {
    if (counts === null) return {};
    const { count = 0, results = 0 } = counts.get(runId) ?? {};
    return { artifactCount: count, resultCount: results };
}

type StepCounts = Omit<RunStepCounts, "runId">;

const NO_STEPS: StepCounts = { doneSteps: 0, runningSteps: 0, totalSteps: 0 };

/**
 * The step counts of each run of the list, from one grouped read. A failed read gives `null` and a log line: the
 * runs then carry no counts, because a false 0 would state that a run has no steps.
 */
async function readStepCounts(pool: Querier, analysisId: string, runIds: readonly string[], opts: RunReads): Promise<ReadonlyMap<string, StepCounts> | null> {
    return opts.countSteps(pool, analysisId, runIds).match(
        (counts) => new Map(counts.map(({ runId, ...entry }) => [runId, entry] as const)),
        (error) => {
            getLogger("server").warn({ err: error, analysisId }, "could not count the steps of the runs");
            return null;
        },
    );
}

/**
 * The step counts of one run from its step rows, by the rule of `countStepsByRuns`: `completed` is done, `running` is
 * running, and each row counts in the total. The detail counts the rows that it gives, thus its counts and its steps agree.
 */
function countStepRows(steps: readonly StepExecutionRow[]): StepCounts {
    return {
        doneSteps: steps.filter((step) => step.status === "completed").length,
        runningSteps: steps.filter((step) => step.status === "running").length,
        totalSteps: steps.length,
    };
}

/** The counts of one run, 0 for each count of a run with no entry, and `null` when the read failed. */
function stepCountsOf(counts: ReadonlyMap<string, StepCounts> | null, runId: string): StepCounts | null {
    return counts === null ? null : (counts.get(runId) ?? NO_STEPS);
}

/** The kept steps of each run of the list that a retry accepts, from one read. A failed read gives `null` and a log line. */
async function readKeptSteps(pool: Querier, analysisId: string, runIds: readonly string[], opts: RunReads): Promise<ReadonlyMap<string, number> | null> {
    return opts.countKeptSteps(pool, analysisId, runIds).match(
        (counts) => counts,
        (error) => {
            getLogger("server").warn({ err: error, analysisId }, "could not count the steps that a retry of the runs keeps");
            return null;
        },
    );
}

/** The kept steps of one run, `null` when no retry accepts it, and `undefined` when the read failed. */
function keptStepsOf(counts: ReadonlyMap<string, number> | null, runId: string): number | null | undefined {
    return counts === null ? undefined : (counts.get(runId) ?? null);
}

function toRunSummary(
    row: CortexRunRow,
    planTitle: string | null,
    usage: UsageTotals | null,
    artifactCounts: ArtifactCounts,
    stepCounts: StepCounts | null,
    retryKeepsSteps: number | null | undefined,
): RunSummary {
    return {
        runId: row.runId,
        threadId: row.threadId,
        planId: row.planId,
        workflowName: row.workflowName,
        // The launch contract: `execute_analysis` starts the workflow with `workflowId: runId`.
        workflowId: row.runId,
        status: row.status,
        startedAt: row.startedAt,
        completedAt: row.completedAt,
        error: row.error,
        planTitle: planTitle ?? undefined,
        // A run with no ledger call has a zero count: no figure, the same as a run with no ledger row.
        usage: usage === null || usage.calls === 0 ? undefined : usage,
        ...artifactCounts,
        ...stepCounts,
        retryKeepsSteps,
    };
}

function toStepSummary(step: StepExecutionRow, name: string | undefined, usage: UsageTotals | undefined): RunStepSummary {
    return {
        stepId: step.stepId,
        name,
        agentId: step.agentId,
        status: step.status,
        startedAt: step.startedAt,
        completedAt: step.completedAt,
        durationMs: step.durationMs,
        error: step.error,
        attempts: step.attempts,
        blockedReason: step.blockedReason,
        usage,
    };
}

/** The plan graph of a run, or `null` when the run has no plan, the document is gone, or it gives no valid graph. */
function planOf(planId: string | null, document: unknown): RunPlan | null {
    if (planId === null || document === null) return null;
    const steps = planGraphOf(document);
    return steps === null ? null : { planId, steps };
}

/**
 * The human title of a plan, or `null` when the plan is absent, unreadable, or has no title. The stored plan
 * is a JSON document whose schema types `title` as optional, thus each hop is tested.
 */
export function planTitleOf(plan: unknown): string | null {
    const record = unknownRecordSchema.safeParse(plan);
    return record.success ? trimmedTitle(record.data.title) : null;
}

/** The title with the spaces at its start and end removed, or `null` when it is not a string or has no text. The one title rule of the run summary and the plan list. */
function trimmedTitle(title: unknown): string | null {
    if (typeof title !== "string") return null;
    const trimmed = title.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/**
 * The human name of each step of a plan, keyed by the step id of the ledger rows. A plan that is missing or
 * malformed, or whose steps have no names, gives an empty map, and each step keeps its id.
 */
export function planStepNames(plan: unknown): ReadonlyMap<string, string> {
    const names = new Map<string, string>();
    const record = unknownRecordSchema.safeParse(plan);
    const steps = record.success ? record.data.steps : undefined;
    if (!Array.isArray(steps)) return names;
    const list: unknown[] = steps;
    for (const step of list) {
        const stepRecord = unknownRecordSchema.safeParse(step);
        if (!stepRecord.success) continue;
        const { id, name } = stepRecord.data;
        if (typeof id === "string" && typeof name === "string" && name.trim().length > 0) names.set(id, name.trim());
    }
    return names;
}

/** The synthesis record of a run. The folder is located for a read, thus a folder that became read-only still gives its record. */
async function readSynthesisOf(analysisId: string, runId: string): Promise<RunSynthesisPart | null> {
    const session = readSessionOf(analysisId);
    const lookup = await workspaceRoot(analysisId);
    if (session === null || lookup.kind !== "root") return null;
    const directoryOf = (): Promise<string> => Promise.resolve(lookup.root);
    const files = createDiskFiles({ directoryOf, ...diskFileKeys(directoryOf) });
    const readAccess = createReadAccess({ files, resolveProjectView: resolveProjectViewPort });
    return (await readRunSynthesis({ readAccess, session, runId })).match(
        (part) => part,
        (error) => {
            getLogger("server").warn({ analysisId, runId, op: error.op, err: error.cause }, "the read of the synthesis of a run failed");
            return null;
        },
    );
}

/** The production heal: compose the full farm from the catalog closure, when the farm is missing and the catalog is present. */
async function healAnalysisFarm(analysisId: string): Promise<FarmHealOutcome> {
    const storeRoot = env.packageStoreDir;
    if (existsSync(join(analysisFarmPath(storeRoot, analysisId), FARM_LOCK_FILE))) return { kind: "already_present" };
    if (!existsSync(join(catalogFarmPath(storeRoot), FARM_LOCK_FILE))) return { kind: "no_catalog" };
    return (await composeFullFarm({ storeRoot, analysisId })).match(
        (farm): FarmHealOutcome => ({ kind: "composed", packages: farm.storeDirs.length }),
        (error): FarmHealOutcome => ({ kind: "failed", reason: describeFarmCompositionError(error) }),
    );
}
