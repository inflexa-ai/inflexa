import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { withSchemaBesideEngine } from "../../__tests__/setup/postgres.js";
import { noDeadRun, recordingRunLauncher, START_REFUSED } from "../../__tests__/setup/run-launcher.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS } from "../../catalog/memory.js";
import type { AuthorizeRunInput, RunAuthorizer } from "../../execution/run-authorizer.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { archiveThreadRow } from "../../memory/__fixtures__/archive-thread.js";
import { insertRun, queryRun, queryRunsByAnalysis, updateRunStatus, upsertAnalysis, upsertPlan, type RunStatus } from "../../state/index.js";
import { setAnalysisProject } from "../../state/outputs.js";
import { seedStepExecutions, updateStepExecution, type UpdateStepExecutionInput } from "../../state/step-executions.js";
import { subscribersOf } from "../../state/run-subscriptions.js";
import { retryRun, type RetryRunDeps, type RetryRunInput } from "../retry-run.js";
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

let drop: () => Promise<void>;
let pool: Pool;
let rig: DbosTestRig;

// The rig launches DBOS, which makes the `dbos` schema that the test of a pause reads.
beforeAll(async () => {
    rig = await setupDbosForTests("retry_run_rig");
});

afterAll(async () => {
    await rig.drop();
});

beforeEach(async () => {
    ({ pool, drop } = await withSchemaBesideEngine("retry_run"));
    (await upsertAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
    (await upsertAnalysis(pool, OTHER_ANALYSIS_ID))._unsafeUnwrap();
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

function doubles(over: { authorize?: RunAuthorizer["authorize"]; failsToStart?: boolean } = {}) {
    const { runLauncher, launches } = recordingRunLauncher(pool, { failsToStart: over.failsToStart });
    const authorizations: AuthorizeRunInput[] = [];
    let revokes = 0;
    const runAuthorizer: RunAuthorizer = {
        authorize:
            over.authorize ??
            ((input) => {
                authorizations.push(input);
                return okAsync({
                    runSession: {
                        identity: OWNER,
                        scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: PROJECT_ID },
                        provenance: input.provenance,
                        runFrame: input.frame,
                        auth: input.auth,
                    },
                    mandateId: `mandate-${authorizations.length}`,
                });
            }),
        revoke: () => {
            revokes += 1;
            return okAsync(undefined);
        },
        revokeByMandateId: () => okAsync(undefined),
        suspend: () => okAsync(undefined),
        renew: () => okAsync(undefined),
    };
    return { launches, authorizations, runLauncher, runAuthorizer, revokes: () => revokes };
}

function depsOf(d: ReturnType<typeof doubles>, over: Partial<RetryRunDeps> = {}): RetryRunDeps {
    return {
        pool,
        executeAnalysisWorkflow: () => Promise.reject(new Error("the launcher starts the workflow")),
        runAuthorizer: d.runAuthorizer,
        runLauncher: d.runLauncher,
        endDeadRun: noDeadRun,
        runModels: TEST_RUN_MODELS,
        services: testCatalogServices(createInMemoryCatalog()),
        ...over,
    };
}

function retryInput(over: Partial<RetryRunInput> = {}): RetryRunInput {
    return {
        attemptId: crypto.randomUUID(),
        analysisId: ANALYSIS_ID,
        projectId: PROJECT_ID,
        runId: FAILED_RUN_ID,
        identity: OWNER,
        auth: makeLocalAuth(),
        ...over,
    };
}

/** The project that the record of the analysis names, or `null` with no record. */
async function projectOfAnalysis(): Promise<string | null> {
    const { rows } = await pool.query<{ project_id: string }>("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = $1", [ANALYSIS_ID]);
    return rows[0]?.project_id ?? null;
}

describe("retryRun", () => {
    it("exports retryRun from the package barrel", () => {
        expect(barrel.retryRun).toBe(retryRun);
    });

    it("returns the same run when the caller replays the attempt after completion", async () => {
        const d = doubles();
        const deps = depsOf(d);
        const input = {
            attemptId: "25a98360-2907-4a2d-b0d8-c7a196046e4c",
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        };
        const first = (await retryRun(deps, input))._unsafeUnwrap();
        (await updateRunStatus(pool, first.runId, "completed"))._unsafeUnwrap();
        expect(await projectOfAnalysis()).toBe(PROJECT_ID);
        (await setAnalysisProject(pool, ANALYSIS_ID, "proj-later"))._unsafeUnwrap();

        const replay = (await retryRun(deps, input))._unsafeUnwrap();

        expect(first.runId).toBe(input.attemptId);
        expect(replay).toEqual(first);
        expect(d.launches.map((launch) => launch.workflowId)).toEqual([first.runId]);
        expect(await projectOfAnalysis()).toBe("proj-later");
        const runs = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(runs.map((run) => run.runId)).toEqual([first.runId, FAILED_RUN_ID]);

        const intentional = (await retryRun(deps, { ...input, attemptId: crypto.randomUUID() }))._unsafeUnwrap();
        expect(intentional.runId).not.toBe(first.runId);
        expect((await queryRun(pool, intentional.runId))._unsafeUnwrap()?.retriedFromRunId).toBe(FAILED_RUN_ID);
        expect((await retryRun(deps, input))._unsafeUnwrap()).toEqual(first);
    });

    it("returns the accepted run on a replay after the requested thread is archived", async () => {
        const d = doubles();
        const input: RetryRunInput = {
            attemptId: crypto.randomUUID(),
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        };
        const first = (await retryRun(depsOf(d), input))._unsafeUnwrap();
        await archiveThreadRow(pool, THREAD_ID);

        expect((await retryRun(depsOf(d), input))._unsafeUnwrap()).toEqual(first);
        expect(d.launches.map((launch) => launch.workflowId)).toEqual([first.runId]);
    });

    it("refuses an attempt id that is the id of a run that no retry started", async () => {
        const id = crypto.randomUUID();
        (await insertRun(pool, { runId: id, analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId: PLAN_ID, userId: OWNER.user }))._unsafeUnwrap();
        const d = doubles();

        expect((await retryRun(depsOf(d), { ...retryInput(), attemptId: id }))._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_conflict" });
        expect(d.launches).toEqual([]);
    });

    it("starts one of two requests with one attempt id and different source runs, and refuses the other", async () => {
        const other = "run-failed-2";
        (
            await insertRun(pool, { runId: other, analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId: PLAN_ID, userId: OWNER.user })
        )._unsafeUnwrap();
        (await updateRunStatus(pool, other, "failed"))._unsafeUnwrap();
        const d = doubles();
        const input = retryInput();

        const outcomes = await Promise.all([FAILED_RUN_ID, other].map((runId) => retryRun(depsOf(d), { ...input, runId })));

        const refusals = outcomes.flatMap((outcome) =>
            outcome.match(
                () => [],
                (refusal) => [refusal],
            ),
        );
        expect(refusals).toEqual([{ type: "retry_attempt_conflict" }]);
        expect(d.launches).toHaveLength(1);
        expect(d.revokes()).toBe(d.authorizations.length - 1);
    });

    it("subscribes no thread that a person archives during the authorization", async () => {
        const archiving = (d: ReturnType<typeof doubles>): RetryRunDeps =>
            depsOf(d, {
                runAuthorizer: {
                    ...d.runAuthorizer,
                    authorize: (input) => ResultAsync.fromSafePromise(archiveThreadRow(pool, THREAD_ID)).andThen(() => d.runAuthorizer.authorize(input)),
                },
            });

        const named = doubles();
        expect((await retryRun(archiving(named), retryInput({ threadId: THREAD_ID })))._unsafeUnwrapErr()).toEqual({ type: "thread_not_found" });
        expect(named.launches).toEqual([]);
        expect(named.revokes()).toBe(1);
    });

    it("starts with no thread when a person archives the thread of the source run during the authorization", async () => {
        const d = doubles();
        const deps = depsOf(d, {
            runAuthorizer: {
                ...d.runAuthorizer,
                authorize: (input) =>
                    ResultAsync.fromSafePromise(pool.query("UPDATE cortex_analysis_threads SET deleted_at = NOW() WHERE thread_id = $1", [THREAD_ID])).andThen(
                        () => d.runAuthorizer.authorize(input),
                    ),
            },
        });
        const input = retryInput();

        expect((await retryRun(deps, input))._unsafeUnwrap().runId).toBe(input.attemptId);
        expect((await queryRun(pool, input.attemptId))._unsafeUnwrap()?.threadId).toBeNull();
        expect((await subscribersOf(pool, input.attemptId))._unsafeUnwrap()).toEqual([]);
        expect(d.revokes()).toBe(d.authorizations.length - 1);
    });

    it("gives one run to two equal requests at the same time, and one authorization stays", async () => {
        const d = doubles();
        const input = retryInput();

        const outcomes = await Promise.all([1, 2].map(() => retryRun(depsOf(d), input)));

        const accepted = { runId: input.attemptId, retriedFromRunId: FAILED_RUN_ID, planId: PLAN_ID };
        expect(outcomes.map((outcome) => outcome._unsafeUnwrap())).toEqual([accepted, accepted]);
        expect(d.launches).toHaveLength(1);
        expect(d.revokes()).toBe(d.authorizations.length - 1);
    });

    it("leaves nothing when the start fails, and a replay of the attempt starts the run", async () => {
        const failing = doubles({ failsToStart: true });
        const input = retryInput();

        expect((await retryRun(depsOf(failing), input))._unsafeUnwrapErr()).toEqual({ type: "launch_failed", cause: START_REFUSED });
        expect(failing.revokes()).toBe(1);
        expect((await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap()).toHaveLength(1);

        const d = doubles();
        expect((await retryRun(depsOf(d), input))._unsafeUnwrap().runId).toBe(input.attemptId);
        expect(d.launches).toHaveLength(1);
    });

    it("refuses an attempt id that is not a UUID", async () => {
        const d = doubles();
        const res = await retryRun(depsOf(d), {
            attemptId: "attempt-1",
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(res._unsafeUnwrapErr()).toEqual({ type: "scope_refused", reason: "attemptId must be a UUID" });
        expect((await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap()).toHaveLength(1);
    });

    it("starts the run on a replay of an attempt whose authorization was refused", async () => {
        const refusing = doubles({ authorize: () => errAsync({ reason: "credential_expired", credential: true, suspend: false }) });
        const input = retryInput();
        expect((await retryRun(depsOf(refusing), input))._unsafeUnwrapErr()).toMatchObject({ type: "not_authorized", kind: "credential" });

        const d = doubles();
        const replay = (await retryRun(depsOf(d), input))._unsafeUnwrap();

        expect(replay).toEqual({ runId: input.attemptId, retriedFromRunId: FAILED_RUN_ID, planId: PLAN_ID });
        expect((await queryRun(pool, replay.runId))._unsafeUnwrap()).toMatchObject({ status: "running", threadId: THREAD_ID, mandateId: "mandate-1" });
    });

    it("refuses a replay that changes the person, the analysis, the source run, or the thread", async () => {
        const d = doubles();
        const deps = depsOf(d);
        const input: RetryRunInput = {
            attemptId: crypto.randomUUID(),
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        };
        const first = (await retryRun(deps, input))._unsafeUnwrap();
        (await updateRunStatus(pool, first.runId, "completed"))._unsafeUnwrap();

        const mismatches: readonly Partial<RetryRunInput>[] = [
            { identity: OTHER_USER },
            { analysisId: OTHER_ANALYSIS_ID },
            { runId: "another-source-run" },
            { threadId: "another-thread" },
        ];
        for (const mismatch of mismatches) {
            const refused = await retryRun(deps, { ...input, ...mismatch });
            expect(refused._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_conflict" });
        }
        const runs = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(runs.map((run) => run.runId)).toEqual([first.runId, FAILED_RUN_ID]);
        expect(d.launches.map((launch) => launch.workflowId)).toEqual([first.runId]);
    });

    it("starts a new run linked to the failed run under caller authorization and appends no synthetic chat prose", async () => {
        const d = doubles();
        await pool.query("UPDATE cortex_runs SET approved_at = now() WHERE run_id = $1", [FAILED_RUN_ID]);
        const auth = makeLocalAuth();
        const res = await retryRun(depsOf(d), {
            attemptId: crypto.randomUUID(),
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
        expect(d.launches.map((launch) => launch.workflowId)).toEqual([value.runId]);

        const row = (await queryRun(pool, value.runId))._unsafeUnwrap();
        expect(row?.retriedFromRunId).toBe(FAILED_RUN_ID);
        expect(row?.planId).toBe(PLAN_ID);
        expect(row?.threadId).toBe(THREAD_ID);
        expect(row?.userId).toBe(OWNER.user);

        // The approval belongs to the run that it started, not to the retry.
        const { rows: approvals } = await pool.query("SELECT approved_at FROM cortex_runs WHERE run_id = $1", [value.runId]);
        expect(approvals).toEqual([{ approved_at: null }]);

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
            attemptId: crypto.randomUUID(),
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
            attemptId: crypto.randomUUID(),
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
            attemptId: crypto.randomUUID(),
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
            attemptId: crypto.randomUUID(),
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
            attemptId: crypto.randomUUID(),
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

    it("leaves no run when RunAuthorizer refuses or rejects, without moving the analysis", async () => {
        const d = doubles({
            authorize: () => errAsync({ reason: "credential_expired", credential: true, suspend: false }),
        });
        const res = await retryRun(depsOf(d), {
            attemptId: crypto.randomUUID(),
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(res.isErr()).toBe(true);
        expect(res._unsafeUnwrapErr()).toEqual({ type: "not_authorized", kind: "credential", reason: "credential_expired" });
        expect(await projectOfAnalysis()).toBeNull();

        const throwingD = doubles({
            authorize: () => {
                throw new Error("auth boom");
            },
        });
        const thrownRes = await retryRun(depsOf(throwingD), {
            attemptId: crypto.randomUUID(),
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            threadId: THREAD_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        });
        expect(thrownRes.isErr()).toBe(true);
        expect(thrownRes._unsafeUnwrapErr()).toMatchObject({ type: "not_authorized", kind: "failed" });
        const runs = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(runs.map((run) => run.runId)).toEqual([FAILED_RUN_ID]);
    });

    it("returns plan_already_running without subscribing the caller thread or moving the analysis", async () => {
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

        const d = doubles();
        const res = await retryRun(depsOf(d), {
            attemptId: crypto.randomUUID(),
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
        expect(await projectOfAnalysis()).toBeNull();
        // Caller's thread must NOT be subscribed to the unrelated active run.
        const subs = (await subscribersOf(pool, activeRunId))._unsafeUnwrap();
        expect(subs).toEqual([]);
        const runs = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(runs).toHaveLength(2);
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
        attemptId: crypto.randomUUID(),
        analysisId: ANALYSIS_ID,
        projectId: PROJECT_ID,
        runId,
        threadId: THREAD_ID,
        identity: OWNER,
        auth: makeLocalAuth(),
    });
    expect(res.isOk()).toBe(true);
    expect(d.launches).toHaveLength(1);
    return { retry: res._unsafeUnwrap(), input: d.launches[0]?.input };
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

    it("reuses the completed steps of a failed run", async () => {
        await chainRun("run-failed-chain", "failed", { "step-a": "completed", "step-b": "canceled", "step-c": "skipped", synthesis: "skipped" });
        const { input } = await retryChain("run-failed-chain");
        expect(input).toHaveProperty("reusedStepRunById", { "step-a": "run-failed-chain" });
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

    for (const status of ["partial", "failed"] as const) {
        it(`runs each step again when a ${status} run completed no step`, async () => {
            await chainRun(`run-${status}-none`, status, { "step-a": "failed", "step-b": "skipped", "step-c": "skipped" });
            const { input } = await retryChain(`run-${status}-none`);
            expect(input).toHaveProperty("reusedStepRunById", {});
        });
    }
});
