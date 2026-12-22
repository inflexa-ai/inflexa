import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../analyses.js";
import { initCortexState } from "../init.js";
import { claimLaunchIntent, deleteLaunchIntent, failClaimedLaunch, listLaunchIntents, storeLaunchIntent } from "../launch-intents.js";
import { upsertPlan } from "../plans.js";
import { insertRetryAttempt, readRetryAttempt, reopenRetryAttemptRun, type RetryAttemptRequest } from "../retry-attempts.js";
import { claimRun, DISPATCH_FENCE_STEP, failRunDispatch, insertRun, ORPHANED_RUN_GRACE_MS, reconcileOrphanedRuns, renewDispatchToken } from "../runs.js";
import { forgetMigrationsFrom } from "./migration-replay.js";
import { holdThenRace, inTransactionOf } from "./row-lock-race.js";

const EXECUTOR = "executor-a";
const INPUT = { planId: "pln-1", runSession: { auth: { credential: "c-1" } } };

// The operations read the real `dbos.workflow_status`, thus the cases run against a launched engine. Each case uses its
// own analysis, so the rows of one case never reach another.
describe("the launch intents", () => {
    let rig: DbosTestRig;

    beforeAll(async () => {
        rig = await setupDbosForTests("launch_intents");
    });

    afterAll(async () => {
        await rig.drop();
    });

    type SeededRun = { runId: string; analysisId: string; planId: string; dispatchToken: string };

    async function seedRun(): Promise<SeededRun> {
        const id = randomBytes(4).toString("hex");
        const run = { runId: `intent-${id}-run`, analysisId: `intent-${id}`, planId: `pln-${id}`, dispatchToken: randomUUID() };
        (await upsertAnalysis(rig.pool, run.analysisId, null))._unsafeUnwrap();
        (await upsertPlan(rig.pool, { planId: run.planId, analysisId: run.analysisId, plan: { steps: [] } }))._unsafeUnwrap();
        (await insertRun(rig.pool, { ...run, threadId: null, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        return run;
    }

    const dispatchOf = ({ runId, dispatchToken }: SeededRun) => ({ runId, dispatchToken });

    async function store(run: SeededRun, over: { dispatchToken?: string; executorId?: string; input?: unknown } = {}): Promise<boolean> {
        return (await storeLaunchIntent(rig.pool, { ...dispatchOf(run), executorId: EXECUTOR, input: INPUT, ...over }))._unsafeUnwrap();
    }

    async function claim(run: SeededRun, over: { dispatchToken?: string; executorId?: string } = {}): Promise<Record<string, unknown> | null> {
        return (await claimLaunchIntent(rig.pool, { ...dispatchOf(run), executorId: EXECUTOR, ...over }))._unsafeUnwrap();
    }

    /** A run whose intent the boot claimed. */
    async function seedClaimedRun(): Promise<SeededRun> {
        const run = await seedRun();
        expect(await store(run)).toBe(true);
        expect(await claim(run)).toEqual(INPUT);
        return run;
    }

    const renewal = (run: SeededRun, dispatchToken: string) => ({
        runId: run.runId,
        analysisId: run.analysisId,
        planId: run.planId,
        userId: null,
        dispatchToken,
    });

    async function runOf(runId: string): Promise<{ status: string; error: string | null; completed_at: string | null; claimed_token: string | null }> {
        const { rows } = await rig.pool.query<{ status: string; error: string | null; completed_at: string | null; claimed_token: string | null }>(
            "SELECT status, error, completed_at, claimed_token FROM cortex_runs WHERE run_id = $1",
            [runId],
        );
        const row = rows[0];
        if (row === undefined) throw new Error(`the run read holds no row for ${runId}`);
        return row;
    }

    async function intentsOf(runId: string): Promise<{ dispatch_token: string; executor_id: string; input: unknown }[]> {
        const { rows } = await rig.pool.query<{ dispatch_token: string; executor_id: string; input: unknown }>(
            "SELECT dispatch_token, executor_id, input FROM cortex_launch_intents WHERE run_id = $1",
            [runId],
        );
        return rows;
    }

    async function endRun(runId: string, status: string): Promise<void> {
        await rig.pool.query("UPDATE cortex_runs SET status = $2, completed_at = NOW()::text WHERE run_id = $1", [runId, status]);
    }

    async function ageRun(runId: string): Promise<void> {
        const longAgo = new Date(Date.now() - 2 * ORPHANED_RUN_GRACE_MS).toISOString();
        await rig.pool.query("UPDATE cortex_runs SET started_at = $2 WHERE run_id = $1", [runId, longAgo]);
    }

    const START_WORKFLOW = "INSERT INTO dbos.workflow_status (workflow_uuid, status) VALUES ($1, 'PENDING')";

    /**
     * The rows of a workflow that ended after the patch marker of its fence, and after the fence step when `fence` is
     * given. DBOS records a step that succeeded with a NULL `error`, and a step that failed with the serialized error.
     */
    async function endWorkflow(runId: string, status: string, fence?: "claimed" | "failed"): Promise<void> {
        await rig.pool.query("INSERT INTO dbos.workflow_status (workflow_uuid, status) VALUES ($1, $2)", [runId, status]);
        const record = "INSERT INTO dbos.operation_outputs (workflow_uuid, function_id, function_name, output, error) VALUES ($1, $2, $3, $4, $5)";
        await rig.pool.query(record, [runId, 0, `DBOS.patch-${DISPATCH_FENCE_STEP}`, null, null]);
        if (fence === "claimed") await rig.pool.query(record, [runId, 1, DISPATCH_FENCE_STEP, '{"json":{"kind":"held"}}', null]);
        if (fence === "failed") await rig.pool.query(record, [runId, 1, DISPATCH_FENCE_STEP, null, '{"json":{"message":"no answer"}}']);
    }

    async function repair(): Promise<string[]> {
        return (await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap();
    }

    describe("the store", () => {
        it("stores the input of the dispatch that holds the run, with each escape that JSON permits", async () => {
            const run = await seedRun();
            const input = { ...INPUT, planSummary: "a\u0000b \ud800 é", steps: [] };

            expect(await store(run, { input })).toBe(true);

            expect(await intentsOf(run.runId)).toEqual([{ dispatch_token: run.dispatchToken, executor_id: EXECUTOR, input }]);
        });

        it("refuses a dispatch that does not hold the run, and a run with no row", async () => {
            const run = await seedRun();

            expect(await store(run, { dispatchToken: randomUUID() })).toBe(false);
            expect(await store({ ...run, runId: `${run.runId}-absent` })).toBe(false);

            expect(await intentsOf(run.runId)).toEqual([]);
        });

        it("replaces the intent of an older dispatch, and never the reverse", async () => {
            const run = await seedRun();
            expect(await store(run)).toBe(true);
            const newer = randomUUID();
            expect((await renewDispatchToken(rig.pool, renewal(run, newer)))._unsafeUnwrap().renewed).toBe(true);

            expect(await store(run, { dispatchToken: newer, executorId: "executor-b", input: { planId: "newer" } })).toBe(true);
            expect(await store(run)).toBe(false);

            expect(await intentsOf(run.runId)).toEqual([{ dispatch_token: newer, executor_id: "executor-b", input: { planId: "newer" } }]);
        });

        it("refuses a dispatch that waits on the run lock while a renewal replaces its token", async () => {
            const run = await seedRun();

            const stored = await holdThenRace(
                rig.pool,
                async (client) => {
                    expect((await renewDispatchToken(client, renewal(run, randomUUID())))._unsafeUnwrap().renewed).toBe(true);
                },
                () => store(run),
            );

            expect(stored).toBe(false);
            expect(await intentsOf(run.runId)).toEqual([]);
        });

        it("refuses a run that ended, also one that the repair failed during a slow authorization", async () => {
            for (const status of ["completed", "partial", "canceled"]) {
                const run = await seedRun();
                await endRun(run.runId, status);
                expect(await store(run)).toBe(false);
                expect(await intentsOf(run.runId)).toEqual([]);
            }
            const slow = await seedRun();
            await ageRun(slow.runId);
            expect(await repair()).toContain(slow.runId);

            expect(await store(slow)).toBe(false);

            expect(await intentsOf(slow.runId)).toEqual([]);
            expect((await runOf(slow.runId)).status).toBe("failed");
        });

        it("stores again for the same dispatch after the boot claimed the run", async () => {
            const run = await seedClaimedRun();

            expect(await store(run, { input: { planId: "again" } })).toBe(true);

            expect(await claim(run)).toEqual({ planId: "again" });
        });

        it("refuses an input that is not an object", async () => {
            const run = await seedRun();

            const stored = await storeLaunchIntent(rig.pool, { ...dispatchOf(run), executorId: EXECUTOR, input: null });

            expect(stored._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_launch_intents_input_check" });
        });
    });

    it("lists the intents of one executor, oldest first", async () => {
        const executorId = `executor-${randomUUID()}`;
        const first = await seedRun();
        const second = await seedRun();
        const other = await seedRun();
        await store(second, { executorId });
        await store(first, { executorId });
        await store(other, { executorId: `${executorId}-other` });
        await rig.pool.query("UPDATE cortex_launch_intents SET created_at = created_at - INTERVAL '1 hour' WHERE run_id = $1", [first.runId]);

        expect((await listLaunchIntents(rig.pool, executorId))._unsafeUnwrap()).toEqual([dispatchOf(first), dispatchOf(second)]);
        expect((await listLaunchIntents(rig.pool, `${executorId}-none`))._unsafeUnwrap()).toEqual([]);
    });

    describe("the claim", () => {
        it("claims the run for its intent and gives the input, and does it again for the next boot", async () => {
            const run = await seedRun();
            await store(run);

            expect(await claim(run)).toEqual(INPUT);
            expect(await runOf(run.runId)).toMatchObject({ status: "running", claimed_token: run.dispatchToken });
            expect(await claim(run)).toEqual(INPUT);

            expect((await renewDispatchToken(rig.pool, renewal(run, randomUUID())))._unsafeUnwrap()).toEqual({ renewed: false });
            expect((await failRunDispatch(rig.pool, { ...dispatchOf(run), reason: "start failed" }))._unsafeUnwrap()).toBe(false);
            expect((await claimRun(rig.pool, dispatchOf(run)))._unsafeUnwrap()).toEqual({ kind: "held" });
        });

        it("claims nothing for a run that ended, was replaced, has a workflow, has no intent, or is of another executor", async () => {
            const ended = await seedRun();
            await store(ended);
            await endRun(ended.runId, "canceled");
            const replaced = await seedRun();
            await store(replaced);
            (await renewDispatchToken(rig.pool, renewal(replaced, randomUUID())))._unsafeUnwrap();
            const started = await seedRun();
            await store(started);
            await rig.pool.query(START_WORKFLOW, [started.runId]);
            const absent = await seedRun();
            const foreign = await seedRun();
            await store(foreign, { executorId: "executor-b" });

            for (const run of [ended, replaced, started, absent, foreign]) {
                expect(await claim(run)).toBeNull();
                expect((await runOf(run.runId)).claimed_token).toBeNull();
            }
        });

        it("claims nothing when it waits while a renewal replaces the token", async () => {
            const run = await seedRun();
            await store(run);

            const claimed = await holdThenRace(
                rig.pool,
                async (client) => {
                    expect((await renewDispatchToken(client, renewal(run, randomUUID())))._unsafeUnwrap().renewed).toBe(true);
                },
                () => claim(run),
            );

            expect(claimed).toBeNull();
            expect((await runOf(run.runId)).claimed_token).toBeNull();
        });

        it("refuses a renewal that waits while the claim commits", async () => {
            const run = await seedRun();
            await store(run);

            const renewed = await holdThenRace(
                rig.pool,
                async (client) => {
                    expect((await claimLaunchIntent(inTransactionOf(client), { ...dispatchOf(run), executorId: EXECUTOR }))._unsafeUnwrap()).toEqual(INPUT);
                },
                () => renewDispatchToken(rig.pool, renewal(run, randomUUID())),
            );

            expect(renewed._unsafeUnwrap()).toEqual({ renewed: false });
        });

        it("claims nothing when the workflow of the run starts while it waits", async () => {
            const run = await seedRun();
            await store(run);

            const claimed = await holdThenRace(
                rig.pool,
                async (client) => {
                    await client.query(START_WORKFLOW, [run.runId]);
                    expect((await claimRun(inTransactionOf(client), dispatchOf(run)))._unsafeUnwrap()).toEqual({ kind: "held" });
                },
                () => claim(run),
            );

            expect(claimed).toBeNull();
        });
    });

    describe("the failure of a claimed run", () => {
        const fail = async (run: SeededRun, over: { dispatchToken?: string } = {}): Promise<boolean> =>
            (await failClaimedLaunch(rig.pool, { ...dispatchOf(run), reason: "start\u0000 failed", ...over }))._unsafeUnwrap();

        it("fails the run and frees the slot of its plan", async () => {
            const run = await seedClaimedRun();

            expect(await fail(run)).toBe(true);

            const row = await runOf(run.runId);
            expect(row).toMatchObject({ status: "failed", error: "start failed" });
            expect(row.completed_at).not.toBeNull();
            const next = await insertRun(rig.pool, { ...run, runId: `${run.runId}-2`, threadId: null, workflowName: "executeAnalysis" });
            expect(next.isOk()).toBe(true);
        });

        it("gives the run back to its retry attempt, and never to a late workflow of the failed dispatch", async () => {
            const run = await seedClaimedRun();
            const request: RetryAttemptRequest = {
                attemptId: randomUUID(),
                userId: "user-1",
                orgId: "org-1",
                projectId: "project-1",
                analysisId: run.analysisId,
                sourceRunId: `${run.runId}-source`,
                requestedThreadId: null,
            };
            await rig.pool.query("UPDATE cortex_runs SET user_id = $2 WHERE run_id = $1", [run.runId, request.userId]);
            (await insertRetryAttempt(rig.pool, request, run.runId))._unsafeUnwrap();
            expect(await fail(run)).toBe(true);

            expect((await readRetryAttempt(rig.pool, request))._unsafeUnwrap()).toEqual({ type: "reserved", runId: run.runId, planId: run.planId });
            expect((await claimRun(rig.pool, dispatchOf(run)))._unsafeUnwrap()).toEqual({ kind: "ended", status: "failed" });
            const reopening = await reopenRetryAttemptRun(rig.pool, { ...run, now: Date.now(), dispatchToken: randomUUID() });
            expect(reopening._unsafeUnwrap()).toMatchObject({ type: "reopened" });
            expect((await claimRun(rig.pool, dispatchOf(run)))._unsafeUnwrap()).toEqual({ kind: "superseded" });
            expect(await runOf(run.runId)).toMatchObject({ status: "running", claimed_token: null });
        });

        it("leaves a run with no claim, another claim, a workflow, or an end", async () => {
            const unclaimed = await seedRun();
            await store(unclaimed);
            expect(await fail(unclaimed)).toBe(false);
            const started = await seedClaimedRun();
            await rig.pool.query(START_WORKFLOW, [started.runId]);
            expect(await fail(started)).toBe(false);
            const claimed = await seedClaimedRun();
            expect(await fail(claimed, { dispatchToken: randomUUID() })).toBe(false);
            for (const run of [unclaimed, started, claimed]) expect(await runOf(run.runId)).toMatchObject({ status: "running", error: null });

            const canceled = await seedClaimedRun();
            await endRun(canceled.runId, "canceled");
            expect(await fail(canceled)).toBe(false);
            expect(await runOf(canceled.runId)).toMatchObject({ status: "canceled", error: null });
        });

        it("leaves a run whose workflow starts and claims it while the failure waits", async () => {
            const run = await seedClaimedRun();

            const failed = await holdThenRace(
                rig.pool,
                async (client) => {
                    await client.query(START_WORKFLOW, [run.runId]);
                    expect((await claimRun(inTransactionOf(client), dispatchOf(run)))._unsafeUnwrap()).toEqual({ kind: "held" });
                },
                () => fail(run),
            );

            expect(failed).toBe(false);
            expect((await runOf(run.runId)).status).toBe("running");
        });
    });

    describe("the delete", () => {
        const remove = async (run: SeededRun, over: { dispatchToken?: string } = {}): Promise<boolean> =>
            (await deleteLaunchIntent(rig.pool, { ...dispatchOf(run), ...over }))._unsafeUnwrap();

        it("keeps the intent of a running run with no workflow, also after the claim", async () => {
            const run = await seedRun();
            await store(run);
            expect(await remove(run)).toBe(false);
            await claim(run);
            expect(await remove(run)).toBe(false);

            expect(await intentsOf(run.runId)).toHaveLength(1);
        });

        it("deletes the intent after the workflow exists, the run ended, or a newer dispatch holds the run", async () => {
            const started = await seedRun();
            await store(started);
            await rig.pool.query(START_WORKFLOW, [started.runId]);
            const ended = await seedRun();
            await store(ended);
            await endRun(ended.runId, "failed");
            const replaced = await seedRun();
            await store(replaced);
            (await renewDispatchToken(rig.pool, renewal(replaced, randomUUID())))._unsafeUnwrap();

            for (const run of [started, ended, replaced]) {
                expect(await remove(run)).toBe(true);
                expect(await intentsOf(run.runId)).toEqual([]);
                expect(await remove(run)).toBe(false);
            }
        });

        it("leaves the intent of a newer dispatch to its own token", async () => {
            const run = await seedRun();
            await store(run);
            const newer = randomUUID();
            (await renewDispatchToken(rig.pool, renewal(run, newer)))._unsafeUnwrap();
            await store(run, { dispatchToken: newer });
            await rig.pool.query(START_WORKFLOW, [run.runId]);

            expect(await remove(run)).toBe(false);
            expect(await intentsOf(run.runId)).toHaveLength(1);
            expect(await remove(run, { dispatchToken: newer })).toBe(true);
        });

        it("goes with the row of its run", async () => {
            const run = await seedRun();
            await store(run);

            await rig.pool.query("DELETE FROM cortex_runs WHERE run_id = $1", [run.runId]);

            expect(await intentsOf(run.runId)).toEqual([]);
        });
    });

    describe("the repair of the orphaned runs", () => {
        it("leaves an unclaimed run with a current intent of any executor, and the owner can still claim it", async () => {
            const run = await seedRun();
            await store(run);
            await ageRun(run.runId);

            expect(await repair()).not.toContain(run.runId);

            expect(await runOf(run.runId)).toMatchObject({ status: "running", error: null });
            expect(await claim(run)).toEqual(INPUT);
        });

        const UNCLAIMED_END = { status: "failed", error: "The workflow of the run ended before it claimed the run." };

        it("fails an unclaimed run whose workflow ended, also with a current intent", async () => {
            const run = await seedRun();
            await store(run);
            await endWorkflow(run.runId, "ERROR");

            expect(await repair()).toContain(run.runId);

            expect(await runOf(run.runId)).toMatchObject(UNCLAIMED_END);
        });

        it("fails a run that only the boot claimed, when its workflow ended with no recorded claim", async () => {
            const ended: string[] = [];
            for (const status of ["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"]) {
                const { runId } = await seedClaimedRun();
                await endWorkflow(runId, status);
                ended.push(runId);
            }
            const refused = await seedClaimedRun();
            await endWorkflow(refused.runId, "ERROR", "failed");
            ended.push(refused.runId);

            const failed = await repair();

            expect(ended.filter((runId) => !failed.includes(runId))).toEqual([]);
            for (const runId of ended) expect(await runOf(runId)).toMatchObject(UNCLAIMED_END);
        });

        it("leaves a claimed run whose workflow recorded its claim, has not ended, or does not exist", async () => {
            const recorded = await seedClaimedRun();
            await endWorkflow(recorded.runId, "ERROR", "claimed");
            const started = await seedClaimedRun();
            await rig.pool.query(START_WORKFLOW, [started.runId]);
            const intended = await seedClaimedRun();
            const runIds = [recorded.runId, started.runId, intended.runId];
            for (const runId of runIds) await ageRun(runId);

            const failed = await repair();

            expect(runIds.filter((runId) => failed.includes(runId))).toEqual([]);
            for (const runId of runIds) expect(await runOf(runId)).toMatchObject({ status: "running", error: null });
        });

        it("fails a run whose intent is of a replaced dispatch", async () => {
            const run = await seedRun();
            await store(run);
            (await renewDispatchToken(rig.pool, renewal(run, randomUUID())))._unsafeUnwrap();
            await ageRun(run.runId);

            expect(await repair()).toContain(run.runId);
        });

        it("leaves the run when the store commits while the repair waits on the run lock", async () => {
            const run = await seedRun();
            await ageRun(run.runId);

            const failed = await holdThenRace(
                rig.pool,
                async (client) => {
                    expect((await storeLaunchIntent(client, { ...dispatchOf(run), executorId: EXECUTOR, input: INPUT }))._unsafeUnwrap()).toBe(true);
                },
                repair,
            );

            expect(failed).not.toContain(run.runId);
            expect((await runOf(run.runId)).status).toBe("running");
            expect(await claim(run)).toEqual(INPUT);
        });

        it("makes the store take nothing when the repair commits while the store waits on the run lock", async () => {
            const run = await seedRun();
            await ageRun(run.runId);

            const stored = await holdThenRace(
                rig.pool,
                async (client) => {
                    expect((await reconcileOrphanedRuns(inTransactionOf(client)))._unsafeUnwrap()).toContain(run.runId);
                },
                () => store(run),
            );

            expect(stored).toBe(false);
            expect(await intentsOf(run.runId)).toEqual([]);
            expect((await runOf(run.runId)).status).toBe("failed");
        });
    });
});

describe("the migration that adds the launch intents", () => {
    it("adds the table beside the stored runs, takes the run of an older image, and runs again with no change", async () => {
        const { pool, drop } = await withSchema("launch-intents-migration");
        // The insert of an older image names no column of this change.
        const insertAsOlderImage = (runId: string, token: string) =>
            pool.query(
                `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at, dispatch_token)
                 VALUES ($1, $1, 'executeAnalysis', 'running', NOW(), $2)`,
                [runId, token],
            );
        const tokenOf = { before: randomUUID(), after: randomUUID() };
        try {
            await pool.query("DROP TABLE cortex_launch_intents");
            await insertAsOlderImage("before", tokenOf.before);
            await forgetMigrationsFrom(pool, "20261222150000_launch_intents");

            await initCortexState(pool);
            await insertAsOlderImage("after", tokenOf.after);

            for (const [runId, dispatchToken] of Object.entries(tokenOf)) {
                expect((await storeLaunchIntent(pool, { runId, dispatchToken, executorId: EXECUTOR, input: INPUT }))._unsafeUnwrap()).toBe(true);
            }
            await forgetMigrationsFrom(pool, "20261222150000_launch_intents");
            await initCortexState(pool);

            const { rows } = await pool.query("SELECT run_id, dispatch_token, executor_id, input FROM cortex_launch_intents ORDER BY run_id");
            expect(rows).toEqual([
                { run_id: "after", dispatch_token: tokenOf.after, executor_id: EXECUTOR, input: INPUT },
                { run_id: "before", dispatch_token: tokenOf.before, executor_id: EXECUTOR, input: INPUT },
            ]);
            // An older image ends and deletes a run with no knowledge of its intent.
            await pool.query("UPDATE cortex_runs SET status = 'failed' WHERE run_id = 'before'");
            await pool.query("DELETE FROM cortex_runs WHERE run_id = 'before'");
            const { rows: left } = await pool.query("SELECT run_id FROM cortex_launch_intents");
            expect(left).toEqual([{ run_id: "after" }]);
        } finally {
            await drop();
        }
    });
});
