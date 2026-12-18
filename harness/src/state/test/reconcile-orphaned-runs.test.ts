import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";

import { okAsync } from "neverthrow";

import * as packageRoot from "@inflexa-ai/harness";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { createCapturingLogger, silentLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession, RunSession } from "../../auth/types.js";
import { createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS, testRunSetup } from "../../catalog/memory.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import type { RunLauncher } from "../../execution/run-launcher.js";
import type { GateFailure } from "../../lib/hooks.js";
import type { ProvenanceSeam, SessionProvenanceEvent } from "../../provenance/seam.js";
import { resumePendingRunLaunches } from "../../runtime/boot.js";
import { launchPlanRun } from "../../tools/execute-analysis.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../../workflows/execute-analysis.js";
import { upsertAnalysis } from "../analyses.js";
import type { Querier } from "../db.js";
import * as stateBarrel from "../index.js";
import { upsertPlan } from "../plans.js";
import {
    abortRunLaunchIntent,
    claimPendingRunLaunchIntents,
    DEFAULT_LAUNCH_INTENT_BATCH_LIMIT,
    deleteRunLaunchIntent,
    deleteRunLaunchIntents,
    failCorruptRunLaunchIntents,
    failExhaustedRunLaunchIntents,
    insertRun,
    LAUNCH_INTENT_EXPIRY_MS,
    listResolvedRunLaunchIntents,
    MAX_LAUNCH_INTENT_ATTEMPTS,
    ORPHANED_RUN_GRACE_MS,
    queryRunWorkflowExists,
    reconcileOrphanedRuns,
    saveRunLaunchIntent,
    updateRunStatus,
    type PendingRunLaunchIntent,
    type RunLaunchApproval,
    type RunRowQuerier,
    type SaveRunLaunchIntentOpts,
} from "../runs.js";

/** The executor of the boot under test. */
const OWN = "exec-self";
/** An executor that is not the one of the boot under test. */
const FOREIGN = "exec-foreign";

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

/** An authorizer that mints the session of the frame that it gets, and records the run id and the reason of each revoke. */
function recordingAuthorizer(analysisId = "a-none", user = "u-1"): { authorizer: RunAuthorizer; revoked: { runId: string; reason: string }[] } {
    const revoked: { runId: string; reason: string }[] = [];
    const authorizer: RunAuthorizer = {
        authorize: (input) =>
            okAsync<RunSession, GateFailure>({
                identity: { user, org: "org-1" },
                scope: { kind: "analysis", analysisId, projectId: "proj-dbos" },
                provenance: input.provenance,
                runFrame: input.frame,
                auth: makeLocalAuth(),
            }),
        revoke: (runSession, reason) => {
            revoked.push({ runId: runSession.runFrame.runId, reason });
            return okAsync(undefined);
        },
        revokeByMandateId: () => okAsync(undefined),
        suspend: () => okAsync(undefined),
        renew: () => okAsync(undefined),
    };
    return { authorizer, revoked };
}

const unusedWorkflow = (_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> =>
    Promise.reject(new Error("the fake launcher never calls the workflow"));

const VALID_PLAN = {
    analytical_narrative: "real dbos launch-plan test",
    steps: [
        {
            id: "step-a",
            name: "Step a",
            track: "test",
            step_type: "analysis",
            question: "do step-a",
            acceptance_criteria: ["completes"],
            depends_on: [],
            agent: "analyst",
            maxSteps: 10,
        },
    ],
    created_at: "2026-01-01T00:00:00Z",
};

// reconcileOrphanedRuns and launch-intent queries read the real `dbos.workflow_status`, thus they run against a
// launched engine. Each test uses its own analysis id and unique workflow ids, so the rows of one test never reach
// the predicate of another.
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

    /** Seed a run and the launch intent of `owner` for it. Gives the input of the intent. */
    async function seedIntent(
        analysisId: string,
        runId: string,
        startedAt: string,
        opts: Partial<SaveRunLaunchIntentOpts> & { createdAt?: string; attempts?: number } = {},
    ): Promise<ExecuteAnalysisInput> {
        const planId = await seedRun(analysisId, runId, startedAt);
        const input = makeLaunchInput(analysisId, planId, runId);
        (await saveRunLaunchIntent(rig.pool, runId, input, { ownerExecutorId: OWN, ...opts }))._unsafeUnwrap();
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = COALESCE($2::timestamptz, created_at), attempts = COALESCE($3::int, attempts) WHERE run_id = $1",
            values: [runId, opts.createdAt ?? null, opts.attempts ?? null],
        });
        return input;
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

    async function insertWorkflowRows(...runIds: string[]): Promise<void> {
        for (const runId of runIds) {
            await rig.pool.query({
                text: `INSERT INTO dbos.workflow_status (workflow_uuid, status, executor_id) VALUES ($1, 'PENDING', 'reconcile-orphaned-runs-test')`,
                values: [runId],
            });
        }
    }

    /** A launcher that writes the workflow row of each run that it starts, the same as `DBOS.startWorkflow`. */
    function rowWritingLauncher(calls: string[] = []): RunLauncher {
        return {
            launch: async (_workflow, opts) => {
                calls.push(opts.workflowId);
                await insertWorkflowRows(opts.workflowId);
            },
        };
    }

    /** A querier over the test pool that awaits `beforeQuery` before it sends each statement. */
    function interceptQuerier(beforeQuery: (text: string) => Promise<unknown>): Querier {
        const query: Querier["query"] = async (queryTextOrConfig, values) => {
            const text = typeof queryTextOrConfig === "string" ? queryTextOrConfig : queryTextOrConfig.text;
            await beforeQuery(text);
            return typeof queryTextOrConfig === "string" ? rig.pool.query(queryTextOrConfig, values) : rig.pool.query(queryTextOrConfig);
        };
        return { query };
    }

    it("fails a running run that started before the grace and has neither workflow nor launch intent", async () => {
        const id = `orphan-${rig.nextWorkflowId("")}`;
        await seedRun(id, `${id}-run`, OLD);

        const reset = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect(reset).toContain(`${id}-run`);
        expect(await statusOf(`${id}-run`)).toEqual({
            status: "failed",
            error: "The workflow of the run never started.",
            completed_at: new Date(NOW).toISOString(),
        });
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

    it("protects each run that holds a launch intent, of any age, attempt count, or owner, and fails an old run that holds none", async () => {
        const id = `intent-protected-${rig.nextWorkflowId("")}`;
        const freshId = `${id}-fresh`;
        const exhaustedId = `${id}-exhausted`;
        const expiredId = `${id}-expired`;
        const foreignId = `${id}-foreign`;
        const bareId = `${id}-bare`;
        await seedIntent(`${id}-1`, freshId, OLD, { createdAt: new Date(NOW - 60_000).toISOString() });
        await seedIntent(`${id}-2`, exhaustedId, OLD, { attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedIntent(`${id}-3`, expiredId, OLD, { createdAt: new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 1000).toISOString() });
        await seedIntent(`${id}-4`, foreignId, OLD, { ownerExecutorId: FOREIGN, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedRun(`${id}-5`, bareId, OLD);

        const reset = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect(reset).toContain(bareId);
        expect((await statusOf(bareId)).status).toBe("failed");
        for (const runId of [freshId, exhaustedId, expiredId, foreignId]) {
            expect(reset).not.toContain(runId);
            expect((await statusOf(runId)).status).toBe("running");
            expect(await countIntents(runId)).toBe(1);
        }
    });

    it("enforces CHECK constraints, refuses an intent with no owner, and declares the owner index in keyset order", async () => {
        const { rows: idxRows } = await rig.pool.query<{ indexname: string; indexdef: string }>(
            "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'cortex_run_launch_intents' ORDER BY indexname",
        );
        expect(idxRows.map((row) => row.indexname)).toEqual(["cortex_run_launch_intents_pkey", "idx_cortex_run_launch_intents_owner_created_at"]);
        expect(idxRows[1]?.indexdef).toContain("(owner_executor_id, created_at, run_id)");
        const { rows: columns } = await rig.pool.query<{ column_name: string }>(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_run_launch_intents' ORDER BY ordinal_position",
        );
        expect(columns.map((column) => column.column_name)).toEqual(["run_id", "input_json", "approval_json", "owner_executor_id", "attempts", "created_at"]);

        const id = `chk-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        await seedRun(id, runId, YOUNG);

        // Empty run_id violates length(run_id) > 0 CHECK.
        await expect(
            rig.pool.query({
                text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, owner_executor_id) VALUES ('', '{}'::jsonb, $1)",
                values: [OWN],
            }),
        ).rejects.toMatchObject({ code: "23514" });

        // Non-object input_json violates jsonb_typeof(input_json) = 'object'.
        for (const badJson of ["[]", '"str"', "42"]) {
            await expect(
                rig.pool.query({
                    text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, owner_executor_id) VALUES ($1, $2::jsonb, $3)",
                    values: [runId, badJson, OWN],
                }),
            ).rejects.toMatchObject({ code: "23514" });
        }

        // Non-object approval_json violates approval_json CHECK.
        await expect(
            rig.pool.query({
                text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, approval_json, owner_executor_id) VALUES ($1, '{}'::jsonb, '[]'::jsonb, $2)",
                values: [runId, OWN],
            }),
        ).rejects.toMatchObject({ code: "23514" });

        // Negative attempts violates attempts >= 0 CHECK.
        await expect(
            rig.pool.query({
                text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, attempts, owner_executor_id) VALUES ($1, '{}'::jsonb, -1, $2)",
                values: [runId, OWN],
            }),
        ).rejects.toMatchObject({ code: "23514" });

        // No owner: no boot would ever resolve the row, and the row would shield its run from orphan repair.
        await expect(
            rig.pool.query({ text: "INSERT INTO cortex_run_launch_intents (run_id, input_json) VALUES ($1, '{}'::jsonb)", values: [runId] }),
        ).rejects.toMatchObject({ code: "23502" });
        const ownerless = await saveRunLaunchIntent(rig.pool, runId, makeLaunchInput(id, "pln-x", runId), { ownerExecutorId: "\u0000" });
        expect(ownerless._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_run_launch_intents_owner_executor_id_check" });
        expect(await countIntents(runId)).toBe(0);
    });

    it("inserts and upserts a launch intent preserving created_at and attempts, sanitizing NULs, and enforcing the run FK", async () => {
        const id = `upsert-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        const planId = await seedRun(id, runId, YOUNG);
        const approval: RunLaunchApproval = {
            threadId: "thr-1",
            approvedAtMs: 1_700_000_000_000,
            approvedBy: "user\u0000-1",
            actorId: "actor\u0000-1",
        };

        const baseFirst = makeLaunchInput(id, planId, runId, "first\u0000 summary");
        const first: ExecuteAnalysisInput = {
            ...baseFirst,
            agentByStepId: { ...baseFirst.agentByStepId, "key\u0000name": "val\u0000ue" },
        };
        (await saveRunLaunchIntent(rig.pool, runId, first, { ownerExecutorId: "exec\u0000-a", approval }))._unsafeUnwrap();

        const pinnedCreated = "2026-01-01T00:00:00.000Z";
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = $1, attempts = 2 WHERE run_id = $2",
            values: [pinnedCreated, runId],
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
            attempts: number;
            owner_executor_id: string;
            approval_json: unknown;
            input_json: unknown;
        }>({
            text: "SELECT run_id, created_at, attempts, owner_executor_id, approval_json, input_json FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [runId],
        });
        expect(storedRows).toHaveLength(1);
        const stored = storedRows[0];
        expect(stored?.run_id).toBe(runId);
        expect(stored?.created_at.toISOString()).toBe(pinnedCreated);
        expect(stored?.attempts).toBe(2);
        expect(stored?.owner_executor_id).toBe("exec-b");
        expect(stored?.approval_json).toEqual({
            threadId: "thr-1",
            approvedAtMs: 1_700_000_000_000,
            approvedBy: "user-1",
            actorId: "actor-1",
        });
        expect(stored?.input_json).toEqual({
            ...second,
            planSummary: "updated summary",
            agentByStepId: { ...baseSecond.agentByStepId, k: "v" },
        });

        // Explicit actorId: null is preserved in JSONB (not dropped or coerced).
        const anonRunId = `${id}-anon`;
        const anonPlanId = await seedRun(`${id}-anon-analysis`, anonRunId, YOUNG);
        const anonApproval: RunLaunchApproval = {
            threadId: "thr-anon",
            approvedAtMs: 1_700_000_000_001,
            approvedBy: "anon",
            actorId: null,
        };
        (
            await saveRunLaunchIntent(rig.pool, anonRunId, makeLaunchInput(`${id}-anon-analysis`, anonPlanId, anonRunId), {
                ownerExecutorId: "exec-b",
                approval: anonApproval,
            })
        )._unsafeUnwrap();
        const { rows: anonRows } = await rig.pool.query<{ approval_json: unknown }>({
            text: "SELECT approval_json FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [anonRunId],
        });
        expect(anonRows).toEqual([{ approval_json: { threadId: "thr-anon", approvedAtMs: 1_700_000_000_001, approvedBy: "anon", actorId: null } }]);
        await rig.pool.query({ text: "DELETE FROM cortex_run_launch_intents WHERE run_id = $1", values: [anonRunId] });

        const claimed = (
            await claimPendingRunLaunchIntents(rig.pool, {
                now: Date.parse("2026-01-01T00:01:00.000Z"),
                executorId: "exec-b",
            })
        )._unsafeUnwrap();
        expect(claimed).toEqual([
            {
                runId,
                createdAt: pinnedCreated,
                attempts: 3,
                ownerExecutorId: "exec-b",
                approvalJson: { threadId: "thr-1", approvedAtMs: 1_700_000_000_000, approvedBy: "user-1", actorId: "actor-1" },
                inputJson: {
                    ...second,
                    planSummary: "updated summary",
                    agentByStepId: { ...baseSecond.agentByStepId, k: "v" },
                },
            },
        ]);

        const missingFk = await saveRunLaunchIntent(rig.pool, `${id}-missing-run`, second, { ownerExecutorId: OWN });
        expect(missingFk._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_run_launch_intents_run_id_fkey" });
    });

    it("claimPendingRunLaunchIntents short-circuits limit=0, normalizes string timestamps, and cursor-paginates each pending intent at most once", async () => {
        const neverQuery: RunRowQuerier = {
            query(): Promise<never> {
                return Promise.reject(new Error("limit=0 must not query Postgres"));
            },
        };
        expect((await claimPendingRunLaunchIntents(neverQuery, { executorId: OWN, limit: 0 }))._unsafeUnwrap()).toEqual([]);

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
                        },
                    ],
                    rowCount: 1,
                });
            },
        };
        expect((await claimPendingRunLaunchIntents(fakePool, { executorId: "exec-1", limit: 5 }))._unsafeUnwrap()).toEqual([
            {
                runId: "run-str-ts",
                inputJson: { analysisId: "a-1" },
                approvalJson: null,
                ownerExecutorId: "exec-1",
                attempts: 1,
                createdAt: "2026-12-18T12:34:56.000Z",
            },
        ]);

        const id = `cursor-${rig.nextWorkflowId("")}`;
        const runA = `${id}-a`;
        const runB = `${id}-b`;
        const runC = `${id}-c`;
        const runCompleted = `${id}-completed`;
        const runNow = `${id}-now`;

        // Pin runC earlier than the tied pair (runA, runB) to verify (created_at, run_id) tie-breaking.
        const inputC = await seedIntent(`${id}-3`, runC, YOUNG, { createdAt: "2026-02-01T09:59:00.000Z" });
        await seedIntent(`${id}-2`, runB, YOUNG, { createdAt: "2026-02-01T10:00:00.000Z" });
        await seedIntent(`${id}-1`, runA, YOUNG, { createdAt: "2026-02-01T10:00:00.000Z" });
        await seedIntent(`${id}-4`, runCompleted, YOUNG, { createdAt: "2026-02-01T10:00:00.000Z" });
        (await updateRunStatus(rig.pool, runCompleted, "completed"))._unsafeUnwrap();
        const pageNow = Date.parse("2026-02-01T10:01:00.000Z");

        // Paginate limit=1 WITHOUT deleting intents (simulating transient launch failures): each row is visited once.
        const visited: PendingRunLaunchIntent[] = [];
        let after: { createdAt: string; runId: string } | undefined;
        for (let step = 0; step < 10; step++) {
            const page = (await claimPendingRunLaunchIntents(rig.pool, { executorId: OWN, now: pageNow, limit: 1, after }))._unsafeUnwrap();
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
        await seedIntent(`${id}-5`, runNow, YOUNG);
        const firstReal = (await claimPendingRunLaunchIntents(rig.pool, { executorId: OWN, limit: 1 }))._unsafeUnwrap();
        expect(firstReal.map((row) => row.runId)).toEqual([runNow]);
        const realRow = firstReal[0];
        const secondReal = (
            await claimPendingRunLaunchIntents(rig.pool, {
                executorId: OWN,
                limit: 1,
                after: realRow === undefined ? undefined : { createdAt: realRow.createdAt, runId: realRow.runId },
            })
        )._unsafeUnwrap();
        expect(secondReal).toEqual([]);
    });

    it("deletes one launch intent or a batch, treats missing intents as idempotent, and honors onlyWithoutApproval", async () => {
        const id = `del-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        const approvedRunId = `${id}-approved`;
        const batchA = `${id}-batch-a`;
        const batchB = `${id}-batch-b`;
        const keptId = `${id}-kept`;
        await seedIntent(id, runId, YOUNG);
        await seedIntent(`${id}-2`, approvedRunId, YOUNG, { approval: { threadId: "thr-del", approvedAtMs: 55, approvedBy: "alice" } });
        await seedIntent(`${id}-3`, batchA, YOUNG);
        await seedIntent(`${id}-4`, batchB, YOUNG, { ownerExecutorId: FOREIGN });
        await seedIntent(`${id}-5`, keptId, YOUNG);

        // onlyWithoutApproval: true deletes NULL-approval rows and preserves rows with approval_json.
        (await deleteRunLaunchIntent(rig.pool, runId, { onlyWithoutApproval: true }))._unsafeUnwrap();
        (await deleteRunLaunchIntent(rig.pool, approvedRunId, { onlyWithoutApproval: true }))._unsafeUnwrap();
        expect(await countIntents(runId)).toBe(0);
        expect(await countIntents(approvedRunId)).toBe(1);

        // Unconditional delete removes the approved row and stays idempotent on repeat calls.
        (await deleteRunLaunchIntent(rig.pool, approvedRunId))._unsafeUnwrap();
        expect(await countIntents(approvedRunId)).toBe(0);
        (await deleteRunLaunchIntent(rig.pool, approvedRunId))._unsafeUnwrap();

        // The batch delete removes exactly the named rows, counts only the rows that existed, and sends nothing for none.
        expect((await deleteRunLaunchIntents(rig.pool, [batchA, batchB, `${id}-ghost`]))._unsafeUnwrap()).toBe(2);
        expect(await countIntents(batchA)).toBe(0);
        expect(await countIntents(batchB)).toBe(0);
        expect(await countIntents(keptId)).toBe(1);
        const neverQuery: Querier = { query: () => Promise.reject(new Error("an empty batch must not query Postgres")) };
        expect((await deleteRunLaunchIntents(neverQuery, []))._unsafeUnwrap()).toBe(0);
    });

    it("cascades intent deletion when the parent cortex_runs row is deleted", async () => {
        const id = `cascade-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        await seedIntent(id, runId, YOUNG);

        expect(await countIntents(runId)).toBe(1);
        await rig.pool.query({ text: "DELETE FROM cortex_runs WHERE run_id = $1", values: [runId] });
        expect(await countIntents(runId)).toBe(0);
    });

    it("abortRunLaunchIntent returns true when failing a running run, and false when the run is already terminal or missing", async () => {
        const id = `abort-${rig.nextWorkflowId("")}`;
        const activeRunId = `${id}-active`;
        const terminalRunId = `${id}-terminal`;
        const noIntentRunId = `${id}-no-intent`;

        await seedIntent(`${id}-1`, activeRunId, YOUNG);
        await seedIntent(`${id}-2`, terminalRunId, YOUNG);
        await seedRun(`${id}-3`, noIntentRunId, YOUNG);
        (await updateRunStatus(rig.pool, terminalRunId, "completed"))._unsafeUnwrap();

        expect((await abortRunLaunchIntent(rig.pool, activeRunId, "launch\u0000 failed"))._unsafeUnwrap()).toBe(true);
        expect(await countIntents(activeRunId)).toBe(0);
        expect(await statusOf(activeRunId)).toMatchObject({ status: "failed", error: "launch failed" });
        expect((await statusOf(activeRunId)).completed_at).not.toBeNull();

        // Already-terminal run: intent row is still deleted while terminal status stays untouched, returns false.
        expect((await abortRunLaunchIntent(rig.pool, terminalRunId, "should not overwrite"))._unsafeUnwrap()).toBe(false);
        expect(await countIntents(terminalRunId)).toBe(0);
        expect(await statusOf(terminalRunId)).toMatchObject({ status: "completed", error: null });

        // Running run with no intent row stays running and returns false; missing run is a no-op (false).
        expect((await abortRunLaunchIntent(rig.pool, noIntentRunId, "aborted early"))._unsafeUnwrap()).toBe(false);
        expect(await statusOf(noIntentRunId)).toMatchObject({ status: "running", error: null });
        expect((await abortRunLaunchIntent(rig.pool, `${id}-ghost`, "noop"))._unsafeUnwrap()).toBe(false);
    });

    it("abortRunLaunchIntent and failCorruptRunLaunchIntents preserve running runs and intents when dbos.workflow_status exists or the intent is absent", async () => {
        const id = `guard-${rig.nextWorkflowId("")}`;
        const abortWfRunId = `${id}-abort-wf`;
        const corruptWfRunId = `${id}-corrupt-wf`;
        const corruptNoIntentRunId = `${id}-corrupt-no-intent`;

        const approval: RunLaunchApproval = { threadId: "thr-wf", approvedAtMs: 77, approvedBy: "carol" };
        await seedIntent(`${id}-1`, abortWfRunId, YOUNG, { approval });
        await seedIntent(`${id}-2`, corruptWfRunId, YOUNG, { approval });
        await seedRun(`${id}-3`, corruptNoIntentRunId, YOUNG);
        await insertWorkflowRows(abortWfRunId, corruptWfRunId);

        // abortRunLaunchIntent must leave both the intent (including approval_json) and running cortex_runs untouched when a workflow exists.
        expect((await abortRunLaunchIntent(rig.pool, abortWfRunId, "late abort"))._unsafeUnwrap()).toBe(false);
        expect(await statusOf(abortWfRunId)).toMatchObject({ status: "running", error: null });
        expect((await queryRunWorkflowExists(rig.pool, abortWfRunId))._unsafeUnwrap()).toBe(true);
        expect((await queryRunWorkflowExists(rig.pool, corruptNoIntentRunId))._unsafeUnwrap()).toBe(false);
        const { rows: abortIntentRows } = await rig.pool.query<{ approval_json: unknown }>({
            text: "SELECT approval_json FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [abortWfRunId],
        });
        expect(abortIntentRows).toEqual([{ approval_json: approval }]);

        // failCorruptRunLaunchIntents must omit runs that already have a workflow row or whose intent row was already deleted.
        expect((await failCorruptRunLaunchIntents(rig.pool, [corruptWfRunId, corruptNoIntentRunId], "corrupt"))._unsafeUnwrap()).toEqual([]);
        expect(await statusOf(corruptWfRunId)).toMatchObject({ status: "running", error: null });
        expect(await statusOf(corruptNoIntentRunId)).toMatchObject({ status: "running", error: null });
        const { rows: corruptIntentRows } = await rig.pool.query<{ approval_json: unknown }>({
            text: "SELECT approval_json FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [corruptWfRunId],
        });
        expect(corruptIntentRows).toEqual([{ approval_json: approval }]);
    });

    it("listResolvedRunLaunchIntents gives the terminal and launched intents of its executor only, oldest first, and deletes nothing", async () => {
        const id = `list-res-${rig.nextWorkflowId("")}`;
        const pendingId = `${id}-pending`;
        const launchedId = `${id}-launched`;
        const completedLaunchedId = `${id}-completed-launched`;
        const failedUnlaunchedId = `${id}-failed-unlaunched`;
        const canceledId = `${id}-canceled`;
        const foreignLaunchedId = `${id}-foreign-launched`;
        const foreignCompletedId = `${id}-foreign-completed`;

        const approval: RunLaunchApproval = { threadId: "thr-approved", approvedAtMs: 42, approvedBy: "alice" };
        const at = (offsetMs: number) => new Date(NOW - 60_000 + offsetMs).toISOString();
        await seedIntent(`${id}-1`, pendingId, YOUNG, { createdAt: at(0) });
        const launchedInput = await seedIntent(`${id}-2`, launchedId, YOUNG, { approval, createdAt: at(4) });
        const completedLaunchedInput = await seedIntent(`${id}-3`, completedLaunchedId, YOUNG, { approval, createdAt: at(3) });
        const failedUnlaunchedInput = await seedIntent(`${id}-4`, failedUnlaunchedId, YOUNG, { approval, createdAt: at(2) });
        const canceledInput = await seedIntent(`${id}-6`, canceledId, YOUNG, { createdAt: at(1) });
        await seedIntent(`${id}-7`, foreignLaunchedId, YOUNG, { ownerExecutorId: FOREIGN, approval });
        await seedIntent(`${id}-8`, foreignCompletedId, YOUNG, { ownerExecutorId: FOREIGN });
        await insertWorkflowRows(launchedId, completedLaunchedId, foreignLaunchedId);
        (await updateRunStatus(rig.pool, completedLaunchedId, "completed"))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, failedUnlaunchedId, "failed", "pre-launch failure"))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, canceledId, "canceled", "user"))._unsafeUnwrap();
        (await updateRunStatus(rig.pool, foreignCompletedId, "completed"))._unsafeUnwrap();

        const resolved = (await listResolvedRunLaunchIntents(rig.pool, OWN))._unsafeUnwrap();

        expect(resolved).toEqual([
            { runId: canceledId, analysisId: `${id}-6`, planId: canceledInput.planId, status: "canceled", approvalJson: null, hasWorkflow: false },
            {
                runId: failedUnlaunchedId,
                analysisId: `${id}-4`,
                planId: failedUnlaunchedInput.planId,
                status: "failed",
                approvalJson: approval,
                hasWorkflow: false,
            },
            {
                runId: completedLaunchedId,
                analysisId: `${id}-3`,
                planId: completedLaunchedInput.planId,
                status: "completed",
                approvalJson: approval,
                hasWorkflow: true,
            },
            { runId: launchedId, analysisId: `${id}-2`, planId: launchedInput.planId, status: "running", approvalJson: approval, hasWorkflow: true },
        ]);
        for (const runId of [pendingId, launchedId, completedLaunchedId, failedUnlaunchedId, canceledId, foreignLaunchedId, foreignCompletedId]) {
            expect(await countIntents(runId)).toBe(1);
        }
    });

    it("failExhaustedRunLaunchIntents deletes and fails the exhausted and expired intents of its executor, gives their input, and stamps the host clock", async () => {
        const id = `exhaust-${rig.nextWorkflowId("")}`;
        const freshId = `${id}-fresh`;
        const maxAttemptsId = `${id}-max-attempts`;
        const expiredId = `${id}-expired`;
        const launchedExhaustedId = `${id}-launched-exhausted`;
        const terminalExhaustedId = `${id}-terminal-exhausted`;
        const foreignExhaustedId = `${id}-foreign-exhausted`;
        const foreignExpiredId = `${id}-foreign-expired`;

        const freshTs = new Date(NOW - 60_000).toISOString();
        const expiredTs = new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 1000).toISOString();
        await seedIntent(`${id}-1`, freshId, OLD, { createdAt: freshTs, attempts: MAX_LAUNCH_INTENT_ATTEMPTS - 1 });
        const maxInput = await seedIntent(`${id}-2`, maxAttemptsId, OLD, { createdAt: freshTs, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        const expiredInput = await seedIntent(`${id}-3`, expiredId, OLD, { createdAt: expiredTs, attempts: 0 });
        await seedIntent(`${id}-4`, launchedExhaustedId, OLD, { createdAt: expiredTs, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedIntent(`${id}-5`, terminalExhaustedId, OLD, { createdAt: expiredTs, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedIntent(`${id}-6`, foreignExhaustedId, OLD, { ownerExecutorId: FOREIGN, createdAt: freshTs, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedIntent(`${id}-7`, foreignExpiredId, OLD, { ownerExecutorId: FOREIGN, createdAt: expiredTs });
        await insertWorkflowRows(launchedExhaustedId);
        (await updateRunStatus(rig.pool, terminalExhaustedId, "completed"))._unsafeUnwrap();

        const failed = (await failExhaustedRunLaunchIntents(rig.pool, { executorId: OWN, now: NOW }))._unsafeUnwrap();

        expect([...failed].sort((a, b) => a.runId.localeCompare(b.runId))).toEqual(
            [
                { runId: expiredId, inputJson: expiredInput },
                { runId: maxAttemptsId, inputJson: maxInput },
            ].sort((a, b) => a.runId.localeCompare(b.runId)),
        );
        for (const rid of [maxAttemptsId, expiredId]) {
            expect(await countIntents(rid)).toBe(0);
            expect(await statusOf(rid)).toEqual({
                status: "failed",
                error: "The run launch intent exceeded recovery limits.",
                completed_at: new Date(NOW).toISOString(),
            });
        }
        // Fresh, already-launched, already-terminal, and foreign rows are untouched.
        for (const rid of [freshId, launchedExhaustedId, terminalExhaustedId, foreignExhaustedId, foreignExpiredId]) {
            expect(await countIntents(rid)).toBe(1);
        }
        expect((await statusOf(freshId)).status).toBe("running");
        expect((await statusOf(launchedExhaustedId)).status).toBe("running");
        expect((await statusOf(terminalExhaustedId)).status).toBe("completed");
        expect((await statusOf(foreignExhaustedId)).status).toBe("running");
        expect((await statusOf(foreignExpiredId)).status).toBe("running");
    });

    it("failCorruptRunLaunchIntents short-circuits empty input and atomically deletes intents and fails running runs in batch", async () => {
        expect((await failCorruptRunLaunchIntents(rig.pool, [], "corrupt"))._unsafeUnwrap()).toEqual([]);

        const id = `corrupt-batch-${rig.nextWorkflowId("")}`;
        const runA = `${id}-a`;
        const runB = `${id}-b`;
        const runTerminal = `${id}-term`;

        await seedIntent(`${id}-1`, runA, YOUNG);
        await seedIntent(`${id}-2`, runB, YOUNG);
        await seedIntent(`${id}-3`, runTerminal, YOUNG);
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

    it("claimPendingRunLaunchIntents claims only the intents of its executor, under the attempt and expiry ceilings, in keyset order, and skips a locked row", async () => {
        const id = `claim-${rig.nextWorkflowId("")}`;
        const oldestId = `${id}-oldest`;
        const middleId = `${id}-middle`;
        const newestId = `${id}-newest`;
        const foreignOldId = `${id}-foreign-old`;
        const exhaustedId = `${id}-exhausted`;
        const expiredId = `${id}-expired`;
        const launchedId = `${id}-launched`;

        const approval: RunLaunchApproval = { threadId: "thr-c", approvedAtMs: 99, approvedBy: "bob" };
        const tsOldest = new Date(NOW - 5000).toISOString();
        await seedIntent(`${id}-1`, oldestId, OLD, { approval, createdAt: tsOldest });
        await seedIntent(`${id}-2`, middleId, OLD, { createdAt: new Date(NOW - 2000).toISOString() });
        await seedIntent(`${id}-3`, newestId, OLD, { createdAt: new Date(NOW - 1000).toISOString() });
        await seedIntent(`${id}-4`, foreignOldId, OLD, { ownerExecutorId: FOREIGN, createdAt: new Date(NOW - 9000).toISOString() });
        await seedIntent(`${id}-5`, exhaustedId, OLD, { createdAt: tsOldest, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedIntent(`${id}-6`, expiredId, OLD, { createdAt: new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 5000).toISOString() });
        await seedIntent(`${id}-7`, launchedId, OLD, { createdAt: tsOldest });
        await insertWorkflowRows(launchedId);

        // Concurrent SKIP LOCKED check across two dedicated clients in open transactions.
        const client1 = await rig.pool.connect();
        const client2 = await rig.pool.connect();
        try {
            await client1.query("BEGIN");
            await client2.query("BEGIN");

            // Client 1 claims limit=1 -> locks oldestId.
            const firstClaim = (await claimPendingRunLaunchIntents(client1, { executorId: OWN, now: NOW, limit: 1 }))._unsafeUnwrap();
            expect(firstClaim).toEqual([
                { runId: oldestId, ownerExecutorId: OWN, attempts: 1, approvalJson: approval, createdAt: tsOldest, inputJson: expect.anything() },
            ]);

            // Client 2 runs while Client 1 holds its lock -> skips oldestId, and claims the rest of its own in order.
            const secondClaim = (await claimPendingRunLaunchIntents(client2, { executorId: OWN, now: NOW, limit: 10 }))._unsafeUnwrap();
            expect(secondClaim.map((r) => r.runId)).toEqual([middleId, newestId]);
            expect(secondClaim.every((r) => r.attempts === 1 && r.ownerExecutorId === OWN)).toBe(true);

            await client1.query("COMMIT");
            await client2.query("COMMIT");
        } finally {
            await client1.query("ROLLBACK").catch(() => undefined);
            await client2.query("ROLLBACK").catch(() => undefined);
            client1.release();
            client2.release();
        }

        // The foreign intent keeps its owner and its attempt count, also when it is the oldest.
        const { rows: foreignRow } = await rig.pool.query<{ attempts: number; owner_executor_id: string }>({
            text: "SELECT attempts, owner_executor_id FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [foreignOldId],
        });
        expect(foreignRow).toEqual([{ attempts: 0, owner_executor_id: FOREIGN }]);

        // Its owner claims it.
        const ownerClaim = (await claimPendingRunLaunchIntents(rig.pool, { executorId: FOREIGN, now: NOW, limit: 10 }))._unsafeUnwrap();
        expect(ownerClaim.map((r) => r.runId)).toEqual([foreignOldId]);
    });

    it("compares the intent age with the Postgres clock when opts.now is omitted, and stamps each terminal completed_at with the ISO time of the host", async () => {
        const id = `pg-clock-${rig.nextWorkflowId("")}`;
        const pgNowRun = `${id}-pg-claim`;
        const pgExhaustRun = `${id}-pg-exhaust`;
        const pgOrphanRun = `${id}-pg-orphan`;

        await seedIntent(`${id}-2`, pgNowRun, new Date().toISOString());
        await seedIntent(`${id}-3`, pgExhaustRun, OLD);
        await seedRun(`${id}-4`, pgOrphanRun, OLD);
        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET created_at = NOW() - interval '20 minutes' WHERE run_id = $1",
            values: [pgExhaustRun],
        });

        const pgClaimed = (await claimPendingRunLaunchIntents(rig.pool, { executorId: OWN }))._unsafeUnwrap();
        expect(pgClaimed.map((r) => r.runId)).toEqual([pgNowRun]);

        const before = Date.now();
        const pgExhausted = (await failExhaustedRunLaunchIntents(rig.pool, { executorId: OWN }))._unsafeUnwrap();
        expect(pgExhausted.map((row) => row.runId)).toEqual([pgExhaustRun]);
        const pgOrphans = (await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap();
        const after = Date.now();
        expect(pgOrphans).toContain(pgOrphanRun);
        expect(pgOrphans).not.toContain(pgNowRun);
        for (const runId of [pgExhaustRun, pgOrphanRun]) {
            const completedAt = (await statusOf(runId)).completed_at;
            if (completedAt === null) throw new Error(`expected completed_at for ${runId}`);
            expect(new Date(completedAt).toISOString()).toBe(completedAt);
            expect(Date.parse(completedAt)).toBeGreaterThanOrEqual(before);
            expect(Date.parse(completedAt)).toBeLessThanOrEqual(after);
        }
    });

    it("re-exports the launch-intent state surface from both the state barrel and package root", () => {
        for (const surface of [packageRoot, stateBarrel]) {
            expect(surface.saveRunLaunchIntent).toBe(saveRunLaunchIntent);
            expect(surface.deleteRunLaunchIntent).toBe(deleteRunLaunchIntent);
            expect(surface.deleteRunLaunchIntents).toBe(deleteRunLaunchIntents);
            expect(surface.abortRunLaunchIntent).toBe(abortRunLaunchIntent);
            expect(surface.listResolvedRunLaunchIntents).toBe(listResolvedRunLaunchIntents);
            expect(surface.failExhaustedRunLaunchIntents).toBe(failExhaustedRunLaunchIntents);
            expect(surface.failCorruptRunLaunchIntents).toBe(failCorruptRunLaunchIntents);
            expect(surface.claimPendingRunLaunchIntents).toBe(claimPendingRunLaunchIntents);
            expect(surface.MAX_LAUNCH_INTENT_ATTEMPTS).toBe(MAX_LAUNCH_INTENT_ATTEMPTS);
            expect(surface.LAUNCH_INTENT_EXPIRY_MS).toBe(LAUNCH_INTENT_EXPIRY_MS);
            expect(surface.DEFAULT_LAUNCH_INTENT_BATCH_LIMIT).toBe(DEFAULT_LAUNCH_INTENT_BATCH_LIMIT);
            for (const removed of ["pruneResolvedRunLaunchIntents", "LAUNCH_INTENT_RECOVERY_GRACE_MS", "listPendingRunLaunchIntents"]) {
                expect(removed in surface).toBe(false);
            }
        }
    });

    it("resumePendingRunLaunches resumes valid intents under their original runId, skips launched/terminal ones, and isolates corrupt intents", async () => {
        const id = `boot-resume-${rig.nextWorkflowId("")}`;
        const pendingRunId = `${id}-pending`;
        const alreadyLaunchedId = `${id}-launched`;
        const corruptRunId = `${id}-corrupt`;
        const mismatchRunId = `${id}-mismatch`;
        const terminalRunId = `${id}-terminal`;

        const pendingPlan = await seedRun(`${id}-1`, pendingRunId, OLD);
        await seedIntent(`${id}-2`, alreadyLaunchedId, OLD);
        await seedRun(`${id}-3`, corruptRunId, OLD);
        const mismatchPlan = await seedRun(`${id}-4`, mismatchRunId, OLD);
        await seedIntent(`${id}-5`, terminalRunId, OLD);

        const validInput: ExecuteAnalysisInput = {
            ...makeLaunchInput(`${id}-1`, pendingPlan, pendingRunId, "Resume me"),
            reusedStepRunById: { "step-0": "prev-run-1" },
        };
        (await saveRunLaunchIntent(rig.pool, pendingRunId, validInput, { ownerExecutorId: OWN }))._unsafeUnwrap();
        await insertWorkflowRows(alreadyLaunchedId);
        await rig.pool.query({
            text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, owner_executor_id) VALUES ($1, $2::jsonb, $3)",
            values: [corruptRunId, JSON.stringify({ broken: true }), OWN],
        });
        // Mismatched runFrame.runId inside input_json must be treated as corrupt.
        (
            await saveRunLaunchIntent(rig.pool, mismatchRunId, makeLaunchInput(`${id}-4`, mismatchPlan, "different-run-id"), { ownerExecutorId: OWN })
        )._unsafeUnwrap();
        (await updateRunStatus(rig.pool, terminalRunId, "completed"))._unsafeUnwrap();

        const launched: Array<{ workflowId: string; input: unknown }> = [];
        const launcher: RunLauncher = {
            launch: async (_workflow, opts, input) => {
                launched.push({ workflowId: opts.workflowId, input });
                await insertWorkflowRows(opts.workflowId);
            },
        };
        const auth = recordingAuthorizer();

        const firstPass = await resumePendingRunLaunches(rig.pool, unusedWorkflow, launcher, silentLogger, { executorId: OWN, runAuthorizer: auth.authorizer });

        expect(firstPass.resumed).toEqual([pendingRunId]);
        expect([...firstPass.failed].sort()).toEqual([corruptRunId, mismatchRunId].sort());
        expect(firstPass.pruned).toBe(2);
        expect(launched).toEqual([{ workflowId: pendingRunId, input: validInput }]);
        // A corrupt intent has no session of its run, thus the boot revokes nothing for it.
        expect(auth.revoked).toEqual([]);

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
        const secondPass = await resumePendingRunLaunches(rig.pool, unusedWorkflow, launcher, silentLogger, {
            executorId: OWN,
            runAuthorizer: auth.authorizer,
        });
        expect(secondPass).toEqual({ resumed: [], failed: [], pruned: 0 });
        expect(launched).toHaveLength(1);
    });

    it("resumePendingRunLaunches visits a transiently-failing intent at most once per boot pass even with batchLimit=1, and deletes the intent of each resumed run", async () => {
        const id = `boot-transient-${rig.nextWorkflowId("")}`;
        const run1 = `${id}-1`;
        const run2 = `${id}-2`;
        const run3 = `${id}-3`;
        await seedIntent(`${id}-a1`, run1, YOUNG, { createdAt: new Date(NOW - 3000).toISOString() });
        await seedIntent(`${id}-a2`, run2, YOUNG, { createdAt: new Date(NOW - 2000).toISOString() });
        await seedIntent(`${id}-a3`, run3, YOUNG, { createdAt: new Date(NOW - 1000).toISOString() });

        const calls: string[] = [];
        const flakyLauncher: RunLauncher = {
            launch: async (workflow, opts, input) => {
                if (opts.workflowId === run1) {
                    calls.push(opts.workflowId);
                    throw new Error("transient DBOS error");
                }
                await rowWritingLauncher(calls).launch(workflow, opts, input);
            },
        };

        const outcome = await resumePendingRunLaunches(rig.pool, unusedWorkflow, flakyLauncher, silentLogger, {
            executorId: OWN,
            now: NOW,
            runAuthorizer: recordingAuthorizer().authorizer,
            batchLimit: 1,
        });

        expect(calls).toEqual([run1, run2, run3]);
        expect(outcome).toEqual({ resumed: [run2, run3], failed: [], pruned: 0 });
        expect(await countIntents(run1)).toBe(1);
        expect(await countIntents(run2)).toBe(0);
        expect(await countIntents(run3)).toBe(0);
        const { rows } = await rig.pool.query<{ attempts: number }>({
            text: "SELECT attempts FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [run1],
        });
        expect(rows[0]?.attempts).toBe(1);
        expect((await statusOf(run1)).status).toBe("running");
    });

    it("resumePendingRunLaunches lists in failed only the runs that it changed to failed, not a launch throw that leaves its run running (DB-37)", async () => {
        const id = `boot-failed-list-${rig.nextWorkflowId("")}`;
        const nonFinalId = `${id}-non-final`;
        const postCommitId = `${id}-post-commit`;
        await seedIntent(`${id}-a1`, nonFinalId, YOUNG);
        await seedIntent(`${id}-a2`, postCommitId, YOUNG, { attempts: MAX_LAUNCH_INTENT_ATTEMPTS - 1 });
        const launcher: RunLauncher = {
            launch: async (_workflow, opts) => {
                if (opts.workflowId === postCommitId) await insertWorkflowRows(postCommitId);
                throw new Error("launch boom");
            },
        };

        const outcome = await resumePendingRunLaunches(rig.pool, unusedWorkflow, launcher, silentLogger, {
            executorId: OWN,
            runAuthorizer: recordingAuthorizer().authorizer,
        });

        expect(outcome.failed).toEqual([]);
        expect(outcome.resumed).toEqual([]);
        expect((await statusOf(nonFinalId)).status).toBe("running");
        expect((await statusOf(postCommitId)).status).toBe("running");
    });

    it("resumePendingRunLaunches emits each recovered approve-plan while the intent row still exists, then deletes the row (36)", async () => {
        const id = `boot-prune-order-${rig.nextWorkflowId("")}`;
        const runId = `${id}-run`;
        const approval: RunLaunchApproval = { threadId: "thr-order", approvedAtMs: 4242, approvedBy: "erin", actorId: "u-0000aaaa" };
        await seedIntent(id, runId, YOUNG, { approval });
        await insertWorkflowRows(runId);

        // The boot sends its next statement only after the read that the emit started, thus the read sees the rows of
        // the moment of the emit.
        const rowsAtEmit: Promise<number>[] = [];
        const gated = interceptQuerier(() => Promise.all(rowsAtEmit));
        const provenance: ProvenanceSeam = {
            emitSessionEvent: (event) => {
                if (event.type === "approve-plan" && event.runId === runId) rowsAtEmit.push(countIntents(runId));
            },
        };

        const outcome = await resumePendingRunLaunches(gated, unusedWorkflow, { launch: () => Promise.reject(new Error("no launch")) }, silentLogger, {
            executorId: OWN,
            provenance,
            runAuthorizer: recordingAuthorizer().authorizer,
        });

        expect(await Promise.all(rowsAtEmit)).toEqual([1]);
        expect(outcome.pruned).toBe(1);
        expect(await countIntents(runId)).toBe(0);
    });

    it("resumePendingRunLaunches recovers approve-plan provenance with original actorId (including null), skips unlaunched failed intents, and isolates malformed approval_json (F28, 29)", async () => {
        const id = `boot-approval-${rig.nextWorkflowId("")}`;
        const resumedRunId = `${id}-resumed`;
        const prunedUserRunId = `${id}-pruned-user`;
        const prunedAnonRunId = `${id}-pruned-anon`;
        const prunedFailedUnlaunchedId = `${id}-pruned-failed`;
        const malformedResumedId = `${id}-malformed-resumed`;
        const malformedPrunedId = `${id}-malformed-pruned`;

        const resumedInput = await seedIntent(`${id}-a1`, resumedRunId, YOUNG, {
            approval: { threadId: "thr-resumed", approvedAtMs: 1001, approvedBy: "alice", actorId: "u-1111222233334444" },
        });
        const prunedUserInput = await seedIntent(`${id}-a2`, prunedUserRunId, YOUNG, {
            approval: { threadId: "thr-user", approvedAtMs: 1002, approvedBy: "bob", actorId: "u-aaaa0000bbbb1111" },
        });
        const prunedAnonInput = await seedIntent(`${id}-a3`, prunedAnonRunId, YOUNG, {
            approval: { threadId: "thr-anon", approvedAtMs: 1003, approvedBy: "local", actorId: null },
        });
        await seedIntent(`${id}-a4`, prunedFailedUnlaunchedId, YOUNG, {
            approval: { threadId: "thr-failed", approvedAtMs: 1004, approvedBy: "carol", actorId: "u-cccc" },
        });
        await seedIntent(`${id}-a5`, malformedResumedId, YOUNG);
        await seedIntent(`${id}-a6`, malformedPrunedId, YOUNG);

        await rig.pool.query({
            text: "UPDATE cortex_run_launch_intents SET approval_json = $1::jsonb WHERE run_id IN ($2, $3)",
            values: [JSON.stringify({ malformed: true }), malformedResumedId, malformedPrunedId],
        });
        await insertWorkflowRows(prunedUserRunId, prunedAnonRunId, malformedPrunedId);
        (await updateRunStatus(rig.pool, prunedFailedUnlaunchedId, "failed", "pre-launch failure"))._unsafeUnwrap();

        const emitted: SessionProvenanceEvent[] = [];
        const provenance: ProvenanceSeam = {
            emitSessionEvent: (event) => {
                emitted.push(event);
            },
        };
        const logger = createCapturingLogger();

        const outcome = await resumePendingRunLaunches(rig.pool, unusedWorkflow, rowWritingLauncher(), logger, {
            executorId: OWN,
            provenance,
            runAuthorizer: recordingAuthorizer().authorizer,
        });

        expect([...outcome.resumed].sort()).toEqual([malformedResumedId, resumedRunId].sort());
        expect(outcome.failed).toEqual([]);
        expect(outcome.pruned).toBe(4);

        const byRun = new Map(emitted.flatMap((event) => (event.type === "approve-plan" ? [[event.runId, event] as const] : [])));
        expect([...byRun.keys()].sort()).toEqual([prunedAnonRunId, prunedUserRunId, resumedRunId].sort());
        expect(byRun.get(resumedRunId)).toEqual({
            type: "approve-plan",
            analysisId: `${id}-a1`,
            threadId: "thr-resumed",
            planId: resumedInput.planId,
            runId: resumedRunId,
            atMs: 1001,
            approvedBy: "alice",
            actorId: "u-1111222233334444",
        });
        expect(byRun.get(prunedUserRunId)).toEqual({
            type: "approve-plan",
            analysisId: `${id}-a2`,
            threadId: "thr-user",
            planId: prunedUserInput.planId,
            runId: prunedUserRunId,
            atMs: 1002,
            approvedBy: "bob",
            actorId: "u-aaaa0000bbbb1111",
        });
        expect(byRun.get(prunedAnonRunId)).toEqual({
            type: "approve-plan",
            analysisId: `${id}-a3`,
            threadId: "thr-anon",
            planId: prunedAnonInput.planId,
            runId: prunedAnonRunId,
            atMs: 1003,
            approvedBy: "local",
            actorId: null,
        });
        expect(byRun.has(prunedFailedUnlaunchedId)).toBe(false);

        const malformedWarnings = logger.records.filter((r) => r.level === "warn" && r.msg.includes("skipping malformed persisted plan-approval metadata"));
        expect(malformedWarnings.map((r) => r.fields.runId).sort()).toEqual([malformedPrunedId, malformedResumedId].sort());
    });

    it("resumePendingRunLaunches fails and revokes the exhausted, expired, and aborted final attempts of its executor, and spares siblings and live workflows (DB-27, F28, F46)", async () => {
        const id = `boot-exhaust-${rig.nextWorkflowId("")}`;
        const ownExhaustedId = `${id}-own-exhausted`;
        const expiredId = `${id}-expired`;
        const finalThrowId = `${id}-final-throw`;
        const finalSiblingOkId = `${id}-final-sibling-ok`;
        const finalPostCommitId = `${id}-final-post-commit`;
        const corruptExhaustedId = `${id}-corrupt-exhausted`;

        const postCommitApproval: RunLaunchApproval = {
            threadId: "thr-post-commit",
            approvedAtMs: 2026,
            approvedBy: "dana",
            actorId: "u-deadbeef00001111",
        };
        const freshCreated = new Date(NOW - 60_000).toISOString();
        await seedIntent(`${id}-a1`, ownExhaustedId, OLD, { createdAt: freshCreated, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedIntent(`${id}-a2`, expiredId, OLD, { createdAt: new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 5_000).toISOString(), attempts: 0 });
        await seedIntent(`${id}-a4`, finalThrowId, OLD, { createdAt: freshCreated, attempts: MAX_LAUNCH_INTENT_ATTEMPTS - 1 });
        await seedIntent(`${id}-a5`, finalSiblingOkId, OLD, { createdAt: freshCreated, attempts: MAX_LAUNCH_INTENT_ATTEMPTS - 1 });
        await seedIntent(`${id}-a6`, finalPostCommitId, OLD, {
            createdAt: freshCreated,
            attempts: MAX_LAUNCH_INTENT_ATTEMPTS - 1,
            approval: postCommitApproval,
        });
        await seedRun(`${id}-a7`, corruptExhaustedId, OLD);
        await rig.pool.query({
            text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, owner_executor_id, attempts) VALUES ($1, '{\"broken\": true}'::jsonb, $2, $3)",
            values: [corruptExhaustedId, OWN, MAX_LAUNCH_INTENT_ATTEMPTS],
        });

        const launchedCalls: string[] = [];
        const launcher: RunLauncher = {
            launch: async (_workflow, opts) => {
                launchedCalls.push(opts.workflowId);
                if (opts.workflowId === finalThrowId) {
                    throw new Error("permanent pre-commit failure");
                }
                await insertWorkflowRows(opts.workflowId);
                if (opts.workflowId === finalPostCommitId) {
                    throw new Error("post-commit client timeout");
                }
            },
        };
        const auth = recordingAuthorizer();
        const logger = createCapturingLogger();

        const outcome = await resumePendingRunLaunches(rig.pool, unusedWorkflow, launcher, logger, {
            executorId: OWN,
            now: NOW + 1_000,
            runAuthorizer: auth.authorizer,
        });

        expect([...launchedCalls].sort()).toEqual([finalPostCommitId, finalSiblingOkId, finalThrowId].sort());
        expect(outcome.resumed).toEqual([finalSiblingOkId]);
        expect([...outcome.failed].sort()).toEqual([corruptExhaustedId, expiredId, finalThrowId, ownExhaustedId].sort());
        // Each failed run whose input parses loses its mandate; the corrupt one has no session to revoke.
        expect([...auth.revoked].sort((a, b) => a.runId.localeCompare(b.runId))).toEqual(
            [expiredId, finalThrowId, ownExhaustedId].sort().map((runId) => ({ runId, reason: "workflow-start-failed" })),
        );
        expect(
            logger.records.filter((r) => r.msg === "no session revoke for a failed run launch intent whose input does not parse").map((r) => r.fields.runId),
        ).toEqual([corruptExhaustedId]);

        for (const rid of [ownExhaustedId, expiredId, finalThrowId, corruptExhaustedId]) {
            expect(await countIntents(rid)).toBe(0);
            expect(await statusOf(rid)).toMatchObject({ status: "failed", error: "The run launch intent exceeded recovery limits." });
        }
        // Sibling final-attempt success stayed running and deleted its intent.
        expect(await countIntents(finalSiblingOkId)).toBe(0);
        expect((await statusOf(finalSiblingOkId)).status).toBe("running");

        // Post-commit final-attempt throw kept cortex_runs running and preserved approval_json for the next boot.
        expect((await statusOf(finalPostCommitId)).status).toBe("running");
        const { rows: preservedApproval } = await rig.pool.query<{ approval_json: unknown }>({
            text: "SELECT approval_json FROM cortex_run_launch_intents WHERE run_id = $1",
            values: [finalPostCommitId],
        });
        expect(preservedApproval).toEqual([{ approval_json: postCommitApproval }]);
    });

    it("a boot never claims, fails, prunes, or orphans the intents of another executor, and the boot of that executor resolves them", async () => {
        const id = `boot-foreign-${rig.nextWorkflowId("")}`;
        const pendingId = `${id}-pending`;
        const exhaustedId = `${id}-exhausted`;
        const expiredId = `${id}-expired`;
        const launchedId = `${id}-launched`;
        const approval: RunLaunchApproval = { threadId: "thr-foreign", approvedAtMs: 31, approvedBy: "hal" };
        await seedIntent(`${id}-a1`, pendingId, OLD, { ownerExecutorId: FOREIGN });
        await seedIntent(`${id}-a2`, exhaustedId, OLD, { ownerExecutorId: FOREIGN, attempts: MAX_LAUNCH_INTENT_ATTEMPTS });
        await seedIntent(`${id}-a3`, expiredId, OLD, { ownerExecutorId: FOREIGN, createdAt: new Date(NOW - LAUNCH_INTENT_EXPIRY_MS - 5_000).toISOString() });
        await seedIntent(`${id}-a4`, launchedId, OLD, { ownerExecutorId: FOREIGN, approval });
        await insertWorkflowRows(launchedId);
        const calls: string[] = [];
        const emitted: SessionProvenanceEvent[] = [];
        const auth = recordingAuthorizer();

        const own = await resumePendingRunLaunches(rig.pool, unusedWorkflow, rowWritingLauncher(calls), silentLogger, {
            executorId: OWN,
            now: NOW,
            provenance: { emitSessionEvent: (event) => emitted.push(event) },
            runAuthorizer: auth.authorizer,
        });
        const orphans = (await reconcileOrphanedRuns(rig.pool, { now: NOW }))._unsafeUnwrap();

        expect(own).toEqual({ resumed: [], failed: [], pruned: 0 });
        expect(calls).toEqual([]);
        expect(emitted).toEqual([]);
        expect(auth.revoked).toEqual([]);
        for (const runId of [pendingId, exhaustedId, expiredId, launchedId]) {
            expect(orphans).not.toContain(runId);
            expect((await statusOf(runId)).status).toBe("running");
            expect(await countIntents(runId)).toBe(1);
        }

        const owner = await resumePendingRunLaunches(rig.pool, unusedWorkflow, rowWritingLauncher(calls), silentLogger, {
            executorId: FOREIGN,
            now: NOW,
            provenance: { emitSessionEvent: (event) => emitted.push(event) },
            runAuthorizer: auth.authorizer,
        });

        expect({ ...owner, failed: [...owner.failed].sort() }).toEqual({ resumed: [pendingId], failed: [exhaustedId, expiredId].sort(), pruned: 1 });
        expect(emitted.map((event) => (event.type === "approve-plan" ? event.runId : event.type))).toEqual([launchedId]);
        expect(auth.revoked.map((revoke) => revoke.runId).sort()).toEqual([exhaustedId, expiredId].sort());
        for (const runId of [pendingId, exhaustedId, expiredId, launchedId]) expect(await countIntents(runId)).toBe(0);
    });

    it("resumePendingRunLaunches records only runIds actually transitioned by failCorruptRunLaunchIntents (DB-27, F28)", async () => {
        const id = `boot-corrupt-race-${rig.nextWorkflowId("")}`;
        const corruptLiveId = `${id}-live`;
        const corruptDeadId = `${id}-dead`;
        const corruptDbErrId = `${id}-dberr`;

        await seedRun(`${id}-a1`, corruptLiveId, YOUNG);
        await seedRun(`${id}-a2`, corruptDeadId, YOUNG);
        await rig.pool.query({
            text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, owner_executor_id) VALUES ($1, $3::jsonb, $4), ($2, $3::jsonb, $4)",
            values: [corruptLiveId, corruptDeadId, JSON.stringify({ broken: true }), OWN],
        });

        let racedInsertDone = false;
        const racingPool = interceptQuerier(async (text) => {
            if (!racedInsertDone && text.includes("WHERE li.run_id = ANY($1::text[])")) {
                racedInsertDone = true;
                // Simulate a workflow row that commits right before batch-fail executes.
                await insertWorkflowRows(corruptLiveId);
            }
        });
        const unusedLauncher: RunLauncher = {
            launch: () => Promise.reject(new Error("corrupt intent must not launch")),
        };

        const raceOutcome = await resumePendingRunLaunches(racingPool, unusedWorkflow, unusedLauncher, silentLogger, {
            executorId: OWN,
            runAuthorizer: recordingAuthorizer().authorizer,
        });
        expect(raceOutcome.failed).toEqual([corruptDeadId]);
        expect((await statusOf(corruptLiveId)).status).toBe("running");
        expect(await countIntents(corruptLiveId)).toBe(1);
        expect((await statusOf(corruptDeadId)).status).toBe("failed");
        expect(await countIntents(corruptDeadId)).toBe(0);

        // Clean up and verify a DB failure in failCorruptRunLaunchIntents logs a warning and reports no false failures.
        await rig.pool.query("DELETE FROM cortex_run_launch_intents");
        await seedRun(`${id}-a3`, corruptDbErrId, YOUNG);
        await rig.pool.query({
            text: "INSERT INTO cortex_run_launch_intents (run_id, input_json, owner_executor_id) VALUES ($1, $2::jsonb, $3)",
            values: [corruptDbErrId, JSON.stringify({ broken: true }), OWN],
        });
        const failingCorruptPool = interceptQuerier((text) =>
            text.includes("WHERE li.run_id = ANY($1::text[])") ? Promise.reject(new Error("simulated postgres outage during batch fail")) : Promise.resolve(),
        );
        const logger = createCapturingLogger();
        const errOutcome = await resumePendingRunLaunches(failingCorruptPool, unusedWorkflow, unusedLauncher, logger, {
            executorId: OWN,
            runAuthorizer: recordingAuthorizer().authorizer,
        });
        expect(errOutcome.failed).toEqual([]);
        expect((await statusOf(corruptDbErrId)).status).toBe("running");
        expect(logger.records.some((r) => r.level === "warn" && r.msg.includes("failed to batch-fail corrupt run launch intents"))).toBe(true);
    });

    it("launchPlanRun on a start that throws after the workflow row commits keeps the run and its mandate, emits the approval, and deletes the intent, while a throw before the commit aborts and revokes (DB-18, F26, F57)", async () => {
        const services = testCatalogServices(createInMemoryCatalog());

        // 1. Post-commit throw: the workflow row exists -> the run stays running, the approval is a fact, the intent goes.
        const postAnalysisId = `launch-post-${rig.nextWorkflowId("")}`;
        const postPlanId = `pln-${randomBytes(4).toString("hex")}`;
        (await upsertAnalysis(rig.pool, postAnalysisId, null))._unsafeUnwrap();
        (await upsertPlan(rig.pool, { planId: postPlanId, analysisId: postAnalysisId, plan: VALID_PLAN }))._unsafeUnwrap();
        const postAuth = recordingAuthorizer(postAnalysisId, "eve");
        const postCommitApproval: RunLaunchApproval = {
            threadId: "thr-post",
            approvedAtMs: 3001,
            approvedBy: "eve",
            actorId: "u-deadbeefcafe0000",
        };
        const postSession: AgentSession = {
            identity: { user: "eve", org: "org-1" },
            scope: { kind: "analysis", analysisId: postAnalysisId, projectId: "proj-dbos", threadId: "thr-post" },
            provenance: { agentId: "approve-plan", callPath: ["approve-plan"] },
            auth: makeLocalAuth(),
        };
        let postRunId = "";
        const emitted: SessionProvenanceEvent[] = [];
        // The launch sends its next statement only after the read that the emit started.
        const intentsAtEmit: Promise<number>[] = [];
        const gated = { ...interceptQuerier(() => Promise.all(intentsAtEmit)), connect: () => rig.pool.connect() };
        const postLauncher: RunLauncher = {
            launch: async (_workflow, opts) => {
                postRunId = opts.workflowId;
                await insertWorkflowRows(opts.workflowId);
                throw new Error("ambiguous post-commit network timeout");
            },
        };

        const postResult = await launchPlanRun(
            {
                pool: gated,
                executeAnalysisWorkflow: unusedWorkflow,
                runAuthorizer: postAuth.authorizer,
                runLauncher: postLauncher,
                provenance: {
                    emitSessionEvent: (event) => {
                        emitted.push(event);
                        intentsAtEmit.push(countIntents(postRunId));
                    },
                },
                logger: silentLogger,
                services,
                runModels: TEST_RUN_MODELS,
            },
            { session: postSession, planId: postPlanId, newestRunId: null, approval: postCommitApproval },
        );

        expect(postResult._unsafeUnwrapErr().type).toBe("launch_failed");
        expect((await statusOf(postRunId)).status).toBe("running");
        expect(postAuth.revoked).toEqual([]);
        expect(emitted).toEqual([
            {
                type: "approve-plan",
                analysisId: postAnalysisId,
                threadId: "thr-post",
                planId: postPlanId,
                runId: postRunId,
                atMs: 3001,
                approvedBy: "eve",
                actorId: "u-deadbeefcafe0000",
            },
        ]);
        expect(await Promise.all(intentsAtEmit)).toEqual([1]);
        expect(await countIntents(postRunId)).toBe(0);

        // 2. Pre-commit throw: no dbos.workflow_status row -> run fails, intent deleted, revoke runs once, no approval.
        const preAnalysisId = `launch-pre-${rig.nextWorkflowId("")}`;
        const prePlanId = `pln-${randomBytes(4).toString("hex")}`;
        (await upsertAnalysis(rig.pool, preAnalysisId, null))._unsafeUnwrap();
        (await upsertPlan(rig.pool, { planId: prePlanId, analysisId: preAnalysisId, plan: VALID_PLAN }))._unsafeUnwrap();
        let preRunId = "";
        const preAuth = recordingAuthorizer(preAnalysisId, "frank");
        const preSession: AgentSession = {
            identity: { user: "frank", org: "org-1" },
            scope: { kind: "analysis", analysisId: preAnalysisId, projectId: "proj-dbos", threadId: "thr-pre" },
            provenance: { agentId: "approve-plan", callPath: ["approve-plan"] },
            auth: makeLocalAuth(),
        };
        const preEmitted: SessionProvenanceEvent[] = [];

        const preResult = await launchPlanRun(
            {
                pool: rig.pool,
                executeAnalysisWorkflow: unusedWorkflow,
                runAuthorizer: preAuth.authorizer,
                runLauncher: {
                    launch: (_workflow, opts) => {
                        preRunId = opts.workflowId;
                        return Promise.reject(new Error("pre-commit DBOS refusal"));
                    },
                },
                provenance: { emitSessionEvent: (event) => preEmitted.push(event) },
                logger: silentLogger,
                services,
                runModels: TEST_RUN_MODELS,
            },
            { session: preSession, planId: prePlanId, newestRunId: null, approval: { threadId: "thr-pre", approvedAtMs: 3002, approvedBy: "frank" } },
        );

        expect(preResult._unsafeUnwrapErr().type).toBe("launch_failed");
        expect((await statusOf(preRunId)).status).toBe("failed");
        expect(await countIntents(preRunId)).toBe(0);
        expect(preAuth.revoked).toEqual([{ runId: preRunId, reason: "workflow-start-failed" }]);
        expect(preEmitted).toEqual([]);
    });
});
