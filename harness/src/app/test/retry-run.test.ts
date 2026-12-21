import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ResultAsync, err, errAsync, okAsync } from "neverthrow";
import pg, { type Pool } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS } from "../../catalog/memory.js";
import type { AuthorizeRunInput, RunAuthorizer } from "../../execution/run-authorizer.js";
import type { RunLauncher } from "../../execution/run-launcher.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { createThreadStore } from "../../memory/thread-store.js";
import {
    insertRun,
    ORPHANED_RUN_GRACE_MS,
    queryRun,
    queryRunsByAnalysis,
    setRunMandate,
    updateRunStatus,
    upsertAnalysis,
    upsertPlan,
    type RunStatus,
} from "../../state/index.js";
import { seedStepExecutions, updateStepExecution, type UpdateStepExecutionInput } from "../../state/step-executions.js";
import { subscribersOf } from "../../state/run-subscriptions.js";
import { fileIndexScopeMove } from "../../tasks/file-index-move.js";
import { launchRetryPlanRun } from "../../tools/execute-analysis.js";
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

let rig: DbosTestRig;
let pool: Pool;

beforeEach(async () => {
    // A retry attempt reads `dbos.workflow_status`, thus the tests run against a launched engine.
    rig = await setupDbosForTests("retry_run");
    pool = rig.pool;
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
    await rig.drop();
});

/** `launchFails` rejects before DBOS writes the workflow. `launchCommitsThenFails` writes the workflow row, then rejects. */
function doubles(over: { authorize?: RunAuthorizer["authorize"]; launchFails?: boolean; launchCommitsThenFails?: boolean } = {}) {
    const launches: Array<{ workflowId: string }> = [];
    const inputs: unknown[] = [];
    const authorizations: AuthorizeRunInput[] = [];
    const revokedMandates: string[] = [];
    let revokes = 0;
    const runLauncher: RunLauncher = {
        launch: (_workflow, options, input) => {
            if (over.launchFails) return Promise.reject(new Error("launch boom"));
            if (over.launchCommitsThenFails) {
                return pool
                    .query({ text: "INSERT INTO dbos.workflow_status (workflow_uuid, status) VALUES ($1, 'PENDING')", values: [options.workflowId] })
                    .then(() => Promise.reject(new Error("launch boom after the commit")));
            }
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
        revoke: () => {
            revokes += 1;
            return okAsync(undefined);
        },
        revokeByMandateId: ({ mandateId }) => {
            revokedMandates.push(mandateId);
            return okAsync(undefined);
        },
        suspend: () => okAsync(undefined),
        renew: () => okAsync(undefined),
    };
    return { launches, inputs, authorizations, runLauncher, runAuthorizer, revokes: () => revokes, revokedMandates };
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

function retryAttempt(threadId: string | null) {
    return {
        attemptId: crypto.randomUUID(),
        userId: OWNER.user,
        orgId: OWNER.org,
        analysisId: ANALYSIS_ID,
        projectId: PROJECT_ID,
        sourceRunId: FAILED_RUN_ID,
        requestedThreadId: threadId,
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

/** Move the `started_at` of a run past the repair grace, as if its dispatcher stopped long ago. */
async function ageRun(runId: string): Promise<void> {
    const stale = new Date(Date.now() - ORPHANED_RUN_GRACE_MS - 1_000).toISOString();
    await pool.query("UPDATE cortex_runs SET started_at = $2 WHERE run_id = $1", [runId, stale]);
}

async function retryRunOf(): Promise<string> {
    const run = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap().find((row) => row.runId !== FAILED_RUN_ID);
    if (run === undefined) throw new Error("the retry reserved no run");
    return run.runId;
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

    it("returns the same run when the caller replays the attempt after completion", async () => {
        const d = doubles();
        const mover = countingMove();
        const deps = depsOf(d, { moveFileIndexToScope: mover.moveFileIndexToScope });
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

        const replay = (await retryRun(deps, input))._unsafeUnwrap();

        expect(replay).toEqual(first);
        expect(d.launches).toEqual([{ workflowId: first.runId }]);
        expect(mover.count()).toBe(1);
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
        (await createThreadStore(pool).archiveThread(THREAD_ID))._unsafeUnwrap();

        expect((await retryRun(depsOf(d), input))._unsafeUnwrap()).toEqual(first);
        expect(d.launches).toEqual([{ workflowId: first.runId }]);
    });

    it("keeps the mandate reference of a reopened run when a late dispatcher writes its stale token", async () => {
        const entered = Promise.withResolvers<undefined>();
        const gate = Promise.withResolvers<undefined>();
        const accepting = doubles();
        const writes: boolean[] = [];
        let calls = 0;
        // The host writes the reference of the mandate that it made under the token of the dispatch, and refuses when the
        // write gives false.
        const hostWrite = (input: AuthorizeRunInput, mandateId: string) =>
            setRunMandate(pool, { runId: input.frame.runId, mandateId, dispatchToken: input.dispatchToken ?? "" })
                .mapErr((error) => ({ reason: error.type, suspend: false }))
                .andThen((written) => {
                    writes.push(written);
                    return written ? accepting.runAuthorizer.authorize(input) : errAsync({ reason: "a newer dispatch holds the run", suspend: false });
                });
        const d = doubles({
            authorize: (input) => {
                calls += 1;
                if (calls > 1) return hostWrite(input, "mandate-new");
                entered.resolve(undefined);
                return ResultAsync.fromSafePromise(gate.promise).andThen(() => hostWrite(input, "mandate-late"));
            },
        });
        const input = retryInput();
        const first = retryRun(depsOf(d), input);
        await entered.promise;
        const runId = await retryRunOf();
        await ageRun(runId);
        expect((await retryRun(depsOf(d), input))._unsafeUnwrap().runId).toBe(runId);

        gate.resolve(undefined);
        expect((await first)._unsafeUnwrapErr()).toMatchObject({ type: "not_authorized", reason: "a newer dispatch holds the run" });
        expect(writes).toEqual([true, false]);
        expect((await queryRun(pool, runId))._unsafeUnwrap()).toMatchObject({ status: "running", mandateId: "mandate-new" });
        expect(d.launches).toEqual([{ workflowId: runId }]);
    });

    it("revokes the mandate of a replaced dispatch with the credential of the dispatch that replaced it", async () => {
        const entered = Promise.withResolvers<undefined>();
        const gate = Promise.withResolvers<undefined>();
        const accepting = doubles();
        let calls = 0;
        const hostWrite = (input: AuthorizeRunInput, mandateId: string) =>
            setRunMandate(pool, { runId: input.frame.runId, mandateId, dispatchToken: input.dispatchToken ?? "" })
                .mapErr((error) => ({ reason: error.type, suspend: false }))
                .andThen(() => accepting.runAuthorizer.authorize(input));
        const d = doubles({
            authorize: (input) => {
                calls += 1;
                if (calls > 1) return hostWrite(input, "mandate-new");
                // The first dispatch writes its mandate, then it stalls before its start.
                return hostWrite(input, "mandate-first").andThen((session) => {
                    entered.resolve(undefined);
                    return ResultAsync.fromSafePromise(gate.promise).map(() => session);
                });
            },
        });
        const input = retryInput();
        const first = retryRun(depsOf(d), input);
        await entered.promise;
        const runId = await retryRunOf();
        await ageRun(runId);

        expect((await retryRun(depsOf(d), input))._unsafeUnwrap().runId).toBe(runId);

        expect(d.revokedMandates).toEqual(["mandate-first"]);
        expect((await queryRun(pool, runId))._unsafeUnwrap()).toMatchObject({ status: "running", mandateId: "mandate-new" });
        gate.resolve(undefined);
        // The stalled dispatch starts the workflow under its stale token, and the claim of that workflow ends the run.
        expect((await first)._unsafeUnwrap().runId).toBe(runId);
    });

    it("returns the accepted run after the source run is deleted", async () => {
        const input = retryInput();
        const first = (await retryRun(depsOf(doubles()), input))._unsafeUnwrap();
        await pool.query("DELETE FROM cortex_runs WHERE run_id = $1", [FAILED_RUN_ID]);

        expect((await retryRun(depsOf(doubles()), input))._unsafeUnwrap()).toEqual(first);
    });

    it("returns pending before any preflight while a dispatch holds the reservation, and fences the late refusal of an old dispatch", async () => {
        const entered = Promise.withResolvers<undefined>();
        const gate = Promise.withResolvers<undefined>();
        const accepting = doubles();
        let calls = 0;
        const d = doubles({
            authorize: (authorization) => {
                calls += 1;
                if (calls > 1) return accepting.runAuthorizer.authorize(authorization);
                entered.resolve(undefined);
                return new ResultAsync(gate.promise.then(() => err({ reason: "late refusal", suspend: false, credential: true })));
            },
        });
        const input = retryInput();
        const first = retryRun(depsOf(d), input);
        await entered.promise;
        const runId = await retryRunOf();

        // A preflight reads the catalog services, and this proxy throws on each read. Thus the pending answer must come first.
        const noPreflight = new Proxy(testCatalogServices(createInMemoryCatalog()), {
            get() {
                throw new Error("the preflight ran");
            },
        });
        expect((await retryRun(depsOf(d, { services: noPreflight }), input))._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_pending" });
        const raced = await launchRetryPlanRun(depsOf(d), {
            session: {
                identity: OWNER,
                auth: makeLocalAuth(),
                scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: PROJECT_ID },
                provenance: { agentId: "run-retry", callPath: ["run-retry"] },
            },
            planId: PLAN_ID,
            retriedFromRunId: FAILED_RUN_ID,
            retryAttempt: {
                attemptId: input.attemptId,
                userId: OWNER.user,
                orgId: OWNER.org,
                analysisId: ANALYSIS_ID,
                projectId: PROJECT_ID,
                sourceRunId: FAILED_RUN_ID,
                requestedThreadId: null,
            },
        });
        expect(raced._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_pending" });

        await ageRun(runId);
        const takeover = (await retryRun(depsOf(d), input))._unsafeUnwrap();
        expect(takeover.runId).toBe(runId);

        gate.resolve(undefined);
        expect((await first)._unsafeUnwrapErr()).toMatchObject({ type: "not_authorized", reason: "late refusal" });
        expect((await queryRun(pool, runId))._unsafeUnwrap()).toMatchObject({ status: "running", error: null });
        expect(d.launches).toEqual([{ workflowId: runId }]);
    });

    it("keeps the reference of a replaced mandate until its revoke succeeds, and starts nothing before that", async () => {
        const input = retryInput();
        // The host writes its mandate, and the start fails before a workflow exists.
        const first = doubles({ launchFails: true });
        const authorizeAs = (d: ReturnType<typeof doubles>, mandateId: string): RunAuthorizer => ({
            ...d.runAuthorizer,
            authorize: (request) =>
                setRunMandate(pool, { runId: request.frame.runId, mandateId, dispatchToken: request.dispatchToken ?? "" })
                    .mapErr((error) => ({ reason: error.type, suspend: false }))
                    .andThen(() => d.runAuthorizer.authorize(request)),
        });
        expect((await retryRun(depsOf(first, { runAuthorizer: authorizeAs(first, "mandate-first") }), input)).isErr()).toBe(true);
        const runId = await retryRunOf();

        const outage = doubles();
        const refused = await retryRun(
            depsOf(outage, {
                runAuthorizer: { ...authorizeAs(outage, "mandate-second"), revokeByMandateId: () => errAsync({ reason: "the host is down" }) },
            }),
            input,
        );

        expect(refused._unsafeUnwrapErr()).toMatchObject({ type: "not_authorized", kind: "failed", transient: true });
        expect(outage.authorizations).toEqual([]);
        expect(outage.launches).toEqual([]);
        // The plan slot is free, and the row still names the mandate that the host must stop.
        expect((await queryRun(pool, runId))._unsafeUnwrap()).toMatchObject({ status: "failed", mandateId: "mandate-first" });

        const repaired = doubles();
        expect((await retryRun(depsOf(repaired, { runAuthorizer: authorizeAs(repaired, "mandate-third") }), input))._unsafeUnwrap().runId).toBe(runId);
        expect(repaired.revokedMandates).toEqual(["mandate-first"]);
        expect((await queryRun(pool, runId))._unsafeUnwrap()).toMatchObject({ status: "running", mandateId: "mandate-third" });
    });

    it("frees the plan slot when the start of a retry fails with no workflow, thus a new attempt gets a new run with no restart", async () => {
        const failing = doubles({ launchFails: true });

        expect((await retryRun(depsOf(failing), retryInput()))._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_pending" });
        const failedStart = await retryRunOf();
        expect((await queryRun(pool, failedStart))._unsafeUnwrap()).toMatchObject({ status: "failed", error: "workflow start failed" });
        expect(failing.revokes()).toBe(1);

        const d = doubles();
        const next = (await retryRun(depsOf(d), retryInput()))._unsafeUnwrap();
        expect(next.runId).not.toBe(failedStart);
        expect(d.launches).toEqual([{ workflowId: next.runId }]);
    });

    it("keeps the run and its mandate when DBOS holds the workflow of a start that threw", async () => {
        const failing = doubles({ launchCommitsThenFails: true });
        const input = retryInput();

        expect((await retryRun(depsOf(failing), input))._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_pending" });
        const runId = await retryRunOf();
        try {
            expect((await queryRun(pool, runId))._unsafeUnwrap()).toMatchObject({ status: "running", error: null });
            expect(failing.revokes()).toBe(0);
            // The workflow row proves the start, thus a replay gives the run and launches nothing.
            const d = doubles();
            expect((await retryRun(depsOf(d), input))._unsafeUnwrap().runId).toBe(runId);
            expect(d.launches).toEqual([]);
        } finally {
            await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = $1", [runId]);
        }
    });

    it("starts a failed start again on a replay of the same attempt", async () => {
        const input = retryInput();
        expect((await retryRun(depsOf(doubles({ launchFails: true })), input))._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_pending" });
        const runId = await retryRunOf();

        const d = doubles();
        expect((await retryRun(depsOf(d), input))._unsafeUnwrap().runId).toBe(runId);
        expect(d.launches).toEqual([{ workflowId: runId }]);
        expect((await queryRun(pool, runId))._unsafeUnwrap()).toMatchObject({ status: "running", error: null });
    });

    it("starts a reopened run with no thread when its saved thread ID now names a thread of another user", async () => {
        const refusing = doubles({ authorize: () => errAsync({ reason: "credential_expired", credential: true, suspend: false }) });
        const input = retryInput();
        expect((await retryRun(depsOf(refusing), input)).isErr()).toBe(true);
        const runId = await retryRunOf();
        expect((await subscribersOf(pool, runId))._unsafeUnwrap()).toHaveLength(1);
        (await createThreadStore(pool).purgeThread(THREAD_ID))._unsafeUnwrap();
        (await createThreadStore(pool).createThread({ userId: OTHER_USER.user, threadId: THREAD_ID, analysisId: ANALYSIS_ID }))._unsafeUnwrap();

        const d = doubles();
        expect((await retryRun(depsOf(d), input))._unsafeUnwrap().runId).toBe(runId);
        expect(d.inputs[0]).toMatchObject({ threadId: null });
        expect((await queryRun(pool, runId))._unsafeUnwrap()?.threadId).toBeNull();
        expect((await subscribersOf(pool, runId))._unsafeUnwrap()).toEqual([]);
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

    it("starts the reserved run of a refused attempt on a replay, with its saved thread after the thread is archived", async () => {
        const refusing = doubles({ authorize: () => errAsync({ reason: "credential_expired", credential: true, suspend: false }) });
        const input: RetryRunInput = {
            attemptId: crypto.randomUUID(),
            analysisId: ANALYSIS_ID,
            projectId: PROJECT_ID,
            runId: FAILED_RUN_ID,
            identity: OWNER,
            auth: makeLocalAuth(),
        };
        expect((await retryRun(depsOf(refusing), input))._unsafeUnwrapErr()).toEqual({
            type: "not_authorized",
            kind: "credential",
            reason: "credential_expired",
        });
        const reserved = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap().find((run) => run.runId !== FAILED_RUN_ID);
        if (reserved === undefined) throw new Error("the refused retry reserved no run");
        expect(reserved).toMatchObject({ status: "failed", threadId: THREAD_ID });
        (await createThreadStore(pool).archiveThread(THREAD_ID))._unsafeUnwrap();

        const d = doubles();
        const replay = (await retryRun(depsOf(d), input))._unsafeUnwrap();

        expect(replay).toEqual({ runId: reserved.runId, retriedFromRunId: FAILED_RUN_ID, planId: PLAN_ID });
        expect(d.launches).toEqual([{ workflowId: reserved.runId }]);
        expect(d.inputs[0]).toMatchObject({ threadId: THREAD_ID });
        expect((await queryRun(pool, replay.runId))._unsafeUnwrap()).toMatchObject({ status: "running", error: null });
        expect((await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap()).toHaveLength(2);
    });

    it("refuses a replay that changes the caller, scope, source run, or requested thread", async () => {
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
            { identity: { ...OWNER, org: "org-2" } },
            { analysisId: OTHER_ANALYSIS_ID },
            { projectId: "proj-retry-2" },
            { runId: "another-source-run" },
            { threadId: THREAD_ID },
        ];
        for (const mismatch of mismatches) {
            const refused = await retryRun(deps, { ...input, ...mismatch });
            expect(refused._unsafeUnwrapErr()).toEqual({ type: "retry_attempt_conflict" });
        }
        const runs = (await queryRunsByAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        expect(runs.map((run) => run.runId)).toEqual([first.runId, FAILED_RUN_ID]);
        expect(d.launches).toEqual([{ workflowId: first.runId }]);
    });

    it("reserves a retry when the application pool has one connection", async () => {
        const single = new pg.Pool({ ...pool.options, password: pool.options.password, max: 1, connectionTimeoutMillis: 1_000 });
        try {
            const result = await retryRun(depsOf(doubles(), { pool: single }), {
                attemptId: crypto.randomUUID(),
                analysisId: ANALYSIS_ID,
                projectId: PROJECT_ID,
                runId: FAILED_RUN_ID,
                identity: OWNER,
                auth: makeLocalAuth(),
            });
            const run = (await queryRun(pool, result._unsafeUnwrap().runId))._unsafeUnwrap();
            expect(run?.retriedFromRunId).toBe(FAILED_RUN_ID);
        } finally {
            await single.end();
        }
    });

    it("starts a new run linked to the failed run under caller authorization and appends no synthetic chat prose", async () => {
        const d = doubles();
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

    it("fails the reserved run cleanly when RunAuthorizer refuses or rejects, without moving the file index", async () => {
        const mover = countingMove();
        const d = doubles({
            authorize: () => errAsync({ reason: "credential_expired", credential: true, suspend: false }),
        });
        const res = await retryRun(depsOf(d, { moveFileIndexToScope: mover.moveFileIndexToScope }), {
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
            retryAttempt: retryAttempt(THREAD_ID),
            retriedFromRunId: FAILED_RUN_ID,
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
            retryAttempt: retryAttempt(null),
            retriedFromRunId: FAILED_RUN_ID,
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
        attemptId: crypto.randomUUID(),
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
