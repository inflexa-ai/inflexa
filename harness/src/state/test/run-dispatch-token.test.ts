import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import type { PoolClient } from "pg";

import type { Connectable, TransactionQuerier } from "../../lib/db-result.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../analyses.js";
import { initCortexState } from "../init.js";
import { upsertPlan } from "../plans.js";
import { insertRetryAttempt, readRetryAttempt, reopenRetryAttemptRun, type RetryAttemptRequest } from "../retry-attempts.js";
import {
    claimRun,
    failRunDispatch,
    insertRun,
    ORPHANED_RUN_GRACE_MS,
    reconcileOrphanedRuns,
    renewDispatchToken,
    reserveRunById,
    setRunMandate,
} from "../runs.js";
import { forgetMigrationsFrom } from "./migration-replay.js";

// failRunDispatch reads the real `dbos.workflow_status`, thus the cases run against a launched engine. Each case uses
// its own analysis, so the rows of one case never reach another.
describe("the dispatch token of a run", () => {
    let rig: DbosTestRig;

    beforeAll(async () => {
        rig = await setupDbosForTests("run_dispatch_token");
    });

    afterAll(async () => {
        await rig.drop();
    });

    async function seedPlan(): Promise<{ analysisId: string; planId: string }> {
        const analysisId = `dispatch-${randomBytes(4).toString("hex")}`;
        const planId = `pln-${randomBytes(4).toString("hex")}`;
        (await upsertAnalysis(rig.pool, analysisId, null))._unsafeUnwrap();
        (await upsertPlan(rig.pool, { planId, analysisId, plan: { steps: [] } }))._unsafeUnwrap();
        return { analysisId, planId };
    }

    async function seedRun(dispatchToken: string, userId?: string): Promise<{ runId: string; analysisId: string; planId: string }> {
        const plan = await seedPlan();
        const runId = `${plan.analysisId}-run`;
        (await insertRun(rig.pool, { runId, ...plan, threadId: null, workflowName: "executeAnalysis", dispatchToken, userId }))._unsafeUnwrap();
        return { runId, ...plan };
    }

    async function rowOf(runId: string): Promise<{ status: string; mandate_id: string | null; error: string | null; completed_at: string | null }> {
        const { rows } = await rig.pool.query<{ status: string; mandate_id: string | null; error: string | null; completed_at: string | null }>({
            text: "SELECT status, mandate_id, error, completed_at FROM cortex_runs WHERE run_id = $1",
            values: [runId],
        });
        const row = rows[0];
        if (row === undefined) throw new Error(`the run read holds no row for ${runId}`);
        return row;
    }

    it("writes the mandate reference only for the dispatcher that holds the token", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);

        expect((await setRunMandate(rig.pool, { runId, mandateId: "mandate-b", dispatchToken: randomUUID() }))._unsafeUnwrap()).toBe(false);
        expect((await rowOf(runId)).mandate_id).toBeNull();

        expect((await setRunMandate(rig.pool, { runId, mandateId: "mandate-a", dispatchToken: tokenA }))._unsafeUnwrap()).toBe(true);
        expect((await rowOf(runId)).mandate_id).toBe("mandate-a");
    });

    it("takes the mandate and the failure away from the old token after a renewal", async () => {
        const tokenA = randomUUID();
        const tokenB = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);

        expect((await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: tokenB }))._unsafeUnwrap().renewed).toBe(true);

        expect((await setRunMandate(rig.pool, { runId, mandateId: "mandate-a", dispatchToken: tokenA }))._unsafeUnwrap()).toBe(false);
        expect((await failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" }))._unsafeUnwrap()).toBe(false);
        expect(await rowOf(runId)).toMatchObject({ status: "running", mandate_id: null, error: null });

        expect((await setRunMandate(rig.pool, { runId, mandateId: "mandate-b", dispatchToken: tokenB }))._unsafeUnwrap()).toBe(true);
    });

    it("writes the token on the first reservation, keeps it on a repeated one, and keeps it out of the row", async () => {
        const plan = await seedPlan();
        const runId = `${plan.analysisId}-run`;
        const tokenA = randomUUID();
        const input = { runId, ...plan, threadId: null, workflowName: "executeAnalysis" };

        const first = (await reserveRunById(rig.pool, { ...input, dispatchToken: tokenA }))._unsafeUnwrap();
        const repeated = (await reserveRunById(rig.pool, { ...input, dispatchToken: randomUUID() }))._unsafeUnwrap();

        expect(first.inserted).toBe(true);
        expect(repeated.inserted).toBe(false);
        const { rows } = await rig.pool.query<{ dispatch_token: string }>({
            text: "SELECT dispatch_token FROM cortex_runs WHERE run_id = $1",
            values: [runId],
        });
        expect(rows).toEqual([{ dispatch_token: tokenA }]);
        for (const row of [first.row, repeated.row]) {
            expect(Object.keys(row).filter((key) => key.toLowerCase().includes("dispatch"))).toEqual([]);
        }
    });

    it("does not renew the token of a run that is no longer running", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        (await failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" }))._unsafeUnwrap();

        expect((await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap().renewed).toBe(
            false,
        );
    });

    it("does not write the mandate of a run that is no longer running", async () => {
        for (const status of ["failed", "completed", "canceled"] as const) {
            const tokenA = randomUUID();
            const { runId } = await seedRun(tokenA);
            await rig.pool.query({ text: "UPDATE cortex_runs SET status = $2, completed_at = NOW()::text WHERE run_id = $1", values: [runId, status] });

            expect((await setRunMandate(rig.pool, { runId, mandateId: "mandate-a", dispatchToken: tokenA }))._unsafeUnwrap()).toBe(false);
            expect((await rowOf(runId)).mandate_id).toBeNull();
        }
    });

    it("does not renew the token of a run for a different analysis, plan, or user", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA, "user-1");
        const other = await seedPlan();
        const tokenOf = async (): Promise<string | null> =>
            (await rig.pool.query<{ dispatch_token: string | null }>({ text: "SELECT dispatch_token FROM cortex_runs WHERE run_id = $1", values: [runId] }))
                .rows[0]?.dispatch_token ?? null;
        const renew = async (patch: { analysisId?: string; planId?: string | null; userId?: string | null }): Promise<boolean> =>
            (await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: "user-1", dispatchToken: randomUUID(), ...patch }))._unsafeUnwrap()
                .renewed;

        expect(await renew({ analysisId: other.analysisId })).toBe(false);
        expect(await renew({ planId: other.planId })).toBe(false);
        expect(await renew({ planId: null })).toBe(false);
        expect(await renew({ userId: "user-2" })).toBe(false);
        expect(await renew({ userId: null })).toBe(false);
        expect(await tokenOf()).toBe(tokenA);

        const tokenB = randomUUID();
        expect((await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: "user-1", dispatchToken: tokenB }))._unsafeUnwrap().renewed).toBe(true);
        expect(await tokenOf()).toBe(tokenB);
    });

    it("matches a null plan and a null user of the run with IS NOT DISTINCT FROM", async () => {
        const tokenA = randomUUID();
        const analysisId = `dispatch-${randomBytes(4).toString("hex")}`;
        (await upsertAnalysis(rig.pool, analysisId, null))._unsafeUnwrap();
        const runId = `${analysisId}-run`;
        (
            await insertRun(rig.pool, { runId, analysisId, planId: null, threadId: null, workflowName: "executeAnalysis", dispatchToken: tokenA })
        )._unsafeUnwrap();

        expect(
            (await renewDispatchToken(rig.pool, { runId, analysisId, planId: null, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap().renewed,
        ).toBe(true);
    });

    it("keeps the token of a run whose workflow row exists", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        await rig.pool.query({ text: `INSERT INTO dbos.workflow_status (workflow_uuid, status) VALUES ($1, 'PENDING')`, values: [runId] });

        expect((await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap().renewed).toBe(
            false,
        );
        const { rows } = await rig.pool.query<{ dispatch_token: string }>({
            text: "SELECT dispatch_token FROM cortex_runs WHERE run_id = $1",
            values: [runId],
        });
        expect(rows).toEqual([{ dispatch_token: tokenA }]);
        expect((await setRunMandate(rig.pool, { runId, mandateId: "mandate-a", dispatchToken: tokenA }))._unsafeUnwrap()).toBe(true);
    });

    it("fails a run with no workflow and frees the active-plan slot of its plan", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);

        expect((await failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start\u0000 failed" }))._unsafeUnwrap()).toBe(true);

        const row = await rowOf(runId);
        expect(row).toMatchObject({ status: "failed", error: "start failed" });
        expect(row.completed_at).not.toBeNull();
        const next = await insertRun(rig.pool, { runId: `${runId}-2`, analysisId, planId, threadId: null, workflowName: "executeAnalysis" });
        expect(next.isOk()).toBe(true);
    });

    it("leaves a run with a workflow row to the workflow", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);
        await rig.pool.query({ text: `INSERT INTO dbos.workflow_status (workflow_uuid, status) VALUES ($1, 'PENDING')`, values: [runId] });

        expect((await failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" }))._unsafeUnwrap()).toBe(false);
        expect(await rowOf(runId)).toMatchObject({ status: "running", error: null, completed_at: null });
    });

    it("refuses a failure that waits on the run lock while a renewal replaces its token", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        const holder = await rig.pool.connect();
        try {
            await holder.query("BEGIN");
            const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            const holderPid = rows[0]?.pid;
            expect((await renewDispatchToken(holder, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap().renewed).toBe(
                true,
            );

            const failure = failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" });
            await waitUntilBlockedBy(holderPid);
            await holder.query("COMMIT");

            expect((await failure)._unsafeUnwrap()).toBe(false);
            expect((await rowOf(runId)).status).toBe("running");
        } finally {
            // A failed wait leaves the transaction open, and the pool must not get it back.
            await holder.query("ROLLBACK");
            holder.release();
        }
    });

    const LONG_AGO = new Date(Date.now() - 2 * ORPHANED_RUN_GRACE_MS).toISOString();

    async function columnsOf(runId: string): Promise<{ claimed_token: string | null; started_at: string }> {
        const { rows } = await rig.pool.query<{ claimed_token: string | null; started_at: string }>({
            text: "SELECT claimed_token, started_at FROM cortex_runs WHERE run_id = $1",
            values: [runId],
        });
        const row = rows[0];
        if (row === undefined) throw new Error(`the column read holds no row for ${runId}`);
        return row;
    }

    async function ageRun(runId: string): Promise<void> {
        await rig.pool.query({ text: "UPDATE cortex_runs SET started_at = $2 WHERE run_id = $1", values: [runId, LONG_AGO] });
    }

    async function seedWorkflow(runId: string, status: string): Promise<void> {
        await rig.pool.query({ text: "INSERT INTO dbos.workflow_status (workflow_uuid, status) VALUES ($1, $2)", values: [runId, status] });
    }

    /**
     * A pool for `claimRun` whose one connection is the open transaction of `holder`. It drops the BEGIN and the COMMIT of
     * the claim, thus the claim and its row lock last until the holder commits.
     */
    function inTransactionOf(holder: PoolClient): Connectable {
        const query: TransactionQuerier["query"] = async (text, values) => {
            if (text === "BEGIN" || text === "COMMIT") return { rows: [], rowCount: null };
            return await holder.query(text, values);
        };
        return { connect: () => Promise.resolve({ query, release: () => undefined }) };
    }

    /** A run that a retry attempt binds, old enough for a reopen. */
    async function seedRetryRun(dispatchToken: string): Promise<{ runId: string; analysisId: string; planId: string; attemptRequest: RetryAttemptRequest }> {
        const run = await seedRun(dispatchToken);
        await ageRun(run.runId);
        const attemptRequest: RetryAttemptRequest = {
            attemptId: randomUUID(),
            userId: "u-1",
            orgId: "org-1",
            analysisId: run.analysisId,
            projectId: "p1",
            sourceRunId: `${run.runId}-source`,
            requestedThreadId: null,
        };
        await rig.pool.query({ text: "UPDATE cortex_runs SET user_id = 'u-1' WHERE run_id = $1", values: [run.runId] });
        (await insertRetryAttempt(rig.pool, attemptRequest, run.runId))._unsafeUnwrap();
        return { ...run, attemptRequest };
    }

    /**
     * Run `hold` on a connection whose transaction stays open, start `race` on the pool, and commit when `race` waits on
     * the lock of the holder. A wait that never starts fails the case, thus a pass proves the order of the two writes.
     */
    async function holdThenRace<T>(hold: (client: PoolClient) => Promise<void>, race: () => PromiseLike<T>): Promise<T> {
        const holder = await rig.pool.connect();
        try {
            await holder.query("BEGIN");
            const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            await hold(holder);
            let early: { value: T } | undefined;
            const pending = Promise.resolve(race()).then((value) => {
                early = { value };
                return value;
            });
            await waitUntilBlockedBy(rows[0]?.pid, () => early);
            await holder.query("COMMIT");
            return await pending;
        } finally {
            // A failed wait leaves the transaction open, and the pool must not get it back.
            await holder.query("ROLLBACK");
            holder.release();
        }
    }

    it("holds the claim for the current token, and holds it again for the same token", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);

        expect((await claimRun(rig.pool, { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "held" });
        expect((await columnsOf(runId)).claimed_token).toBe(tokenA);
        expect((await claimRun(rig.pool, { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "held" });
        expect((await columnsOf(runId)).claimed_token).toBe(tokenA);
    });

    it("gives superseded to a claim with a token that a renewal replaced", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        (await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap();

        expect((await claimRun(rig.pool, { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "superseded" });
        expect((await columnsOf(runId)).claimed_token).toBeNull();
    });

    it("gives ended with the status to a claim on a run that is no longer running", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);
        (await failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" }))._unsafeUnwrap();

        expect((await claimRun(rig.pool, { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "ended", status: "failed" });

        for (const status of ["completed", "partial", "canceled"] as const) {
            const token = randomUUID();
            const other = await seedRun(token);
            await rig.pool.query({ text: "UPDATE cortex_runs SET status = $2, completed_at = NOW()::text WHERE run_id = $1", values: [other.runId, status] });

            expect((await claimRun(rig.pool, { runId: other.runId, dispatchToken: token }))._unsafeUnwrap()).toEqual({ kind: "ended", status });
        }
    });

    it("gives an error to a claim on a run with no row", async () => {
        const claim = await claimRun(rig.pool, { runId: `absent-${randomUUID()}`, dispatchToken: randomUUID() });

        expect(claim._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", op: "runs.claimRun" });
    });

    it("refuses the renewal, the failure, the reopen, and the repair of a run after its claim", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId, attemptRequest } = await seedRetryRun(tokenA);
        expect((await readRetryAttempt(rig.pool, attemptRequest))._unsafeUnwrap()).toMatchObject({ type: "reserved", runId });
        (await claimRun(rig.pool, { runId, dispatchToken: tokenA }))._unsafeUnwrap();

        expect((await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: "u-1", dispatchToken: randomUUID() }))._unsafeUnwrap()).toEqual({
            renewed: false,
        });
        expect((await failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" }))._unsafeUnwrap()).toBe(false);
        expect((await reopenRetryAttemptRun(rig.pool, { runId, analysisId, planId, now: Date.now(), dispatchToken: randomUUID() }))._unsafeUnwrap()).toEqual({
            type: "started",
        });
        expect((await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap()).not.toContain(runId);
        expect((await readRetryAttempt(rig.pool, attemptRequest))._unsafeUnwrap()).toMatchObject({ type: "started", runId });
        expect(await rowOf(runId)).toMatchObject({ status: "running", error: null });
        expect(await columnsOf(runId)).toMatchObject({ claimed_token: tokenA, started_at: LONG_AGO });
    });

    it("gives superseded to a claim that waits while a renewal replaces its token", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);

        const claim = await holdThenRace(
            async (client) => {
                expect(
                    (await renewDispatchToken(client, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap().renewed,
                ).toBe(true);
            },
            () => claimRun(rig.pool, { runId, dispatchToken: tokenA }),
        );

        expect(claim._unsafeUnwrap()).toEqual({ kind: "superseded" });
        expect((await columnsOf(runId)).claimed_token).toBeNull();
    });

    it("gives ended to a claim that waits while the failure of its dispatch commits", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);

        const claim = await holdThenRace(
            async (client) => {
                expect((await failRunDispatch(client, { runId, dispatchToken: tokenA, reason: "start failed" }))._unsafeUnwrap()).toBe(true);
            },
            () => claimRun(rig.pool, { runId, dispatchToken: tokenA }),
        );

        expect(claim._unsafeUnwrap()).toEqual({ kind: "ended", status: "failed" });
        expect(await rowOf(runId)).toMatchObject({ status: "failed", error: "start failed" });
    });

    it("gives superseded to a claim that waits while the reopen of a retry attempt replaces its token", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRetryRun(tokenA);

        const claim = await holdThenRace(
            async (client) => {
                const reopening = (
                    await reopenRetryAttemptRun(client, { runId, analysisId, planId, now: Date.now(), dispatchToken: randomUUID() })
                )._unsafeUnwrap();
                expect(reopening.type).toBe("reopened");
            },
            () => claimRun(rig.pool, { runId, dispatchToken: tokenA }),
        );

        expect(claim._unsafeUnwrap()).toEqual({ kind: "superseded" });
        expect((await columnsOf(runId)).claimed_token).toBeNull();
    });

    it("gives superseded to a claim that waits while a reopen makes a failed run running again", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRetryRun(tokenA);
        expect((await failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" }))._unsafeUnwrap()).toBe(true);

        const claim = await holdThenRace(
            async (client) => {
                const reopening = (
                    await reopenRetryAttemptRun(client, { runId, analysisId, planId, now: Date.now(), dispatchToken: randomUUID() })
                )._unsafeUnwrap();
                expect(reopening.type).toBe("reopened");
            },
            () => claimRun(rig.pool, { runId, dispatchToken: tokenA }),
        );

        expect(claim._unsafeUnwrap()).toEqual({ kind: "superseded" });
        expect((await columnsOf(runId)).claimed_token).toBeNull();
        expect((await rowOf(runId)).status).toBe("running");
    });

    it("refuses a renewal that waits while a claim commits", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);

        const renewal = await holdThenRace(
            async (client) => {
                expect((await claimRun(inTransactionOf(client), { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "held" });
            },
            () => renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }),
        );

        expect(renewal._unsafeUnwrap()).toEqual({ renewed: false });
        const { rows } = await rig.pool.query<{ dispatch_token: string }>({
            text: "SELECT dispatch_token FROM cortex_runs WHERE run_id = $1",
            values: [runId],
        });
        expect(rows).toEqual([{ dispatch_token: tokenA }]);
    });

    it("refuses a failure that waits while a claim commits", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);

        const failure = await holdThenRace(
            async (client) => {
                expect((await claimRun(inTransactionOf(client), { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "held" });
            },
            () => failRunDispatch(rig.pool, { runId, dispatchToken: tokenA, reason: "start failed" }),
        );

        expect(failure._unsafeUnwrap()).toBe(false);
        expect(await rowOf(runId)).toMatchObject({ status: "running", error: null });
    });

    it("gives started to a reopen that waits while a claim commits", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRetryRun(tokenA);

        const reopening = await holdThenRace(
            async (client) => {
                expect((await claimRun(inTransactionOf(client), { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "held" });
            },
            () => reopenRetryAttemptRun(rig.pool, { runId, analysisId, planId, now: Date.now(), dispatchToken: randomUUID() }),
        );

        expect(reopening._unsafeUnwrap()).toEqual({ type: "started" });
        expect(await columnsOf(runId)).toMatchObject({ claimed_token: tokenA, started_at: LONG_AGO });
    });

    it("keeps a run in the repair that waits while a claim commits", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);
        await ageRun(runId);

        const reset = await holdThenRace(
            async (client) => {
                expect((await claimRun(inTransactionOf(client), { runId, dispatchToken: tokenA }))._unsafeUnwrap()).toEqual({ kind: "held" });
            },
            () => reconcileOrphanedRuns(rig.pool),
        );

        expect(reset._unsafeUnwrap()).not.toContain(runId);
        expect((await rowOf(runId)).status).toBe("running");
    });

    it("keeps a run in the repair that waits while a renewal moves its start", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        await ageRun(runId);

        const reset = await holdThenRace(
            async (client) => {
                expect(
                    (await renewDispatchToken(client, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap().renewed,
                ).toBe(true);
            },
            () => reconcileOrphanedRuns(rig.pool),
        );

        expect(reset._unsafeUnwrap()).not.toContain(runId);
        expect((await rowOf(runId)).status).toBe("running");
    });

    it("fails an unclaimed run with a token whose workflow ended, with no grace", async () => {
        const runIds: string[] = [];
        for (const status of ["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"]) {
            const { runId } = await seedRun(randomUUID());
            await seedWorkflow(runId, status);
            runIds.push(runId);
        }

        const reset = (await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap();

        for (const runId of runIds) {
            expect(reset).toContain(runId);
            const row = await rowOf(runId);
            expect(row).toMatchObject({ status: "failed", error: "The workflow of the run ended before it claimed the run." });
            expect(row.completed_at).not.toBeNull();
        }
    });

    it("keeps a claimed run whose workflow ended", async () => {
        const tokenA = randomUUID();
        const { runId } = await seedRun(tokenA);
        await ageRun(runId);
        (await claimRun(rig.pool, { runId, dispatchToken: tokenA }))._unsafeUnwrap();
        await seedWorkflow(runId, "ERROR");

        expect((await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap()).not.toContain(runId);
        expect(await rowOf(runId)).toMatchObject({ status: "running", error: null });
    });

    it("keeps an unclaimed run whose workflow has not ended", async () => {
        const runIds: string[] = [];
        for (const status of ["PENDING", "ENQUEUED", "DELAYED"]) {
            const { runId } = await seedRun(randomUUID());
            await ageRun(runId);
            await seedWorkflow(runId, status);
            runIds.push(runId);
        }

        const reset = (await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap();

        for (const runId of runIds) {
            expect(reset).not.toContain(runId);
            expect((await rowOf(runId)).status).toBe("running");
        }
    });

    it("keeps a run with no token whose workflow ended", async () => {
        const plan = await seedPlan();
        const runId = `${plan.analysisId}-run`;
        (await insertRun(rig.pool, { runId, ...plan, threadId: null, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        await ageRun(runId);
        await seedWorkflow(runId, "ERROR");

        expect((await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap()).not.toContain(runId);
        expect(await rowOf(runId)).toMatchObject({ status: "running", error: null });
    });

    it("refuses a claim that differs from the dispatch token, also on a run with no token", async () => {
        const { runId } = await seedRun(randomUUID());
        const violation = { code: "23514", constraint: "cortex_runs_claimed_token_check" };
        const claim = (token: string) => rig.pool.query({ text: "UPDATE cortex_runs SET claimed_token = $2 WHERE run_id = $1", values: [runId, token] });

        await expect(claim(randomUUID())).rejects.toMatchObject(violation);
        await rig.pool.query({ text: "UPDATE cortex_runs SET dispatch_token = NULL WHERE run_id = $1", values: [runId] });
        await expect(claim(randomUUID())).rejects.toMatchObject(violation);
    });

    it("gives the replaced mandate on a renewal and keeps it on the row until the new dispatch writes its own", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        (await setRunMandate(rig.pool, { runId, mandateId: "mandate-a", dispatchToken: tokenA }))._unsafeUnwrap();

        const first = (await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap();

        expect(first).toEqual({ renewed: true, replacedMandateId: "mandate-a" });
        expect((await rowOf(runId)).mandate_id).toBe("mandate-a");
        const tokenC = randomUUID();
        const second = (await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: tokenC }))._unsafeUnwrap();
        expect(second).toEqual({ renewed: true, replacedMandateId: "mandate-a" });

        expect((await setRunMandate(rig.pool, { runId, mandateId: "mandate-c", dispatchToken: tokenC }))._unsafeUnwrap()).toBe(true);
        expect((await rowOf(runId)).mandate_id).toBe("mandate-c");
    });

    it("gives the mandate that a write committed while the renewal waited", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);

        const renewal = await holdThenRace(
            async (client) => {
                expect((await setRunMandate(client, { runId, mandateId: "mandate-late", dispatchToken: tokenA }))._unsafeUnwrap()).toBe(true);
            },
            () => renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }),
        );

        expect(renewal._unsafeUnwrap()).toEqual({ renewed: true, replacedMandateId: "mandate-late" });
        expect((await rowOf(runId)).mandate_id).toBe("mandate-late");
    });

    it("gives the replaced mandate on a reopen and keeps it on the row", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRetryRun(tokenA);
        (await setRunMandate(rig.pool, { runId, mandateId: "mandate-a", dispatchToken: tokenA }))._unsafeUnwrap();
        const before = Date.now();

        const reopening = (await reopenRetryAttemptRun(rig.pool, { runId, analysisId, planId, now: before, dispatchToken: randomUUID() }))._unsafeUnwrap();

        expect(reopening).toEqual({ type: "reopened", threadId: null, replacedMandateId: "mandate-a" });
        expect((await rowOf(runId)).mandate_id).toBe("mandate-a");
        expect((await columnsOf(runId)).started_at).toBe(new Date(before).toISOString());
    });

    it("moves the start of a run forward on a renewal, and never backward", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        await ageRun(runId);
        const renew = async (): Promise<void> => {
            (await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap();
        };

        const before = Date.now();
        await renew();
        const renewedAt = (await columnsOf(runId)).started_at;
        expect(Date.parse(renewedAt)).toBeGreaterThanOrEqual(before);
        expect(renewedAt).toBe(new Date(Date.parse(renewedAt)).toISOString());

        const ahead = new Date(Date.now() + ORPHANED_RUN_GRACE_MS).toISOString();
        await rig.pool.query({ text: "UPDATE cortex_runs SET started_at = $2 WHERE run_id = $1", values: [runId, ahead] });
        await renew();
        expect((await columnsOf(runId)).started_at).toBe(ahead);
    });

    it("keeps a renewed run whose first start is old, and fails a run that no renewal moved", async () => {
        const tokenA = randomUUID();
        const { runId, analysisId, planId } = await seedRun(tokenA);
        await ageRun(runId);
        (await renewDispatchToken(rig.pool, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap();
        const stale = await seedRun(randomUUID());
        await ageRun(stale.runId);

        const reset = (await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap();

        expect(reset).not.toContain(runId);
        expect(reset).toContain(stale.runId);
        expect((await rowOf(runId)).status).toBe("running");
        expect((await rowOf(stale.runId)).error).toBe("The workflow of the run never started.");
    });

    /**
     * The concurrent case must know that the failure reached the row lock before the renewal commits. A
     * `pg_blocking_pids` read is that signal, thus a slow machine cannot turn the case into a pass that never waited.
     */
    async function waitUntilBlockedBy(holderPid: number | undefined, answered: () => unknown = () => undefined): Promise<void> {
        if (holderPid === undefined) throw new Error("the holder connection has no backend pid");
        for (let attempt = 0; attempt < 500; attempt += 1) {
            const { rows } = await rig.pool.query<{ waiting: number }>({
                text: "SELECT COUNT(*)::int AS waiting FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))",
                values: [holderPid],
            });
            if ((rows[0]?.waiting ?? 0) > 0) return;
            const early = answered();
            if (early !== undefined) throw new Error(`the statement answered with no wait on the run lock: ${JSON.stringify(early)}`);
            await sleep(10);
        }
        throw new Error("the statement never blocked on the run lock");
    }
});

describe("the migration that adds the dispatch token to the run", () => {
    it("adds the nullable run columns, keeps the attempt column, and drops its NOT NULL", async () => {
        const { pool, drop } = await withSchema("run-dispatch-token-migration");
        try {
            await pool.query("ALTER TABLE cortex_runs DROP COLUMN dispatch_token, DROP COLUMN claimed_token");
            await pool.query("ALTER TABLE cortex_retry_attempts ALTER COLUMN dispatch_token SET NOT NULL");
            await pool.query(
                `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at)
                 VALUES ('source', 'a1', 'executeAnalysis', 'failed', NOW()), ('retry', 'a1', 'executeAnalysis', 'running', NOW())`,
            );
            const token = randomUUID();
            await pool.query(
                `INSERT INTO cortex_retry_attempts (attempt_id, run_id, source_run_id, org_id, project_id, dispatch_token)
                 VALUES (gen_random_uuid(), 'retry', 'source', 'org-1', 'p-1', $1)`,
                [token],
            );
            await expect(
                pool.query(
                    `INSERT INTO cortex_retry_attempts (attempt_id, run_id, source_run_id, org_id, project_id)
                     VALUES (gen_random_uuid(), 'source', 'retry', 'org-1', 'p-1')`,
                ),
            ).rejects.toMatchObject({ code: "23502" });
            await forgetMigrationsFrom(pool, "20261221120000_run_dispatch_token");

            await initCortexState(pool);

            const { rows } = await pool.query<{ run_id: string; dispatch_token: string | null; claimed_token: string | null }>(
                "SELECT run_id, dispatch_token, claimed_token FROM cortex_runs ORDER BY run_id",
            );
            expect(rows).toEqual([
                { run_id: "retry", dispatch_token: null, claimed_token: null },
                { run_id: "source", dispatch_token: null, claimed_token: null },
            ]);
            const { rows: runColumns } = await pool.query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
                `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = 'cortex_runs'
                    AND column_name IN ('claimed_token', 'dispatched_at')`,
            );
            expect(runColumns).toEqual([{ column_name: "claimed_token", data_type: "uuid", is_nullable: "YES", column_default: null }]);
            const { rows: checks } = await pool.query<{ conname: string; convalidated: boolean }>(
                `SELECT conname, convalidated FROM pg_constraint
                  WHERE conrelid = 'cortex_runs'::regclass AND conname = 'cortex_runs_claimed_token_check'`,
            );
            expect(checks).toEqual([{ conname: "cortex_runs_claimed_token_check", convalidated: false }]);
            const { rows: columns } = await pool.query<{ table_name: string; is_nullable: string }>(
                `SELECT table_name, is_nullable FROM information_schema.columns
                  WHERE table_schema = current_schema() AND column_name = 'dispatch_token' ORDER BY table_name`,
            );
            expect(columns).toEqual([
                { table_name: "cortex_retry_attempts", is_nullable: "YES" },
                { table_name: "cortex_runs", is_nullable: "YES" },
            ]);
            const { rows: attempts } = await pool.query<{ dispatch_token: string }>("SELECT dispatch_token FROM cortex_retry_attempts");
            expect(attempts).toEqual([{ dispatch_token: token }]);
            await pool.query(
                `INSERT INTO cortex_retry_attempts (attempt_id, run_id, source_run_id, org_id, project_id)
                 VALUES (gen_random_uuid(), 'source', 'retry', 'org-1', 'p-1')`,
            );

            await forgetMigrationsFrom(pool, "20261221120000_run_dispatch_token");
            await initCortexState(pool);
        } finally {
            await drop();
        }
    });

    it("leaves a database without the attempt column to the run column alone", async () => {
        const { pool, drop } = await withSchema("run-dispatch-token-migration-no-attempt-column");
        try {
            await pool.query("ALTER TABLE cortex_runs DROP COLUMN dispatch_token, DROP COLUMN claimed_token");
            await pool.query("ALTER TABLE cortex_retry_attempts DROP COLUMN IF EXISTS dispatch_token");
            await forgetMigrationsFrom(pool, "20261221120000_run_dispatch_token");

            await initCortexState(pool);

            const { rows } = await pool.query<{ table_name: string }>(
                `SELECT table_name FROM information_schema.columns
                  WHERE table_schema = current_schema() AND column_name = 'dispatch_token' ORDER BY table_name`,
            );
            expect(rows).toEqual([{ table_name: "cortex_runs" }]);
        } finally {
            await drop();
        }
    });
});
