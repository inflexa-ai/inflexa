import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS } from "../../catalog/memory.js";
import type { AuthorizeRunInput, RunAuthorizer } from "../../execution/run-authorizer.js";
import type { RunLauncher } from "../../execution/run-launcher.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { insertRun, queryRun, queryRunsByAnalysis, updateRunStatus, upsertAnalysis, upsertPlan, type RunStatus } from "../../state/index.js";
import { seedStepExecutions, updateStepExecution, type UpdateStepExecutionInput } from "../../state/step-executions.js";
import { subscribersOf } from "../../state/run-subscriptions.js";
import { fileIndexScopeMove } from "../../tasks/file-index-move.js";
import { launchRetryPlanRun } from "../../tools/execute-analysis.js";
import { retryRun, type RetryRunDeps } from "../retry-run.js";
import * as barrel from "../../index.js";

const ANALYSIS_ID = "analysis-retry-1";
const OTHER_ANALYSIS_ID = "analysis-retry-2";
const PROJECT_ID = "proj-retry-1";
const THREAD_ID = "thread-retry-1";
const PLAN_ID = "pln-0000000a";
const FAILED_RUN_ID = "run-failed-1";
const OWNER = { user: "u-1", org: "org-1" };
const OTHER_USER = { user: "u-2", org: "org-1" };

const plan = {
    title: "Differential expression",
    analytical_narrative: "test plan",
    steps: [
        {
            id: "step-a",
            name: "Step A",
            track: "test",
            step_type: "analysis",
            question: "do step-a",
            acceptance_criteria: ["completes"],
            depends_on: [],
            agent: "analyst",
            maxSteps: 30,
        },
    ],
    created_at: "2026-01-01T00:00:00Z",
};

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("retry_run"));
    (await upsertAnalysis(pool, ANALYSIS_ID, null))._unsafeUnwrap();
    (await upsertAnalysis(pool, OTHER_ANALYSIS_ID, null))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ userId: OWNER.user, threadId: THREAD_ID, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
    (await upsertPlan(pool, { planId: PLAN_ID, analysisId: ANALYSIS_ID, plan }))._unsafeUnwrap();
    (
        await insertRun(pool, {
            runId: FAILED_RUN_ID,
            analysisId: ANALYSIS_ID,
            threadId: THREAD_ID,
            workflowName: "executeAnalysis",
            planId: PLAN_ID,
            userId: OWNER.user,
        })
    )._unsafeUnwrap();
    (await updateRunStatus(pool, FAILED_RUN_ID, "failed", "step boom"))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

function doubles(over: { authorize?: RunAuthorizer["authorize"]; launchFails?: boolean } = {}) {
    const launches: Array<{ workflowId: string }> = [];
    const inputs: unknown[] = [];
    const authorizations: AuthorizeRunInput[] = [];
    const runLauncher: RunLauncher = {
        launch: (_workflow, options, input) => {
            if (over.launchFails) return Promise.reject(new Error("launch boom"));
            launches.push({ workflowId: options.workflowId });
            inputs.push(input);
            return Promise.resolve();
        },
    };
    const runAuthorizer: RunAuthorizer = {
        authorize:
            over.authorize ??
            ((input) => {
                authorizations.push(input);
                return okAsync({
                    identity: OWNER,
                    scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: PROJECT_ID },
                    provenance: input.provenance,
                    runFrame: input.frame,
                    auth: input.auth,
                });
            }),
        revoke: () => okAsync(undefined),
        revokeByMandateId: () => okAsync(undefined),
        suspend: () => okAsync(undefined),
        renew: () => okAsync(undefined),
    };
    return { launches, inputs, authorizations, runLauncher, runAuthorizer };
}

function depsOf(d: ReturnType<typeof doubles>, over: Partial<RetryRunDeps> = {}): RetryRunDeps {
    return {
        pool,
        executeAnalysisWorkflow: () => Promise.reject(new Error("the launcher starts the workflow")),
        runAuthorizer: d.runAuthorizer,
        runLauncher: d.runLauncher,
        runModels: TEST_RUN_MODELS,
        services: testCatalogServices(createInMemoryCatalog()),
        moveFileIndexToScope: fileIndexScopeMove({
            pool,
            runAuthorizer: d.runAuthorizer,
            workflow: () => Promise.reject(new Error("no legacy file index table")),
        }),
        ...over,
    };
}

function countingMove() {
    let count = 0;
    return {
        count: () => count,
        moveFileIndexToScope: () => {
            count += 1;
            return Promise.resolve();
        },
    };
}

describe("retryRun", () => {
    it("exports retryRun from the package barrel", () => {
        expect(barrel.retryRun).toBe(retryRun);
    });

    it("starts a new run linked to the failed run under caller authorization and appends no synthetic chat prose", async () => {
        const d = doubles();
        const auth = makeLocalAuth();
        const res = await retryRun(depsOf(d), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OWNER,
            auth,
        });
        expect(res.isOk()).toBe(true);
        const value = res._unsafeUnwrap();
        expect(value.retriedFromRunId).toBe(FAILED_RUN_ID);
        expect(value.planId).toBe(PLAN_ID);
        expect(value.runId).not.toBe(FAILED_RUN_ID);

        expect(d.authorizations).toHaveLength(1);
        expect(d.authorizations[0]?.auth).toBe(auth);
        expect(d.authorizations[0]?.provenance).toEqual({ agentId: "run-retry", callPath: ["run-retry"] });
        expect(d.launches).toEqual([{ workflowId: value.runId }]);

        const row = (await queryRun(pool, value.runId))._unsafeUnwrap();
        expect(row?.retriedFromRunId).toBe(FAILED_RUN_ID);
        expect(row?.planId).toBe(PLAN_ID);
        expect(row?.threadId).toBe(THREAD_ID);
        expect(row?.userId).toBe(OWNER.user);

        // No synthetic chat record is appended to the thread.
        const history = (await createThreadHistory(pool).loadRecent(THREAD_ID))._unsafeUnwrap();
        expect(history).toEqual([]);

        // The caller's thread is subscribed to the new run.
        const subs = (await subscribersOf(pool, value.runId))._unsafeUnwrap();
        expect(subs.map((s) => s.threadId)).toContain(THREAD_ID);
    });

    it.each(["running", "completed"] as const)("refuses a run that is not failed, partial, or canceled (%s)", async (status) => {
        const runId = `run-${status}`;
        (
            await insertRun(pool, {
                runId,
                analysisId: ANALYSIS_ID,
                threadId: THREAD_ID,
                workflowName: "executeAnalysis",
                planId: PLAN_ID,
                userId: OWNER.user,
            })
        )._unsafeUnwrap();
        if (status !== "running") {
            (await updateRunStatus(pool, runId, status))._unsafeUnwrap();
        }
        const d = doubles();
        const res = await retryRun(depsOf(d), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(res.isErr()).toBe(true);
        expect(res._unsafeUnwrapErr()).toEqual({ type: "run_not_failed", runId, status });
        expect(d.authorizations).toHaveLength(0);
        expect(d.launches).toHaveLength(0);
    });

    it("refuses a run belonging to another analysis as run_not_found", async () => {
        const d = doubles();
        const res = await retryRun(depsOf(d), {
            analysisId: OTHER_ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(res.isErr()).toBe(true);
        expect(res._unsafeUnwrapErr()).toEqual({ type: "run_not_found", runId: FAILED_RUN_ID });
        expect(d.authorizations).toHaveLength(0);
    });

    it("refuses a failed run with no plan", async () => {
        const noPlanRun = "run-no-plan";
        (
            await insertRun(pool, {
                runId: noPlanRun,
                analysisId: ANALYSIS_ID,
                workflowName: "executeAnalysis",
                planId: null,
                userId: OWNER.user,
            })
        )._unsafeUnwrap();
        (await updateRunStatus(pool, noPlanRun, "failed", "boom"))._unsafeUnwrap();

        const d = doubles();
        const res = await retryRun(depsOf(d), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: noPlanRun,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(res.isErr()).toBe(true);
        expect(res._unsafeUnwrapErr()).toEqual({ type: "run_has_no_plan", runId: noPlanRun });
    });

    it("enforces thread ownership when threadId is explicit and protects private threads when omitted", async () => {
        const d = doubles();
        const explicitOther = await retryRun(depsOf(d), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OTHER_USER,
            auth: makeLocalAuth(),
        });
        expect(explicitOther.isErr()).toBe(true);
        expect(explicitOther._unsafeUnwrapErr()).toEqual({ type: "not_thread_owner" });

        // Omitting threadId as another user launches without attaching or subscribing OWNER's private thread.
        const omittedOther = await retryRun(depsOf(d), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            identity: OTHER_USER,
            auth: makeLocalAuth(),
        });
        expect(omittedOther.isOk()).toBe(true);
        const retried = omittedOther._unsafeUnwrap();
        const row = (await queryRun(pool, retried.runId))._unsafeUnwrap();
        expect(row?.threadId).toBeNull();
        expect(row?.retriedFromRunId).toBe(FAILED_RUN_ID);
        expect(row?.userId).toBe(OTHER_USER.user);
        const subs = (await subscribersOf(pool, retried.runId))._unsafeUnwrap();
        expect(subs).toEqual([]);
    });

    it("fails the reserved run cleanly when RunAuthorizer refuses or rejects, without moving the file index", async () => {
        const mover = countingMove();
        const d = doubles({
            authorize: () => errAsync({ reason: "credential_expired", credential: true, suspend: false }),
        });
        const res = await retryRun(depsOf(d, { moveFileIndexToScope: mover.moveFileIndexToScope }), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(res.isErr()).toBe(true);
        expect(res._unsafeUnwrapErr()).toEqual({ type: "not_authorized", kind: "credential", reason: "credential_expired" });
        expect(mover.count()).toBe(0);

        const runs = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(runs).toHaveLength(2);
        const reserved = runs.find((r) => r.runId !== FAILED_RUN_ID);
        expect(reserved?.retriedFromRunId).toBe(FAILED_RUN_ID);
        expect(reserved?.status).toBe("failed");

        // A throwing/rejecting RunAuthorizer must also be converted cleanly and fail its reserved row.
        const throwingD = doubles({
            authorize: () => {
                throw new Error("auth boom");
            },
        });
        const thrownRes = await retryRun(depsOf(throwingD), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(thrownRes.isErr()).toBe(true);
        expect(thrownRes._unsafeUnwrapErr()).toMatchObject({ type: "not_authorized", kind: "failed" });
        const afterThrowRuns = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(afterThrowRuns).toHaveLength(3);
        expect(afterThrowRuns.every((r) => r.status === "failed")).toBe(true);
    });

    it("returns plan_already_running without subscribing the caller thread or moving the file index", async () => {
        const activeRunId = "run-active-1";
        (
            await insertRun(pool, {
                runId: activeRunId,
                analysisId: ANALYSIS_ID,
                threadId: null,
                workflowName: "executeAnalysis",
                planId: PLAN_ID,
                userId: OWNER.user,
            })
        )._unsafeUnwrap();

        const mover = countingMove();
        const d = doubles();
        const res = await retryRun(depsOf(d, { moveFileIndexToScope: mover.moveFileIndexToScope }), {
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(res.isErr()).toBe(true);
        expect(res._unsafeUnwrapErr()).toEqual({ type: "plan_already_running", planId: PLAN_ID, activeRunId });
        expect(d.authorizations).toHaveLength(0);
        expect(mover.count()).toBe(0);
        // Caller's thread must NOT be subscribed to the unrelated active run.
        const subs = (await subscribersOf(pool, activeRunId))._unsafeUnwrap();
        expect(subs).toEqual([]);
        const runs = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(runs).toHaveLength(2);
    });

    it("refuses cross-analysis or wrong-plan retriedFromRunId inside the reservation transaction", async () => {
        const otherPlanId = "pln-0000000b";
        (await upsertPlan(pool, { planId: otherPlanId, analysisId: ANALYSIS_ID, plan }))._unsafeUnwrap();
        const d = doubles();
        const wrongPlan = await launchRetryPlanRun(depsOf(d), {
            session: {
                identity: OWNER,
                auth: makeLocalAuth(),
                scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: PROJECT_ID, threadId: THREAD_ID },
                provenance: { agentId: "test", callPath: ["test"] },
            },
            planId: otherPlanId,
            retriedFromRunId: FAILED_RUN_ID,
            explicitThread: true,
        });
        expect(wrongPlan.isErr()).toBe(true);
        expect(wrongPlan._unsafeUnwrapErr()).toEqual({ type: "run_not_found", runId: FAILED_RUN_ID });
        expect(d.authorizations).toHaveLength(0);
    });

    it("falls back to threadless when an inferred thread is archived concurrently before reservation", async () => {
        (await createThreadStore(pool).archiveThread(THREAD_ID))._unsafeUnwrap();
        const d = doubles();
        const res = await launchRetryPlanRun(depsOf(d), {
            session: {
                identity: OWNER,
                auth: makeLocalAuth(),
                scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: PROJECT_ID, threadId: THREAD_ID },
                provenance: { agentId: "run-retry", callPath: ["run-retry"] },
            },
            planId: PLAN_ID,
            retriedFromRunId: FAILED_RUN_ID,
            explicitThread: false,
        });
        expect(res.isOk()).toBe(true);
        const row = (await queryRun(pool, res._unsafeUnwrap().runId))._unsafeUnwrap();
        expect(row?.threadId).toBeNull();
        expect(row?.retriedFromRunId).toBe(FAILED_RUN_ID);
    });

    it("rejects self-referencing retried_from_run_id at the database constraint", async () => {
        const res = await insertRun(pool, {
            runId: "run-self-1",
            analysisId: ANALYSIS_ID,
            workflowName: "executeAnalysis",
            planId: PLAN_ID,
            retriedFromRunId: "run-self-1",
        });
        expect(res.isErr()).toBe(true);
        expect(res._unsafeUnwrapErr().type).toBe("constraint_violation");
    });
});

const CHAIN_PLAN_ID = "pln-0000000c";

function chainStep(id: string, dependsOn: string[]) {
    return {
        id,
        name: `Step ${id}`,
        track: "test",
        step_type: "analysis",
        question: `do ${id}`,
        acceptance_criteria: ["completes"],
        depends_on: dependsOn,
        agent: "analyst",
        maxSteps: 30,
    };
}

const chainPlan = {
    title: "Chain",
    analytical_narrative: "three steps in a chain",
    steps: [chainStep("step-a", []), chainStep("step-b", ["step-a"]), chainStep("step-c", ["step-b"])],
    created_at: "2026-01-01T00:00:00Z",
};

type StepEnd = UpdateStepExecutionInput["status"] | "pending";

/**
 * A run of the chain plan with its step rows: each step of `steps` ends as given, each step of `reused` is a reused row
 * of the run that ran it, and the run ends with `status`.
 */
async function chainRun(
    runId: string,
    status: RunStatus,
    steps: Record<string, StepEnd>,
    lineage: { readonly retriedFromRunId?: string; readonly reused?: Record<string, string>; readonly planId?: string } = {},
): Promise<void> {
    (
        await insertRun(pool, {
            runId,
            analysisId: ANALYSIS_ID,
            threadId: THREAD_ID,
            workflowName: "executeAnalysis",
            planId: lineage.planId ?? CHAIN_PLAN_ID,
            userId: OWNER.user,
            retriedFromRunId: lineage.retriedFromRunId ?? null,
        })
    )._unsafeUnwrap();
    const reused = Object.entries(lineage.reused ?? {}).map(([stepId, reusedFromRunId]) => ({ stepId, reusedFromRunId }));
    const fresh = Object.keys(steps).map((stepId) => ({ stepId, reusedFromRunId: undefined }));
    const rows = [...reused, ...fresh].map((row, wave) => ({ runId, analysisId: ANALYSIS_ID, wave, agentId: "analyst", ...row }));
    (await seedStepExecutions(pool, rows))._unsafeUnwrap();
    for (const [stepId, end] of Object.entries(steps)) {
        if (end === "pending") continue;
        (await updateStepExecution(pool, runId, stepId, { status: end }))._unsafeUnwrap();
    }
    if (status !== "running") (await updateRunStatus(pool, runId, status))._unsafeUnwrap();
}

async function retryChain(runId: string) {
    const d = doubles();
    const res = await retryRun(depsOf(d), {
        analysisId: ANALYSIS_ID,
        projectId: PROJECT_ID,
        runId,
        threadId: THREAD_ID,
        identity: OWNER,
        auth: makeLocalAuth(),
    });
    expect(res.isOk()).toBe(true);
    expect(d.inputs).toHaveLength(1);
    return { retry: res._unsafeUnwrap(), input: d.inputs[0] };
}

describe("retryRun from the first unfinished step", () => {
    beforeEach(async () => {
        (await upsertPlan(pool, { planId: CHAIN_PLAN_ID, analysisId: ANALYSIS_ID, plan: chainPlan }))._unsafeUnwrap();
    });

    it("reuses the completed steps of a partial run, and runs the failed and skipped steps again", async () => {
        await chainRun("run-partial-1", "partial", { "step-a": "completed", "step-b": "failed", "step-c": "skipped", synthesis: "skipped" });
        const { retry, input } = await retryChain("run-partial-1");
        expect(retry.retriedFromRunId).toBe("run-partial-1");
        expect(input).toHaveProperty("reusedStepRunById", { "step-a": "run-partial-1" });
    });

    it("runs a blocked and a canceled step of a canceled run again", async () => {
        await chainRun("run-canceled-1", "canceled", { "step-a": "completed", "step-b": "blocked", "step-c": "canceled" });
        const { input } = await retryChain("run-canceled-1");
        expect(input).toHaveProperty("reusedStepRunById", { "step-a": "run-canceled-1" });
    });

    it("runs a step that was still running, and a pending step, of a canceled run again", async () => {
        await chainRun("run-canceled-2", "canceled", { "step-a": "completed", "step-b": "running", "step-c": "pending" });
        const { input } = await retryChain("run-canceled-2");
        expect(input).toHaveProperty("reusedStepRunById", { "step-a": "run-canceled-2" });
    });

    it("points a chained retry at the run that ran each reused step", async () => {
        await chainRun("run-chain-1", "partial", { "step-a": "completed", "step-b": "failed", "step-c": "skipped" });
        await chainRun(
            "run-chain-2",
            "partial",
            { "step-b": "completed", "step-c": "failed" },
            { retriedFromRunId: "run-chain-1", reused: { "step-a": "run-chain-1" } },
        );
        const { input } = await retryChain("run-chain-2");
        expect(input).toHaveProperty("reusedStepRunById", { "step-a": "run-chain-1", "step-b": "run-chain-2" });
    });

    it("runs each step of a failed run again, also a step that completed", async () => {
        await chainRun("run-failed-chain", "failed", { "step-a": "completed", "step-b": "failed", "step-c": "skipped" });
        const { input } = await retryChain("run-failed-chain");
        expect(input).toHaveProperty("reusedStepRunById", {});
    });

    it("needs no executor for a reused step: an agent retired after the source run does not refuse the retry", async () => {
        const retiredPlan = {
            ...chainPlan,
            steps: [{ ...chainStep("step-a", []), agent: "retired-agent" }, chainStep("step-b", ["step-a"]), chainStep("step-c", ["step-b"])],
        };
        (await upsertPlan(pool, { planId: "pln-0000000d", analysisId: ANALYSIS_ID, plan: retiredPlan }))._unsafeUnwrap();
        await chainRun("run-retired", "partial", { "step-a": "completed", "step-b": "failed", "step-c": "skipped" }, { planId: "pln-0000000d" });
        const { input } = await retryChain("run-retired");
        expect(input).toHaveProperty("reusedStepRunById", { "step-a": "run-retired" });
    });

    it("runs each step again when a partial run completed no step", async () => {
        await chainRun("run-partial-none", "partial", { "step-a": "failed", "step-b": "skipped", "step-c": "skipped" });
        const { input } = await retryChain("run-partial-none");
        expect(input).toHaveProperty("reusedStepRunById", {});
    });
});
