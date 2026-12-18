import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";

import * as packageRoot from "@inflexa-ai/harness";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { testRunSetup } from "../../catalog/memory.js";
import type { RunLauncher } from "../../execution/run-launcher.js";
import { resumePendingRunLaunches } from "../../runtime/boot.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../../workflows/execute-analysis.js";
import { upsertAnalysis } from "../analyses.js";
import * as stateBarrel from "../index.js";
import { upsertPlan } from "../plans.js";
import {
    abortRunLaunchIntent,
    claimPendingRunLaunchIntents,
    DEFAULT_LAUNCH_INTENT_BATCH_LIMIT,
    deleteRunLaunchIntent,
    failCorruptRunLaunchIntents,
    failExhaustedRunLaunchIntents,
    insertRun,
    LAUNCH_INTENT_EXPIRY_MS,
    LAUNCH_INTENT_RECOVERY_GRACE_MS,
    MAX_LAUNCH_INTENT_ATTEMPTS,
    ORPHANED_RUN_GRACE_MS,
    pruneResolvedRunLaunchIntents,
    reconcileOrphanedRuns,
    saveRunLaunchIntent,
    updateRunStatus,
    type PendingRunLaunchIntent,
    type RunLaunchApproval,
    type RunRowQuerier,
} from "../runs.js";

function makeLaunchInput(analysisId: string, planId: string, runId: string, planSummary = "test plan"): ExecuteAnalysisInput {
    return {
        setup: testRunSetup(["agent-x"]),
        analysisId,
        planId,
        planSummary,
        threadId: null,
        steps: [{ id: "step-1", depends_on: [] }],
        planStepById: {
            "step-1": {
                id: "step-1",
                name: "Step 1",
                track: "T1",
                step_type: "analysis",
                question: "Run step 1",
                acceptance_criteria: ["Produces step 1 output"],
                depends_on: [],
                status: "pending",
                agent: "agent-x",
                maxSteps: 10,
            },
        },
        agentByStepId: { "step-1": "agent-x" },
        runSession: {
            identity: { user: "u-1", org: "org-1" },
            scope: { kind: "analysis", analysisId, projectId: "proj-1" },
            provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
            runFrame: { runId },
            auth: makeLocalAuth(),
        },
    };
}

// reconcileOrphanedRuns and launch-intent queries read the real `dbos.workflow_status`, thus they run against a
// launched engine: a plain Postgres schema has no such table. Each test uses its own analysis id and unique workflow
// ids, so the rows of one test never reach the predicate of another.
describe("reconcileOrphanedRuns and run launch intents", () => {
    let rig: DbosTestRig;
    const NOW = Date.parse("2026-10-14T12:00:00.000Z");
    const OLD = new Date(NOW - ORPHANED_RUN_GRACE_MS - 1000).toISOString();
    const YOUNG = new Date(NOW - 1000).toISOString();

    beforeAll(async () => {
        rig = await setupDbosForTests("reconcile_orphaned_runs");
    });

    afterEach(async () => {
        await rig.pool.query("DELETE FROM cortex_run_launch_intents");
    });

    afterAll(async () => {
        await rig.pool.query("DELETE FROM dbos.workflow_status WHERE executor_id = 'reconcile-orphaned-runs-test'");
        await rig.drop();
    });

    /** The run row of a stored plan of its own analysis: `plan_id` references `cortex_plans`. Gives the plan id. */
    async function seedRun(analysisId: string, runId: string, startedAt: string): Promise<string> {
        const planId = `pln-${randomBytes(4).toString("hex")}`;
        (await upsertAnalysis(rig.pool, analysisId, null))._unsafeUnwrap();
        (await upsertPlan(rig.pool, { planId, analysisId, plan: { steps: [] } }))._unsafeUnwrap();
        (await insertRun(rig.pool, { runId, analysisId, threadId: null, workflowName: "executeAnalysis", planId }))._unsafeUnwrap();
        await rig.pool.query({ text: "UPDATE cortex_runs SET started_at = $1 WHERE run_id = $2", values: [startedAt, runId] });
        return planId;
    }

    async function statusOf(runId: string): Promise<{ status: string; error: string | null; completed_at: string | null }> {
        const { rows } = await rig.pool.query<{ status: string; error: string | null; completed_at: string | null }>({
            text: "SELECT status, error, completed_at FROM cortex_runs WHERE run_id = $1",
            values: [runId],
        });
        const row = rows[0];
        if (row === undefined) throw new Error(`the status read holds no row for ${runId}`);
        return row;
    }

    async function countIntents(runId: string): Promise<number> {
        const { rows } = await rig.pool.query<{ n: number }>({
            text: "SELECT COUNT(*)::int AS n FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [runId],
        });
        return rows[0]?.n ?? 0;
    }

    it("fails a running run that started before the grace and has neither workflow nor launch intent", async () => {
        const id = `orphan-${rig.nextWorkflowId("")}`;
        await seedRun(id, `${id}-run`, OLD);

        const reset = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect(reset).toContain(`${id}-run`);
        expect(await statusOf(`${id}-run`)).toMatchObject({ status: "failed", error: "The workflow of the run never started." });
        expect((await statusOf(`${id}-run`)).completed_at).not.toBeNull();
    });

    it("leaves a run with a workflow row, of any status, to the workflow", async () => {
        const id = `backed-${rig.nextWorkflowId("")}`;
        await seedRun(id, `${id}-run`, OLD);
        await rig.pool.query({ text: `INSERT INTO dbos.workflow_status (workflow_uuid, status) VALUES ($1, 'SUCCESS')`, values: [`${id}-run`] });

        const reset = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect(reset).not.toContain(`${id}-run`);
        expect((await statusOf(`${id}-run`)).status).toBe("running");
    });

    it("leaves a run inside the grace, because its launch can still be between the reservation and the start", async () => {
        const id = `young-${rig.nextWorkflowId("")}`;
        await seedRun(id, `${id}-run`, YOUNG);

        const reset = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect(reset).not.toContain(`${id}-run`);
        expect((await statusOf(`${id}-run`)).status).toBe("running");
    });

    it("frees the active-plan slot, so the plan can start a new run", async () => {
        const id = `slot-${rig.nextWorkflowId("")}`;
        const planId = await seedRun(id, `${id}-run`, OLD);
        (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        const relaunch = await insertRun(rig.pool, {
            runId: `${id}-run-2`,
            analysisId: id,
            threadId: null,
            workflowName: "executeAnalysis",
            planId,
        });

        expect(relaunch.isOk()).toBe(true);
    });

    it("excludes an old running run with a fresh launch intent, while failing old runs with exhausted, expired, or absent intents", async () => {
        const freshAnalysis = `intent-protected-${rig.nextWorkflowId("")}`;
        const freshRunId = `${freshAnalysis}-run`;
        const freshPlanId = await seedRun(freshAnalysis, freshRunId, OLD);
        (await saveRunLaunchIntent(rig.pool, freshRunId, makeLaunchInput(freshAnalysis, freshPlanId, freshRunId)))._unsafeUnwrap();
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2",
            values: [new Date(NOW - 60_000).toISOString(), freshRunId],
        });

        const exhaustedAnalysis = `intent-exhausted-${rig.nextWorkflowId("")}`;
        const exhaustedRunId = `${exhaustedAnalysis}-run`;
        const exhaustedPlanId = await seedRun(exhaustedAnalysis, exhaustedRunId, OLD);
        (await saveRunLaunchIntent(rig.pool, exhaustedRunId, makeLaunchInput(exhaustedAnalysis, exhaustedPlanId, exhaustedRunId)))._unsafeUnwrap();
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET attempts = $1, created_at = $2 WHERE run_id = $3",
            values: [MAX_LAUNCH_INTENT_ATTEMPTS, new Date(NOW - 60_000).toISOString(), exhaustedRunId],
        });

        const expiredAnalysis = `intent-expired-${rig.nextWorkflowId("")}`;
        const expiredRunId = `${expiredAnalysis}-run`;
        const expiredPlanId = await seedRun(expiredAnalysis, expiredRunId, OLD);
        (await saveRunLaunchIntent(rig.pool, expiredRunId, makeLaunchInput(expiredAnalysis, expiredPlanId, expiredRunId)))._unsafeUnwrap();
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2",
            values: [new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 1000).toISOString(), expiredRunId],
        });

        const bareAnalysis = `bare-orphan-${rig.nextWorkflowId("")}`;
        const bareRunId = `${bareAnalysis}-run`;
        await seedRun(bareAnalysis, bareRunId, OLD);

        const reset = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect(reset).not.toContain(freshRunId);
        expect((await statusOf(freshRunId)).status).toBe("running");
        expect(reset).toContain(exhaustedRunId);
        expect((await statusOf(exhaustedRunId)).status).toBe("failed");
        expect(reset).toContain(expiredRunId);
        expect((await statusOf(expiredRunId)).status).toBe("failed");
        expect(reset).toContain(bareRunId);
        expect((await statusOf(bareRunId)).status).toBe("failed");
    });

    it("enforces CHECK constraints and declares idx_cortex_run_launch_intents_created_at", async () => {
        const { rows: idxRows } = await rig.pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_run_launch_intents_created_at'",
        );
        expect(idxRows[0]?.indexdef).toContain("(created_at, run_id)");

        const id = `chk-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        await seedRun(id, runId, YOUNG);

        // Empty run_id violates length(run_id) > 0 CHECK.
        await expect(
            rig.pool.query({
                text: "INSERT INTO cortex_run_launch_intents (run_id, input_json) VALUES ('', '{}'::jsonb)",
            }),
        ).rejects.toMatchObject({ code: "23514" });

        // Non-object input_json violates jsonb_typeof(input_json) = 'object'.
        for (const badJson of ["[]", '"str"', "42"]) {
            await expect(
                rig.pool.query({
                    text: "INSERT INTO cortex_run_launch_intents (run_id, input_json) VALUES ($1, $2::jsonb)",
                    values: [runId, badJson],
                }),
            ).rejects.toMatchObject({ code: "23514" });
        }

        // Non-object approval_json violates approval_json CHECK.
        await expect(
            rig.pool.query({
                text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, approval_json) VALUES ($1, '{}'::jsonb, '[]'::jsonb)",
                values: [runId],
            }),
        ).rejects.toMatchObject({ code: "23514" });

        // Negative attempts violates attempts >= 0 CHECK.
        await expect(
            rig.pool.query({
                text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, attempts) VALUES ($1, '{}'::jsonb, -1)",
                values: [runId],
            }),
        ).rejects.toMatchObject({ code: "23514" });
    });

    it("inserts and upserts a launch intent preserving created_at, refreshing updated_at, sanitizing NULs, and enforcing the run FK", async () => {
        const id = `upsert-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        const planId = await seedRun(id, runId, YOUNG);
        const approval: RunLaunchApproval = {
            threadId: "thr-1",
            approvedAtMs: 1_700_000_000_000,
            approvedBy: "user\u0000-1",
        };

        const baseFirst = makeLaunchInput(id, planId, runId, "first\u0000 summary");
        const first: ExecuteAnalysisInput = {
            ...baseFirst,
            agentByStepId: { ...baseFirst.agentByStepId, "key\u0000name": "val\u0000ue" },
        };
        (await saveRunLaunchIntent(rig.pool, runId, first, { ownerExecutorId: "exec\u0000-a", approval }))._unsafeUnwrap();

        const pinnedCreated = "2026-01-01T00:00:00.000Z";
        const pinnedUpdated = "2026-01-01T00:00:01.000Z";
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1, updated_at = $2, attempts = 2 WHERE run_id = $3",
            values: [pinnedCreated, pinnedUpdated, runId],
        });

        const baseSecond = makeLaunchInput(id, planId, runId, "updated\u0000 summary");
        const second: ExecuteAnalysisInput = {
            ...baseSecond,
            agentByStepId: { ...baseSecond.agentByStepId, "k\u0000": "v\u0000" },
        };
        (await saveRunLaunchIntent(rig.pool, runId, second, { ownerExecutorId: "exec-b", approval }))._unsafeUnwrap();

        const { rows: storedRows } = await rig.pool.query<{
            run_id: string;
            created_at: Date;
            updated_at: Date;
            attempts: number;
            owner_executor_id: string;
            approval_json: unknown;
            input_json: unknown;
        }>({
            text: "SELECT run_id, created_at, updated_at, attempts, owner_executor_id, approval_json, input_json FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [runId],
        });
        expect(storedRows).toHaveLength(1);
        const stored = storedRows[0];
        expect(stored?.run_id).toBe(runId);
        expect(stored?.created_at.toISOString()).toBe(pinnedCreated);
        expect(stored?.updated_at.toISOString()).not.toBe(pinnedUpdated);
        expect(stored?.attempts).toBe(2);
        expect(stored?.owner_executor_id).toBe("exec-b");
        expect(stored?.approval_json).toEqual({ threadId: "thr-1", approvedAtMs: 1_700_000_000_000, approvedBy: "user-1" });
        expect(stored?.input_json).toEqual({
            ...second,
            planSummary: "updated summary",
            agentByStepId: { ...baseSecond.agentByStepId, k: "v" },
        });

        const claimed = (
            await claimPendingRunLaunchIntents(rig.pool, {
                now: Date.parse("2026-01-01T00:01:00.000Z"),
                executorId: "exec-b",
            })
        )._unsafeUnwrap();
        expect(claimed).toHaveLength(1);
        expect(claimed[0]).toMatchObject({
            runId,
            createdAt: pinnedCreated,
            attempts: 3,
            ownerExecutorId: "exec-b",
            approvalJson: { threadId: "thr-1", approvedAtMs: 1_700_000_000_000, approvedBy: "user-1" },
            inputJson: {
                ...second,
                planSummary: "updated summary",
                agentByStepId: { ...baseSecond.agentByStepId, k: "v" },
            },
        });

        const missingFk = await saveRunLaunchIntent(rig.pool, `${id}-missing-run`, second);
        expect(missingFk.isErr()).toBe(true);
        if (missingFk.isErr()) {
            expect(missingFk.error.type).toBe("constraint_violation");
            if (missingFk.error.type === "constraint_violation") {
                expect(missingFk.error.constraint).toBe("cortex_run_launch_intents_run_id_fkey");
            }
        }
    });

    it("claimPendingRunLaunchIntents short-circuits limit=0, normalizes string timestamps, and cursor-paginates each pending intent at most once", async () => {
        const neverQuery: RunRowQuerier = {
            query(): Promise<never> {
                return Promise.reject(new Error("limit=0 must not query Postgres"));
            },
        };
        expect((await claimPendingRunLaunchIntents(neverQuery, { limit: 0 }))._unsafeUnwrap()).toEqual([]);

        const fakePool: RunRowQuerier = {
            query(): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> {
                return Promise.resolve({
                    rows: [
                        {
                            run_id: "run-str-ts",
                            input_json: { analysisId: "a-1" },
                            approval_json: null,
                            owner_executor_id: "exec-1",
                            attempts: 1,
                            created_at: "2026-12-18 12:34:56+00",
                            updated_at: "2026-12-18 12:35:00+00",
                        },
                    ],
                    rowCount: 1,
                });
            },
        };
        expect((await claimPendingRunLaunchIntents(fakePool, { limit: 5 }))._unsafeUnwrap()).toEqual([
            {
                runId: "run-str-ts",
                inputJson: { analysisId: "a-1" },
                approvalJson: null,
                ownerExecutorId: "exec-1",
                attempts: 1,
                createdAt: "2026-12-18T12:34:56.000Z",
                updatedAt: "2026-12-18T12:35:00.000Z",
            },
        ]);

        const id = `cursor-${rig.nextWorkflowId("")}`;
        const runA = `${id}-a`;
        const runB = `${id}-b`;
        const runC = `${id}-c`;
        const runCompleted = `${id}-completed`;
        const runNow = `${id}-now`;

        const planA = await seedRun(`${id}-1`, runA, YOUNG);
        const planB = await seedRun(`${id}-2`, runB, YOUNG);
        const planC = await seedRun(`${id}-3`, runC, YOUNG);
        const planCompleted = await seedRun(`${id}-4`, runCompleted, YOUNG);
        const planNow = await seedRun(`${id}-5`, runNow, YOUNG);

        const inputA = makeLaunchInput(`${id}-1`, planA, runA, "A");
        const inputB = makeLaunchInput(`${id}-2`, planB, runB, "B");
        const inputC = makeLaunchInput(`${id}-3`, planC, runC, "C");

        (await saveRunLaunchIntent(rig.pool, runC, inputC))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, runB, inputB))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, runA, inputA))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, runCompleted, makeLaunchInput(`${id}-4`, planCompleted, runCompleted)))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, runCompleted, "completed"))._unsafeUnwrap();

        // Pin runC earlier than the tied pair (runA, runB) to verify (created_at, run_id) tie-breaking.
        const pageNow = Date.parse("2026-02-01T10:01:00.000Z");
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id IN ($2, $3)",
            values: ["2026-02-01T10:00:00.000Z", runA, runB],
        });
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2",
            values: ["2026-02-01T09:59:00.000Z", runC],
        });

        // Paginate limit=1 WITHOUT deleting intents (simulating transient launch failures): each row is visited once.
        const visited: PendingRunLaunchIntent[] = [];
        let after: { createdAt: string; runId: string } | undefined;
        for (let step = 0; step < 10; step++) {
            const page = (await claimPendingRunLaunchIntents(rig.pool, { now: pageNow, limit: 1, after }))._unsafeUnwrap();
            if (page.length === 0) break;
            visited.push(...page);
            const last = page[page.length - 1];
            if (last !== undefined) after = { createdAt: last.createdAt, runId: last.runId };
        }
        expect(visited.map((row) => row.runId)).toEqual([runC, runA, runB]);
        expect(visited.every((row) => row.attempts === 1)).toBe(true);
        expect(visited[0]?.inputJson).toEqual(inputC);
        for (const row of visited) {
            expect(new Date(row.createdAt).toISOString()).toBe(row.createdAt);
        }

        // Verify real Postgres DEFAULT NOW() (TIMESTAMPTZ(3)) round-trips losslessly through the cursor.
        await rig.pool.query("DELETE FROM cortex_run_launch_intents");
        (await saveRunLaunchIntent(rig.pool, runNow, makeLaunchInput(`${id}-5`, planNow, runNow, "RealNow")))._unsafeUnwrap();
        const firstReal = (await claimPendingRunLaunchIntents(rig.pool, { limit: 1 }))._unsafeUnwrap();
        expect(firstReal).toHaveLength(1);
        const realRow = firstReal[0];
        expect(realRow?.runId).toBe(runNow);
        const secondReal = (
            await claimPendingRunLaunchIntents(rig.pool, {
                limit: 1,
                after: realRow === undefined ? undefined : { createdAt: realRow.createdAt, runId: realRow.runId },
            })
        )._unsafeUnwrap();
        expect(secondReal).toEqual([]);
    });

    it("deletes a launch intent and treats deleting a missing intent as an idempotent no-op", async () => {
        const id = `del-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        const planId = await seedRun(id, runId, YOUNG);
        (await saveRunLaunchIntent(rig.pool, runId, makeLaunchInput(id, planId, runId)))._unsafeUnwrap();

        expect(await countIntents(runId)).toBe(1);
        (await deleteRunLaunchIntent(rig.pool, runId))._unsafeUnwrap();
        expect(await countIntents(runId)).toBe(0);
        (await deleteRunLaunchIntent(rig.pool, runId))._unsafeUnwrap();
    });

    it("cascades intent deletion when the parent cortex_runs row is deleted", async () => {
        const id = `cascade-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        const planId = await seedRun(id, runId, YOUNG);
        (await saveRunLaunchIntent(rig.pool, runId, makeLaunchInput(id, planId, runId)))._unsafeUnwrap();

        expect(await countIntents(runId)).toBe(1);
        await rig.pool.query({ text: "DELETE FROM cortex_runs WHERE run_id = $1", values: [runId] });
        expect(await countIntents(runId)).toBe(0);
    });

    it("abortRunLaunchIntent returns true when failing a running run, and false when the run is already terminal or missing", async () => {
        const id = `abort-${rig.nextWorkflowId("")}`;
        const activeRunId = `${id}-active`;
        const terminalRunId = `${id}-terminal`;
        const noIntentRunId = `${id}-no-intent`;

        const activePlan = await seedRun(`${id}-1`, activeRunId, YOUNG);
        const terminalPlan = await seedRun(`${id}-2`, terminalRunId, YOUNG);
        await seedRun(`${id}-3`, noIntentRunId, YOUNG);

        (await saveRunLaunchIntent(rig.pool, activeRunId, makeLaunchInput(`${id}-1`, activePlan, activeRunId)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, terminalRunId, makeLaunchInput(`${id}-2`, terminalPlan, terminalRunId)))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, terminalRunId, "completed"))._unsafeUnwrap();

        expect((await abortRunLaunchIntent(rig.pool, activeRunId, "launch\u0000 failed"))._unsafeUnwrap()).toBe(true);
        expect(await countIntents(activeRunId)).toBe(0);
        expect(await statusOf(activeRunId)).toMatchObject({ status: "failed", error: "launch failed" });
        expect((await statusOf(activeRunId)).completed_at).not.toBeNull();

        // Already-terminal run: intent row is still deleted while terminal status stays untouched, returns false.
        expect((await abortRunLaunchIntent(rig.pool, terminalRunId, "should not overwrite"))._unsafeUnwrap()).toBe(false);
        expect(await countIntents(terminalRunId)).toBe(0);
        expect(await statusOf(terminalRunId)).toMatchObject({ status: "completed", error: null });

        // Running run with no intent row transitions to failed (true); missing run is a no-op (false).
        expect((await abortRunLaunchIntent(rig.pool, noIntentRunId, "aborted early"))._unsafeUnwrap()).toBe(true);
        expect(await statusOf(noIntentRunId)).toMatchObject({ status: "failed", error: "aborted early" });
        expect((await abortRunLaunchIntent(rig.pool, `${id}-ghost`, "noop"))._unsafeUnwrap()).toBe(false);
    });

    it("pruneResolvedRunLaunchIntents deletes terminal and already-launched intents in one statement and reports hasWorkflow accurately", async () => {
        const id = `prune-res-${rig.nextWorkflowId("")}`;
        const pendingId = `${id}-pending`;
        const launchedId = `${id}-launched`;
        const completedLaunchedId = `${id}-completed-launched`;
        const failedUnlaunchedId = `${id}-failed-unlaunched`;
        const completedId = `${id}-completed`;
        const canceledId = `${id}-canceled`;

        const pendingPlan = await seedRun(`${id}-1`, pendingId, YOUNG);
        const launchedPlan = await seedRun(`${id}-2`, launchedId, YOUNG);
        const completedLaunchedPlan = await seedRun(`${id}-3`, completedLaunchedId, YOUNG);
        const failedUnlaunchedPlan = await seedRun(`${id}-4`, failedUnlaunchedId, YOUNG);
        const completedPlan = await seedRun(`${id}-5`, completedId, YOUNG);
        const canceledPlan = await seedRun(`${id}-6`, canceledId, YOUNG);

        const approval: RunLaunchApproval = { threadId: "thr-approved", approvedAtMs: 42, approvedBy: "alice" };
        (await saveRunLaunchIntent(rig.pool, pendingId, makeLaunchInput(`${id}-1`, pendingPlan, pendingId)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, launchedId, makeLaunchInput(`${id}-2`, launchedPlan, launchedId), { approval }))._unsafeUnwrap();
        (
            await saveRunLaunchIntent(rig.pool, completedLaunchedId, makeLaunchInput(`${id}-3`, completedLaunchedPlan, completedLaunchedId), { approval })
        )._unsafeUnwrap();
        (
            await saveRunLaunchIntent(rig.pool, failedUnlaunchedId, makeLaunchInput(`${id}-4`, failedUnlaunchedPlan, failedUnlaunchedId), { approval })
        )._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, completedId, makeLaunchInput(`${id}-5`, completedPlan, completedId)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, canceledId, makeLaunchInput(`${id}-6`, canceledPlan, canceledId)))._unsafeUnwrap();

        await rig.pool.query({
            text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, executor_id) VALUES ($1, 'PENDING', 'reconcile-orphaned-runs-test'), ($2, 'SUCCESS', 'reconcile-orphaned-runs-test')`,
            values: [launchedId, completedLaunchedId],
        });
        (await updateRunStatus(rig.pool, completedLaunchedId, "completed"))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, failedUnlaunchedId, "failed", "pre-launch failure"))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, completedId, "completed"))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, canceledId, "canceled", "user"))._unsafeUnwrap();

        const pruned = (await pruneResolvedRunLaunchIntents(rig.pool))._unsafeUnwrap();
        const byRun = new Map(pruned.map((row) => [row.runId, row]));

        expect([...byRun.keys()].sort()).toEqual([canceledId, completedId, completedLaunchedId, failedUnlaunchedId, launchedId].sort());
        expect(byRun.get(launchedId)).toEqual({
            runId: launchedId,
            analysisId: `${id}-2`,
            planId: launchedPlan,
            status: "running",
            approvalJson: approval,
            hasWorkflow: true,
        });
        expect(byRun.get(completedLaunchedId)).toEqual({
            runId: completedLaunchedId,
            analysisId: `${id}-3`,
            planId: completedLaunchedPlan,
            status: "completed",
            approvalJson: approval,
            hasWorkflow: true,
        });
        expect(byRun.get(failedUnlaunchedId)).toEqual({
            runId: failedUnlaunchedId,
            analysisId: `${id}-4`,
            planId: failedUnlaunchedPlan,
            status: "failed",
            approvalJson: approval,
            hasWorkflow: false,
        });
        expect(byRun.get(completedId)).toEqual({
            runId: completedId,
            analysisId: `${id}-5`,
            planId: completedPlan,
            status: "completed",
            approvalJson: null,
            hasWorkflow: false,
        });
        expect(byRun.get(canceledId)).toEqual({
            runId: canceledId,
            analysisId: `${id}-6`,
            planId: canceledPlan,
            status: "canceled",
            approvalJson: null,
            hasWorkflow: false,
        });
        expect(await countIntents(pendingId)).toBe(1);
        for (const rid of [launchedId, completedLaunchedId, failedUnlaunchedId, completedId, canceledId]) {
            expect(await countIntents(rid)).toBe(0);
        }
    });

    it("failExhaustedRunLaunchIntents atomically deletes and fails attempt-exhausted and expired intents without touching fresh or launched ones", async () => {
        const id = `exhaust-${rig.nextWorkflowId("")}`;
        const freshId = `${id}-fresh`;
        const maxAttemptsId = `${id}-max-attempts`;
        const expiredId = `${id}-expired`;
        const launchedExhaustedId = `${id}-launched-exhausted`;
        const terminalExhaustedId = `${id}-terminal-exhausted`;

        const freshPlan = await seedRun(`${id}-1`, freshId, OLD);
        const maxPlan = await seedRun(`${id}-2`, maxAttemptsId, OLD);
        const expPlan = await seedRun(`${id}-3`, expiredId, OLD);
        const launchedPlan = await seedRun(`${id}-4`, launchedExhaustedId, OLD);
        const termPlan = await seedRun(`${id}-5`, terminalExhaustedId, OLD);

        for (const [aid, rid, pid] of [
            [`${id}-1`, freshId, freshPlan],
            [`${id}-2`, maxAttemptsId, maxPlan],
            [`${id}-3`, expiredId, expPlan],
            [`${id}-4`, launchedExhaustedId, launchedPlan],
            [`${id}-5`, terminalExhaustedId, termPlan],
        ] as const) {
            (await saveRunLaunchIntent(rig.pool, rid, makeLaunchInput(aid, pid, rid)))._unsafeUnwrap();
        }

        const freshTs = new Date(NOW - 60_000).toISOString();
        const expiredTs = new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 1000).toISOString();
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1, attempts = $2 WHERE run_id = $3",
            values: [freshTs, MAX_LAUNCH_INTENT_ATTEMPTS - 1, freshId],
        });
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1, attempts = $2 WHERE run_id = $3",
            values: [freshTs, MAX_LAUNCH_INTENT_ATTEMPTS, maxAttemptsId],
        });
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1, attempts = 0 WHERE run_id = $2",
            values: [expiredTs, expiredId],
        });
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1, attempts = $2 WHERE run_id IN ($3, $4)",
            values: [expiredTs, MAX_LAUNCH_INTENT_ATTEMPTS, launchedExhaustedId, terminalExhaustedId],
        });
        await rig.pool.query({
            text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, executor_id) VALUES ($1, 'PENDING', 'reconcile-orphaned-runs-test')`,
            values: [launchedExhaustedId],
        });
        (await updateRunStatus(rig.pool, terminalExhaustedId, "completed"))._unsafeUnwrap();

        const failed = (await failExhaustedRunLaunchIntents(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect([...failed].sort()).toEqual([expiredId, maxAttemptsId].sort());
        for (const rid of [maxAttemptsId, expiredId]) {
            expect(await countIntents(rid)).toBe(0);
            expect(await statusOf(rid)).toEqual({
                status: "failed",
                error: "The run launch intent exceeded recovery limits.",
                completed_at: new Date(NOW).toISOString(),
            });
        }
        // Fresh, already-launched, and already-terminal rows are untouched.
        expect(await countIntents(freshId)).toBe(1);
        expect((await statusOf(freshId)).status).toBe("running");
        expect(await countIntents(launchedExhaustedId)).toBe(1);
        expect((await statusOf(launchedExhaustedId)).status).toBe("running");
        expect(await countIntents(terminalExhaustedId)).toBe(1);
        expect((await statusOf(terminalExhaustedId)).status).toBe("completed");
    });

    it("failCorruptRunLaunchIntents short-circuits empty input and atomically deletes intents and fails running runs in batch", async () => {
        expect((await failCorruptRunLaunchIntents(rig.pool, [], "corrupt"))._unsafeUnwrap()).toEqual([]);

        const id = `corrupt-batch-${rig.nextWorkflowId("")}`;
        const runA = `${id}-a`;
        const runB = `${id}-b`;
        const runTerminal = `${id}-term`;

        const planA = await seedRun(`${id}-1`, runA, YOUNG);
        const planB = await seedRun(`${id}-2`, runB, YOUNG);
        const planT = await seedRun(`${id}-3`, runTerminal, YOUNG);

        (await saveRunLaunchIntent(rig.pool, runA, makeLaunchInput(`${id}-1`, planA, runA)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, runB, makeLaunchInput(`${id}-2`, planB, runB)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, runTerminal, makeLaunchInput(`${id}-3`, planT, runTerminal)))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, runTerminal, "completed"))._unsafeUnwrap();

        const failed = (await failCorruptRunLaunchIntents(rig.pool, [runA, runB, runTerminal], "corrupt\u0000 payload"))._unsafeUnwrap();

        expect([...failed].sort()).toEqual([runA, runB].sort());
        for (const rid of [runA, runB, runTerminal]) {
            expect(await countIntents(rid)).toBe(0);
        }
        expect(await statusOf(runA)).toMatchObject({ status: "failed", error: "corrupt payload" });
        expect(await statusOf(runB)).toMatchObject({ status: "failed", error: "corrupt payload" });
        expect(await statusOf(runTerminal)).toMatchObject({ status: "completed", error: null });
    });

    it("claimPendingRunLaunchIntents enforces executor grace, attempts, expiry, ordering, limit, and SKIP LOCKED concurrency", async () => {
        const id = `claim-${rig.nextWorkflowId("")}`;
        const peerFreshId = `${id}-peer-fresh`;
        const peerStaleId = `${id}-peer-stale`;
        const ownFreshId = `${id}-own-fresh`;
        const ownerlessId = `${id}-ownerless`;
        const exhaustedId = `${id}-exhausted`;
        const expiredId = `${id}-expired`;
        const launchedId = `${id}-launched`;

        const plans = {
            peerFresh: await seedRun(`${id}-1`, peerFreshId, OLD),
            peerStale: await seedRun(`${id}-2`, peerStaleId, OLD),
            ownFresh: await seedRun(`${id}-3`, ownFreshId, OLD),
            ownerless: await seedRun(`${id}-4`, ownerlessId, OLD),
            exhausted: await seedRun(`${id}-5`, exhaustedId, OLD),
            expired: await seedRun(`${id}-6`, expiredId, OLD),
            launched: await seedRun(`${id}-7`, launchedId, OLD),
        };

        const approval: RunLaunchApproval = { threadId: "thr-c", approvedAtMs: 99, approvedBy: "bob" };
        (
            await saveRunLaunchIntent(rig.pool, peerFreshId, makeLaunchInput(`${id}-1`, plans.peerFresh, peerFreshId), { ownerExecutorId: "exec-other" })
        )._unsafeUnwrap();
        (
            await saveRunLaunchIntent(rig.pool, peerStaleId, makeLaunchInput(`${id}-2`, plans.peerStale, peerStaleId), {
                ownerExecutorId: "exec-other",
                approval,
            })
        )._unsafeUnwrap();
        (
            await saveRunLaunchIntent(rig.pool, ownFreshId, makeLaunchInput(`${id}-3`, plans.ownFresh, ownFreshId), { ownerExecutorId: "exec-me" })
        )._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, ownerlessId, makeLaunchInput(`${id}-4`, plans.ownerless, ownerlessId)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, exhaustedId, makeLaunchInput(`${id}-5`, plans.exhausted, exhaustedId)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, expiredId, makeLaunchInput(`${id}-6`, plans.expired, expiredId)))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, launchedId, makeLaunchInput(`${id}-7`, plans.launched, launchedId)))._unsafeUnwrap();

        const tsStalePeer = new Date(NOW - LAUNCH_INTENT_RECOVERY_GRACE_MS - 5000).toISOString();
        const tsOwnerless = new Date(NOW - 5000).toISOString();
        const tsOwnFresh = new Date(NOW - 2000).toISOString();
        const tsPeerFresh = new Date(NOW - 1000).toISOString();
        const tsExpired = new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 5000).toISOString();

        await rig.pool.query({ text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2", values: [tsStalePeer, peerStaleId] });
        await rig.pool.query({ text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2", values: [tsOwnerless, ownerlessId] });
        await rig.pool.query({ text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2", values: [tsOwnFresh, ownFreshId] });
        await rig.pool.query({ text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2", values: [tsPeerFresh, peerFreshId] });
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1, attempts = $2 WHERE run_id = $3",
            values: [tsOwnerless, MAX_LAUNCH_INTENT_ATTEMPTS, exhaustedId],
        });
        await rig.pool.query({ text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2", values: [tsExpired, expiredId] });
        await rig.pool.query({ text: "UPDATE cortex_run_launch_intents SET created_at = $1 WHERE run_id = $2", values: [tsOwnerless, launchedId] });
        await rig.pool.query({
            text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, executor_id) VALUES ($1, 'PENDING', 'reconcile-orphaned-runs-test')`,
            values: [launchedId],
        });

        // Concurrent SKIP LOCKED check across two dedicated clients in open transactions.
        const client1 = await rig.pool.connect();
        const client2 = await rig.pool.connect();
        try {
            await client1.query("BEGIN");
            await client2.query("BEGIN");

            // Client 1 claims limit=1 -> locks peerStaleId (oldest eligible).
            const firstClaim = (await claimPendingRunLaunchIntents(client1, { executorId: "exec-me", now: NOW, limit: 1 }))._unsafeUnwrap();
            expect(firstClaim.map((r) => r.runId)).toEqual([peerStaleId]);
            expect(firstClaim[0]).toMatchObject({
                runId: peerStaleId,
                ownerExecutorId: "exec-me",
                attempts: 1,
                approvalJson: approval,
                createdAt: tsStalePeer,
            });

            // Client 2 runs concurrently while Client 1 still holds its lock -> skips peerStaleId, claims ownerlessId and ownFreshId in order, skips peerFreshId/exhausted/expired/launched.
            const secondClaim = (await claimPendingRunLaunchIntents(client2, { executorId: "exec-me", now: NOW, limit: 10 }))._unsafeUnwrap();
            expect(secondClaim.map((r) => r.runId)).toEqual([ownerlessId, ownFreshId]);
            expect(secondClaim.every((r) => r.attempts === 1 && r.ownerExecutorId === "exec-me")).toBe(true);

            await client1.query("COMMIT");
            await client2.query("COMMIT");
        } finally {
            await client1.query("ROLLBACK").catch(() => undefined);
            await client2.query("ROLLBACK").catch(() => undefined);
            client1.release();
            client2.release();
        }

        // peerFreshId is still untouched with attempts=0 because exec-other owns it inside the grace window.
        const { rows: peerFreshRow } = await rig.pool.query<{ attempts: number; owner_executor_id: string }>({
            text: "SELECT attempts, owner_executor_id FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [peerFreshId],
        });
        expect(peerFreshRow[0]).toEqual({ attempts: 0, owner_executor_id: "exec-other" });

        // The owning executor (exec-other) CAN immediately claim peerFreshId inside the grace window.
        const ownReclaim = (await claimPendingRunLaunchIntents(rig.pool, { executorId: "exec-other", now: NOW, limit: 10 }))._unsafeUnwrap();
        expect(ownReclaim.map((r) => r.runId)).toContain(peerFreshId);
    });

    it("re-exports the launch-intent state surface from both the state barrel and package root", () => {
        expect(packageRoot.saveRunLaunchIntent).toBe(saveRunLaunchIntent);
        expect(packageRoot.deleteRunLaunchIntent).toBe(deleteRunLaunchIntent);
        expect(packageRoot.abortRunLaunchIntent).toBe(abortRunLaunchIntent);
        expect(packageRoot.pruneResolvedRunLaunchIntents).toBe(pruneResolvedRunLaunchIntents);
        expect(packageRoot.failExhaustedRunLaunchIntents).toBe(failExhaustedRunLaunchIntents);
        expect(packageRoot.failCorruptRunLaunchIntents).toBe(failCorruptRunLaunchIntents);
        expect(packageRoot.claimPendingRunLaunchIntents).toBe(claimPendingRunLaunchIntents);
        expect(packageRoot.MAX_LAUNCH_INTENT_ATTEMPTS).toBe(MAX_LAUNCH_INTENT_ATTEMPTS);
        expect(packageRoot.LAUNCH_INTENT_EXPIRY_MS).toBe(LAUNCH_INTENT_EXPIRY_MS);
        expect(packageRoot.LAUNCH_INTENT_RECOVERY_GRACE_MS).toBe(LAUNCH_INTENT_RECOVERY_GRACE_MS);
        expect(packageRoot.DEFAULT_LAUNCH_INTENT_BATCH_LIMIT).toBe(DEFAULT_LAUNCH_INTENT_BATCH_LIMIT);
        expect("listPendingRunLaunchIntents" in packageRoot).toBe(false);
        expect("pruneTerminalRunLaunchIntents" in packageRoot).toBe(false);
        expect("pruneLaunchedRunIntents" in packageRoot).toBe(false);
        expect(stateBarrel.saveRunLaunchIntent).toBe(saveRunLaunchIntent);
        expect(stateBarrel.deleteRunLaunchIntent).toBe(deleteRunLaunchIntent);
        expect(stateBarrel.abortRunLaunchIntent).toBe(abortRunLaunchIntent);
        expect(stateBarrel.pruneResolvedRunLaunchIntents).toBe(pruneResolvedRunLaunchIntents);
        expect(stateBarrel.failExhaustedRunLaunchIntents).toBe(failExhaustedRunLaunchIntents);
        expect(stateBarrel.failCorruptRunLaunchIntents).toBe(failCorruptRunLaunchIntents);
        expect(stateBarrel.claimPendingRunLaunchIntents).toBe(claimPendingRunLaunchIntents);
        expect(stateBarrel.MAX_LAUNCH_INTENT_ATTEMPTS).toBe(MAX_LAUNCH_INTENT_ATTEMPTS);
        expect(stateBarrel.LAUNCH_INTENT_EXPIRY_MS).toBe(LAUNCH_INTENT_EXPIRY_MS);
        expect(stateBarrel.LAUNCH_INTENT_RECOVERY_GRACE_MS).toBe(LAUNCH_INTENT_RECOVERY_GRACE_MS);
        expect(stateBarrel.DEFAULT_LAUNCH_INTENT_BATCH_LIMIT).toBe(DEFAULT_LAUNCH_INTENT_BATCH_LIMIT);
        expect("listPendingRunLaunchIntents" in stateBarrel).toBe(false);
        expect("pruneTerminalRunLaunchIntents" in stateBarrel).toBe(false);
        expect("pruneLaunchedRunIntents" in stateBarrel).toBe(false);
    });

    it("resumePendingRunLaunches resumes valid intents under their original runId, skips launched/terminal ones, and isolates corrupt intents", async () => {
        const id = `boot-resume-${rig.nextWorkflowId("")}`;
        const pendingRunId = `${id}-pending`;
        const alreadyLaunchedId = `${id}-launched`;
        const corruptRunId = `${id}-corrupt`;
        const mismatchRunId = `${id}-mismatch`;
        const terminalRunId = `${id}-terminal`;

        const pendingPlan = await seedRun(`${id}-1`, pendingRunId, OLD);
        const launchedPlan = await seedRun(`${id}-2`, alreadyLaunchedId, OLD);
        await seedRun(`${id}-3`, corruptRunId, OLD);
        const mismatchPlan = await seedRun(`${id}-4`, mismatchRunId, OLD);
        const terminalPlan = await seedRun(`${id}-5`, terminalRunId, OLD);

        const validInput = makeLaunchInput(`${id}-1`, pendingPlan, pendingRunId, "Resume me");
        (await saveRunLaunchIntent(rig.pool, pendingRunId, validInput))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, alreadyLaunchedId, makeLaunchInput(`${id}-2`, launchedPlan, alreadyLaunchedId)))._unsafeUnwrap();
        await rig.pool.query({
            text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, executor_id) VALUES ($1, 'PENDING', 'reconcile-orphaned-runs-test')`,
            values: [alreadyLaunchedId],
        });
        await rig.pool.query({
            text: "INSERT INTO cortex_run_launch_intents (run_id, input_json) VALUES ($1, $2::jsonb)",
            values: [corruptRunId, JSON.stringify({ broken: true })],
        });
        // Mismatched runFrame.runId inside input_json must be treated as corrupt.
        (await saveRunLaunchIntent(rig.pool, mismatchRunId, makeLaunchInput(`${id}-4`, mismatchPlan, "different-run-id")))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, terminalRunId, makeLaunchInput(`${id}-5`, terminalPlan, terminalRunId)))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, terminalRunId, "completed"))._unsafeUnwrap();

        const launched: Array<{ workflowId: string; input: unknown }> = [];
        const launcher: RunLauncher = {
            launch: async (_workflow, opts, input) => {
                launched.push({ workflowId: opts.workflowId, input });
                await rig.pool.query({
                    text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, executor_id) VALUES ($1, 'PENDING', 'reconcile-orphaned-runs-test')`,
                    values: [opts.workflowId],
                });
            },
        };
        const fakeWorkflow = (_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> =>
            Promise.resolve({
                runId: pendingRunId,
                workflowId: pendingRunId,
                status: "completed",
                completedSteps: [],
                failedSteps: [],
                canceledSteps: [],
            });

        const firstPass = await resumePendingRunLaunches(rig.pool, fakeWorkflow, launcher, silentLogger);

        expect(firstPass.resumed).toEqual([pendingRunId]);
        expect([...firstPass.failed].sort()).toEqual([corruptRunId, mismatchRunId].sort());
        expect(firstPass.pruned).toBeGreaterThanOrEqual(2);
        expect(launched).toEqual([{ workflowId: pendingRunId, input: validInput }]);

        // All intents were cleared or pruned; corrupt/mismatch runs marked failed; pending run stays running with workflow row.
        for (const r of [pendingRunId, alreadyLaunchedId, corruptRunId, mismatchRunId, terminalRunId]) {
            expect(await countIntents(r)).toBe(0);
        }
        expect((await statusOf(corruptRunId)).status).toBe("failed");
        expect((await statusOf(mismatchRunId)).status).toBe("failed");
        expect((await statusOf(pendingRunId)).status).toBe("running");

        // Subsequent reconcileOrphanedRuns must NOT fail the resumed run (it now has a workflow row).
        const orphans = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();
        expect(orphans).not.toContain(pendingRunId);

        // Idempotent second boot pass does nothing.
        const secondPass = await resumePendingRunLaunches(rig.pool, fakeWorkflow, launcher, silentLogger);
        expect(secondPass).toEqual({ resumed: [], failed: [], pruned: 0 });
        expect(launched).toHaveLength(1);
    });

    it("resumePendingRunLaunches visits a transiently-failing intent at most once per boot pass even with batchLimit=1", async () => {
        const id = `boot-transient-${rig.nextWorkflowId("")}`;
        const run1 = `${id}-1`;
        const run2 = `${id}-2`;
        const plan1 = await seedRun(`${id}-a1`, run1, YOUNG);
        const plan2 = await seedRun(`${id}-a2`, run2, YOUNG);

        (await saveRunLaunchIntent(rig.pool, run1, makeLaunchInput(`${id}-a1`, plan1, run1, "Transient")))._unsafeUnwrap();
        (await saveRunLaunchIntent(rig.pool, run2, makeLaunchInput(`${id}-a2`, plan2, run2, "Succeeds")))._unsafeUnwrap();

        const calls: string[] = [];
        const flakyLauncher: RunLauncher = {
            launch: async (_workflow, opts) => {
                calls.push(opts.workflowId);
                if (opts.workflowId === run1) throw new Error("transient DBOS error");
                await rig.pool.query({
                    text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, executor_id) VALUES ($1, 'PENDING', 'reconcile-orphaned-runs-test')`,
                    values: [opts.workflowId],
                });
            },
        };
        const fakeWorkflow = (_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> =>
            Promise.resolve({
                runId: run2,
                workflowId: run2,
                status: "completed",
                completedSteps: [],
                failedSteps: [],
                canceledSteps: [],
            });

        const outcome = await resumePendingRunLaunches(rig.pool, fakeWorkflow, flakyLauncher, silentLogger, { batchLimit: 1 });

        expect(calls).toEqual([run1, run2]);
        expect(outcome.failed).toEqual([run1]);
        expect(outcome.resumed).toEqual([run2]);
        expect(await countIntents(run1)).toBe(1);
        expect(await countIntents(run2)).toBe(0);
        const { rows } = await rig.pool.query<{ attempts: number }>({
            text: "SELECT attempts FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [run1],
        });
        expect(rows[0]?.attempts).toBe(1);
    });
});
