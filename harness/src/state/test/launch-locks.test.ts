import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import { awaitOk } from "../../lib/test/result-assert.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { presentAt } from "../../lib/present.js";
import type { TransactionQuerier } from "../../lib/db-result.js";
import { createThreadStore, type ThreadStore } from "../../memory/thread-store.js";
import { insertRunAgent } from "../agent-instances.js";
import { upsertAnalysis } from "../analyses.js";
import { lockForLaunch, upsertPlan } from "../plans.js";
import { createAnalysisPurge } from "../purge-analysis.js";
import { subscribeThread } from "../run-subscriptions.js";
import { insertRun, queryNewestPlanRun } from "../runs.js";

const PLAN = { analysisId: "analysis-1", planId: "pln-00000001" };
const OWN = { threadId: "thread-1", analysisId: "analysis-1", userId: "user-1" };
const THREAD = { threadId: OWN.threadId, userId: OWN.userId };
const LAUNCH = { ...PLAN, thread: THREAD };

/** Resolve when a different backend waits for a lock that the backend of `holder` holds. */
async function someoneWaitsOn(pool: Pool, holder: PoolClient): Promise<void> {
    const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
        const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [rows[0]?.pid]);
        if ((waiting.rowCount ?? 0) > 0) return;
        await sleep(10);
    }
    throw new Error("no backend waits for the holder of the lock");
}

async function pidOf(client: PoolClient): Promise<number> {
    const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    return presentAt(rows, 0, "the backend pid row").pid;
}

/** Resolve when the backend `pid` waits for a lock. */
async function waitsForALock(pool: Pool, pid: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
        const { rows } = await pool.query<{ waits: boolean }>("SELECT cardinality(pg_blocking_pids($1::int)) > 0 AS waits", [pid]);
        if (rows[0]?.waits === true) return;
        await sleep(10);
    }
    throw new Error("the backend does not wait for a lock");
}

async function lockTimeoutOf(client: PoolClient): Promise<string | undefined> {
    const { rows } = await client.query<{ lock_timeout: string }>("SHOW lock_timeout");
    return rows[0]?.lock_timeout;
}

let pool: Pool;
let drop: () => Promise<void>;
let threads: ThreadStore;
let first: PoolClient;
let second: PoolClient;

async function inTransactions(body: () => Promise<void>): Promise<void> {
    first = await pool.connect();
    second = await pool.connect();
    try {
        await first.query("BEGIN");
        await second.query("BEGIN");
        await body();
    } finally {
        // A destroyed connection takes its open transaction and its session settings with it.
        first.release(true);
        second.release(true);
    }
}

beforeAll(async () => {
    const ctx = await withSchema("launch_locks");
    pool = ctx.pool;
    drop = ctx.drop;
    threads = createThreadStore(pool);
    (await upsertAnalysis(pool, "analysis-1", null))._unsafeUnwrap();
    (await upsertPlan(pool, { ...PLAN, plan: {} }))._unsafeUnwrap();
    (await threads.createThread({ ...OWN }))._unsafeUnwrap();
});

afterAll(async () => {
    await drop();
});

beforeEach(async () => {
    await pool.query("DELETE FROM cortex_runs");
    await pool.query("UPDATE cortex_analysis_threads SET deleted_at = NULL");
});

describe("lockForLaunch", () => {
    it("makes a second launch of the plan wait for the first, which it then reads", () =>
        inTransactions(async () => {
            (await lockForLaunch(first, PLAN))._unsafeUnwrap();
            let settled = false;
            const next = awaitOk(lockForLaunch(second, PLAN).andThen(() => queryNewestPlanRun(second, PLAN))).finally(() => {
                settled = true;
            });
            await someoneWaitsOn(pool, first);
            (await insertRun(first, { ...PLAN, runId: "run-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
            expect(settled).toBe(false);
            await first.query("COMMIT");
            expect((await next)?.runId).toBe("run-1");
        }));

    it("reads the run of the launch that it waited for, on a client whose default is REPEATABLE READ", () =>
        inTransactions(async () => {
            await second.query("ROLLBACK");
            await second.query("SET default_transaction_isolation = 'repeatable read'");
            await second.query("BEGIN");
            (await lockForLaunch(first, PLAN))._unsafeUnwrap();
            const next = awaitOk(lockForLaunch(second, PLAN).andThen(() => queryNewestPlanRun(second, PLAN)));
            await someoneWaitsOn(pool, first);
            (await insertRun(first, { ...PLAN, runId: "run-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
            await first.query("COMMIT");
            expect((await next)?.runId).toBe("run-1");
        }));

    it("does not make the insert of a run of the plan wait", () =>
        inTransactions(async () => {
            (await lockForLaunch(first, PLAN))._unsafeUnwrap();
            await second.query("SET LOCAL lock_timeout = '500ms'");
            (await insertRun(second, { ...PLAN, runId: "run-2", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        }));

    it("limits the wait to 10 s for the transaction only", () =>
        inTransactions(async () => {
            const before = await lockTimeoutOf(first);
            (await lockForLaunch(first, PLAN))._unsafeUnwrap();
            expect(await lockTimeoutOf(first)).toBe("10s");
            await first.query("COMMIT");
            expect(await lockTimeoutOf(first)).toBe(before);
        }));

    it("gives the lock timeout as a DbError", () =>
        inTransactions(async () => {
            (await lockForLaunch(first, PLAN))._unsafeUnwrap();
            // The same statements under a short limit, thus the test does not wait for 10 s.
            const impatient: TransactionQuerier = {
                query: async (queryTextOrConfig, values) => {
                    const result = await second.query(queryTextOrConfig, values);
                    if (JSON.stringify(queryTextOrConfig).includes("lock_timeout")) await second.query("SET LOCAL lock_timeout = '100ms'");
                    return result;
                },
            };
            const refused = (await lockForLaunch(impatient, PLAN))._unsafeUnwrapErr();
            expect(refused).toMatchObject({ type: "query_failed", op: "plans.lockForLaunch", cause: { code: "55P03" } });
        }));
});

describe("lockForLaunch with a thread", () => {
    it("says that the thread is live only for a live thread of the analysis and of the person", () =>
        inTransactions(async () => {
            const live = async (opts: Parameters<typeof lockForLaunch>[1]): Promise<boolean> => (await awaitOk(lockForLaunch(first, opts))).threadIsLive;
            // `lockForLaunch` is the first statement of a transaction, thus each call takes a new one.
            const next = async (): Promise<void> => {
                await first.query("COMMIT");
                await first.query("BEGIN");
            };
            expect(await live(LAUNCH)).toBe(true);
            await next();
            expect(await live({ ...PLAN, thread: { ...THREAD, threadId: "thread-2" } })).toBe(false);
            await next();
            expect(await live({ ...LAUNCH, analysisId: "analysis-2" })).toBe(false);
            await next();
            expect(await live({ ...PLAN, thread: { ...THREAD, userId: "user-2" } })).toBe(false);
            await next();
            await first.query("UPDATE cortex_analysis_threads SET deleted_at = NOW() WHERE thread_id = $1", [OWN.threadId]);
            await next();
            expect(await live(LAUNCH)).toBe(false);
        }));

    it("does not lock the plan when the thread is not live", () =>
        inTransactions(async () => {
            const refused = await awaitOk(lockForLaunch(first, { ...PLAN, thread: { ...THREAD, userId: "user-2" } }));
            expect(refused.threadIsLive).toBe(false);
            const { rowCount } = await second.query("SELECT 1 FROM cortex_plans WHERE plan_id = $1 FOR NO KEY UPDATE NOWAIT", [PLAN.planId]);
            expect(rowCount).toBe(1);
        }));

    it("makes an archive of the thread wait for the end of the transaction", () =>
        inTransactions(async () => {
            expect((await awaitOk(lockForLaunch(first, LAUNCH))).threadIsLive).toBe(true);
            let settled = false;
            const archived = awaitOk(threads.archiveThread(OWN.threadId)).finally(() => {
                settled = true;
            });
            await someoneWaitsOn(pool, first);
            expect(settled).toBe(false);
            await first.query("COMMIT");
            await archived;
            expect((await awaitOk(lockForLaunch(second, LAUNCH))).threadIsLive).toBe(false);
        }));

    it("says that the thread is not live after it waited for an archive that committed", () =>
        inTransactions(async () => {
            await first.query("UPDATE cortex_analysis_threads SET deleted_at = NOW() WHERE thread_id = $1", [OWN.threadId]);
            const launch = awaitOk(lockForLaunch(second, LAUNCH));
            await someoneWaitsOn(pool, first);
            await first.query("COMMIT");
            expect((await launch).threadIsLive).toBe(false);
        }));
});

describe("lockForLaunch and the purge of the analysis", () => {
    let seeded = 0;

    /** An analysis with a thread, a plan, and one run of the plan in `status`. */
    async function seedAnalysis(status: "failed" | "running") {
        seeded++;
        const analysisId = `purged-${seeded}`;
        const planId = `pln-0000010${seeded}`;
        const thread = { threadId: `purged-thread-${seeded}`, userId: "user-1" };
        const sourceRunId = `purged-run-${seeded}`;
        await awaitOk(upsertAnalysis(pool, analysisId, null));
        await awaitOk(upsertPlan(pool, { analysisId, planId, plan: {} }));
        await awaitOk(threads.createThread({ ...thread, analysisId }));
        await awaitOk(insertRun(pool, { analysisId, planId, runId: sourceRunId, workflowName: "executeAnalysis" }));
        await pool.query("UPDATE cortex_runs SET status = $2 WHERE run_id = $1", [sourceRunId, status]);
        return { plan: { analysisId, planId }, thread, sourceRunId, runId: `launched-run-${seeded}` };
    }

    type Seeded = Awaited<ReturnType<typeof seedAnalysis>>;

    /** The inserts of a launch, in the order of the launch. */
    function insertLaunch(client: PoolClient, { plan, thread, sourceRunId, runId }: Seeded) {
        return insertRun(client, { ...plan, runId, workflowName: "executeAnalysis", retriedFromRunId: sourceRunId })
            .andThen(() => insertRunAgent(client, { runId, analysisId: plan.analysisId, userId: thread.userId }))
            .andThen(() => subscribeThread(client, { runId, threadId: thread.threadId, mode: "wake" }));
    }

    function startPurge(analysisId: string) {
        const workflows = { findByIdPrefix: () => okAsync([]), cancel: () => okAsync(undefined), deleteWorkflows: () => okAsync(0) };
        return awaitOk(createAnalysisPurge({ pool, workflows }).purgeAnalysis(analysisId));
    }

    async function rowsOf(table: "cortex_runs" | "cortex_plans", analysisId: string): Promise<number> {
        const { rowCount } = await pool.query(`SELECT 1 FROM ${table} WHERE analysis_id = $1`, [analysisId]);
        return rowCount ?? 0;
    }

    for (const withThread of [true, false]) {
        const kind = withThread ? "with a thread" : "with no thread";

        it(`makes a purge wait for a launch ${kind}, then removes the run of the launch`, () =>
            inTransactions(async () => {
                const own = await seedAnalysis("failed");
                await awaitOk(lockForLaunch(first, { ...own.plan, thread: withThread ? own.thread : undefined }));
                const purged = startPurge(own.plan.analysisId);
                // A launch that fails leaves the purge with no reader, and a rejection with no reader fails a different test.
                purged.catch(() => {});
                await someoneWaitsOn(pool, first);
                await awaitOk(insertLaunch(first, own));
                await first.query("COMMIT");
                await purged;
                expect(await rowsOf("cortex_runs", own.plan.analysisId)).toBe(0);
                expect(await rowsOf("cortex_plans", own.plan.analysisId)).toBe(0);
            }));

        it(`makes a launch ${kind} wait for a purge, which ends with no deadlock`, () =>
            inTransactions(async () => {
                const own = await seedAnalysis("failed");
                // `first` holds the last row that the purge deletes, thus the purge stops with each other lock held.
                await first.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1 FOR UPDATE", [own.plan.analysisId]);
                const purged = startPurge(own.plan.analysisId);
                await someoneWaitsOn(pool, first);
                const pid = await pidOf(second);
                const launch = awaitOk(lockForLaunch(second, { ...own.plan, thread: withThread ? own.thread : undefined }));
                await waitsForALock(pool, pid);
                await first.query("COMMIT");
                await purged;
                expect((await launch).threadIsLive).toBe(!withThread);
            }));
    }

    it("refuses the second running run of a plan while a purge waits, with no deadlock", () =>
        inTransactions(async () => {
            const own = await seedAnalysis("running");
            await awaitOk(lockForLaunch(first, own.plan));
            const purged = startPurge(own.plan.analysisId);
            purged.catch(() => {});
            await someoneWaitsOn(pool, first);
            const refused = (await insertLaunch(first, own))._unsafeUnwrapErr();
            expect(refused).toMatchObject({ type: "constraint_violation", constraint: "idx_cortex_runs_active_plan" });
            await first.query("ROLLBACK");
            await purged;
        }));
});
