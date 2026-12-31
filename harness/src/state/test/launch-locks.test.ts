import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { ok, okAsync, ResultAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import { awaitOk } from "../../lib/test/result-assert.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { NO_WORKFLOWS } from "../../__tests__/setup/workflow-purger.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { putRunItem } from "../../inbox/run-items.js";
import { presentAt } from "../../lib/present.js";
import type { AlsoWrite, TransactionQuerier } from "../../lib/db-result.js";
import { createThreadStore, type ThreadStore } from "../../memory/thread-store.js";
import { archiveThreadRow } from "../../memory/__fixtures__/archive-thread.js";
import { insertRunAgent } from "../agent-instances.js";
import { upsertAnalysis } from "../analyses.js";
import { lockForLaunch, upsertPlan } from "../plans.js";
import { createAnalysisPurge } from "../purge-analysis.js";
import { createReportSessionStateStore } from "../report-session-state.js";
import { subscribersOf, subscribeThread } from "../run-subscriptions.js";
import { insertRun, queryNewestPlanRun } from "../runs.js";
import { holdUntilBlocked } from "./__fixtures__/locks.js";
import { validDraftDocument } from "./__fixtures__/report-docs.js";

setDefaultTimeout(60_000);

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

/** The statements of `client`, with a lock wait of 100 ms where the code under test sets its limit, thus no test waits for 10 s. */
function impatient(client: PoolClient): TransactionQuerier {
    return {
        query: async (queryTextOrConfig, values) => {
            const result = await client.query(queryTextOrConfig, values);
            if (JSON.stringify(queryTextOrConfig).includes("lock_timeout")) await client.query("SET LOCAL lock_timeout = '100ms'");
            return result;
        },
    };
}

/** The test pool, but each transaction runs on `client`, which stays with the test. */
function poolOn(client: TransactionQuerier): Pool {
    const lent = { query: client.query.bind(client), release: () => {} };
    return new Proxy(pool, {
        get(target, prop) {
            if (prop === "connect") return () => Promise.resolve(lent);
            const value: unknown = Reflect.get(target, prop);
            if (typeof value !== "function") return value;
            const method: CallableFunction = value;
            return method.bind(target);
        },
    });
}

/** `outcome`, or a text after 2 s, thus a lock wait with no limit fails the test and does not hang it. */
function within2s<T>(outcome: Promise<T>): Promise<T | string> {
    return Promise.race([outcome, sleep(2_000, "still waits for a lock")]);
}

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
    (await upsertAnalysis(pool, "analysis-1"))._unsafeUnwrap();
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
            const refused = (await lockForLaunch(impatient(second), PLAN))._unsafeUnwrapErr();
            expect(refused).toMatchObject({ type: "query_failed", op: "plans.lockForLaunch", cause: { code: "55P03" } });
        }));
});

describe("the first plan of an analysis", () => {
    const NEW = { analysisId: "analysis-new", planId: "pln-00000300", plan: {} };

    it("fails after its limit while a purge holds the row that it made for the analysis", () =>
        inTransactions(async () => {
            await first.query(
                `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', now(), now())
                 ON CONFLICT (analysis_id) DO UPDATE SET status = cortex_analysis_state.status`,
                [NEW.analysisId],
            );
            await second.query("ROLLBACK");
            const refused = upsertPlan(poolOn(impatient(second)), NEW).match(
                () => undefined,
                (error) => error,
            );
            expect(await within2s(refused)).toMatchObject({ cause: { code: "55P03" } });
        }));

    it("takes a second write of the same plan in its transaction, on a pool whose default is REPEATABLE READ", () =>
        inTransactions(async () => {
            const plan = { ...PLAN, planId: "pln-00000301", plan: {} };
            await second.query("ROLLBACK");
            await second.query("SET default_transaction_isolation = 'repeatable read'");
            const overtaken: TransactionQuerier = {
                query: async (queryTextOrConfig, values) => {
                    const result = await second.query(queryTextOrConfig, values);
                    if (JSON.stringify(queryTextOrConfig).includes("INSERT INTO cortex_analysis_state")) await awaitOk(upsertPlan(pool, plan));
                    return result;
                },
            };
            const refused = upsertPlan(poolOn(overtaken), plan).match(
                () => undefined,
                (error) => error,
            );
            expect(await within2s(refused)).toBeUndefined();
        }));
});

describe("subscribeThread", () => {
    it("subscribes only a thread and a run of one analysis that have their rows", async () => {
        await awaitOk(upsertAnalysis(pool, "analysis-other"));
        await awaitOk(threads.createThread({ threadId: "thread-other", analysisId: "analysis-other", userId: "user-1" }));
        await awaitOk(insertRun(pool, { ...PLAN, runId: "run-own", workflowName: "executeAnalysis" }));
        const cases = [
            { name: "a run with no row", runId: "run-none", threadId: OWN.threadId },
            { name: "a thread with no row", runId: "run-own", threadId: "thread-none" },
            { name: "a thread of another analysis", runId: "run-own", threadId: "thread-other" },
        ];
        const got: { name: string; subscribed: boolean }[] = [];
        for (const { name, runId, threadId } of cases) {
            await awaitOk(subscribeThread(pool, { runId, threadId, mode: "wake" }));
            const subscribers = await awaitOk(subscribersOf(pool, runId));
            got.push({ name, subscribed: subscribers.some((subscriber) => subscriber.threadId === threadId) });
        }
        expect(got).toEqual(cases.map(({ name }) => ({ name, subscribed: false })));
    });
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

    it("says that the plan exists only when it locked a row of the plan", () =>
        inTransactions(async () => {
            expect(await awaitOk(lockForLaunch(first, LAUNCH))).toEqual({ threadIsLive: true, planExists: true });
            await first.query("COMMIT");
            await first.query("BEGIN");
            expect(await awaitOk(lockForLaunch(first, { ...LAUNCH, planId: "pln-ffffffff" }))).toEqual({ threadIsLive: true, planExists: false });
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
            const archived = archiveThreadRow(pool, OWN.threadId).finally(() => {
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
        const planId = `pln-000001${String(seeded).padStart(2, "0")}`;
        const thread = { threadId: `purged-thread-${seeded}`, userId: "user-1" };
        const sourceRunId = `purged-run-${seeded}`;
        await awaitOk(upsertAnalysis(pool, analysisId));
        await awaitOk(upsertPlan(pool, { analysisId, planId, plan: {} }));
        await awaitOk(threads.createThread({ ...thread, analysisId }));
        await awaitOk(insertRun(pool, { analysisId, planId, runId: sourceRunId, workflowName: "executeAnalysis" }));
        await pool.query("UPDATE cortex_runs SET status = $2 WHERE run_id = $1", [sourceRunId, status]);
        return { plan: { analysisId, planId }, thread, sourceRunId, runId: `launched-run-${seeded}` };
    }

    type Seeded = Awaited<ReturnType<typeof seedAnalysis>>;

    /** The inserts of a launch, in the order of the launch. A launch of a new plan is no retry. */
    function insertLaunch(client: PoolClient, { plan, thread, sourceRunId, runId }: Omit<Seeded, "sourceRunId"> & { sourceRunId?: string }) {
        return insertRun(client, { ...plan, runId, threadId: thread.threadId, workflowName: "executeAnalysis", retriedFromRunId: sourceRunId })
            .andThen(() => insertRunAgent(client, { runId, analysisId: plan.analysisId, userId: thread.userId }))
            .andThen(() => subscribeThread(client, { runId, threadId: thread.threadId, mode: "wake" }));
    }

    function purge(analysisId: string, workflows = NO_WORKFLOWS) {
        return createAnalysisPurge({ pool, workflows }).purgeAnalysis(analysisId);
    }

    /** The rows that the launch of `runId` leaves, counted for each table. */
    async function launchRows(planId: string, runId: string) {
        const { rows } = await pool.query<{ runs: number; plans: number; threads: number; subscriptions: number }>(
            `SELECT (SELECT count(*) FROM cortex_runs WHERE run_id = $2)::int AS runs,
                    (SELECT count(*) FROM cortex_plans WHERE plan_id = $1)::int AS plans,
                    (SELECT count(*) FROM cortex_analysis_threads WHERE run_id = $2 AND thread_type = 'run')::int AS threads,
                    (SELECT count(*) FROM cortex_run_subscriptions WHERE run_id = $2)::int AS subscriptions`,
            [planId, runId],
        );
        return presentAt(rows, 0, "the count row");
    }

    /** Purge again, and give the ids that the purge asked the engine to cancel and to delete. */
    async function purgeAgain(analysisId: string) {
        const cancelled: string[] = [];
        const deleted: string[] = [];
        await awaitOk(
            purge(analysisId, {
                ...NO_WORKFLOWS,
                cancel: (ids) => {
                    cancelled.push(...ids);
                    return okAsync(undefined);
                },
                deleteWorkflows: (ids) => {
                    deleted.push(...ids);
                    return okAsync(ids.length);
                },
            }),
        );
        return { cancelled, deleted };
    }

    async function rowsOf(table: "cortex_runs" | "cortex_plans", analysisId: string): Promise<number> {
        const { rowCount } = await pool.query(`SELECT 1 FROM ${table} WHERE analysis_id = $1`, [analysisId]);
        return rowCount ?? 0;
    }

    for (const withThread of [true, false]) {
        const kind = withThread ? "with a thread" : "with no thread";

        it(`makes a purge wait for a launch ${kind}, then fails it for the run of the launch`, () =>
            inTransactions(async () => {
                const own = await seedAnalysis("failed");
                await awaitOk(lockForLaunch(first, { ...own.plan, thread: withThread ? own.thread : undefined }));
                const refusal = purge(own.plan.analysisId).match(
                    () => undefined,
                    (error) => error,
                );
                await someoneWaitsOn(pool, first);
                await awaitOk(insertLaunch(first, own));
                await first.query("COMMIT");
                expect(await refusal).toMatchObject({ op: "purgeAnalysis.lateRun" });
                expect((await launchRows(own.plan.planId, own.runId)).runs).toBe(1);
                expect((await purgeAgain(own.plan.analysisId)).deleted).toContain(own.runId);
                expect(await rowsOf("cortex_runs", own.plan.analysisId)).toBe(0);
                expect(await rowsOf("cortex_plans", own.plan.analysisId)).toBe(0);
            }));

        it(`makes a launch ${kind} wait for a purge, which ends with no deadlock`, () =>
            inTransactions(async () => {
                const own = await seedAnalysis("failed");
                // `first` holds the last row that the purge deletes, in the one mode that blocks only that delete. Thus
                // the purge stops with each lock held.
                await first.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1 FOR KEY SHARE", [own.plan.analysisId]);
                const purged = awaitOk(purge(own.plan.analysisId));
                await someoneWaitsOn(pool, first);
                const pid = await pidOf(second);
                const launch = awaitOk(lockForLaunch(second, { ...own.plan, thread: withThread ? own.thread : undefined }));
                await waitsForALock(pool, pid);
                await first.query("COMMIT");
                await purged;
                expect(await launch).toEqual({ threadIsLive: !withThread, planExists: false });
            }));
    }

    it("refuses the second running run of a plan while a purge waits, with no deadlock", () =>
        inTransactions(async () => {
            const own = await seedAnalysis("running");
            await awaitOk(lockForLaunch(first, own.plan));
            const purged = awaitOk(purge(own.plan.analysisId));
            // A launch that fails leaves the purge with no reader, and a rejection with no reader fails a different test.
            purged.catch(() => {});
            await someoneWaitsOn(pool, first);
            const refused = (await insertLaunch(first, own))._unsafeUnwrapErr();
            expect(refused).toMatchObject({ type: "constraint_violation", constraint: "idx_cortex_runs_active_plan" });
            await first.query("ROLLBACK");
            await purged;
        }));

    for (const newPlan of [false, true]) {
        it(`fails for a launch of ${newPlan ? "a new plan" : "a plan that existed"} that commits after the collection of the workflows`, () =>
            inTransactions(async () => {
                const own = await seedAnalysis("failed");
                const launched = newPlan
                    ? { ...own, plan: { ...own.plan, planId: own.plan.planId.replace("pln-000", "pln-fff") }, sourceRunId: undefined }
                    : own;
                const launch = async (): Promise<void> => {
                    if (newPlan) await awaitOk(upsertPlan(pool, { ...launched.plan, plan: {} }));
                    await awaitOk(lockForLaunch(first, { ...launched.plan, thread: launched.thread }));
                    await awaitOk(insertLaunch(first, launched));
                    await first.query("COMMIT");
                };
                const refused = await purge(own.plan.analysisId, {
                    ...NO_WORKFLOWS,
                    deleteWorkflows: () => new ResultAsync(launch().then(() => ok(1))),
                });
                expect(refused._unsafeUnwrapErr()).toMatchObject({ op: "purgeAnalysis.lateRun" });
                expect(await launchRows(launched.plan.planId, own.runId)).toEqual({ runs: 1, plans: 1, threads: 1, subscriptions: 1 });

                const { cancelled, deleted } = await purgeAgain(own.plan.analysisId);
                expect(cancelled).toContain(own.runId);
                expect(deleted).toContain(own.runId);
                expect(await launchRows(launched.plan.planId, own.runId)).toEqual({ runs: 0, plans: 0, threads: 0, subscriptions: 0 });
            }));
    }

    it("makes the first launch of an analysis with no row wait for a purge, then subscribes no deleted thread", () =>
        inTransactions(async () => {
            const plan = { analysisId: "purged-new", planId: "pln-00000200" };
            const thread = { threadId: "purged-new-thread", userId: "user-1" };
            const runId = "first-run";
            await awaitOk(threads.createThread({ ...thread, analysisId: plan.analysisId }));
            // `first` holds the row of the thread, thus the purge stops at the delete of the threads: after its read of
            // the runs, and before its delete of the runs.
            await first.query("SELECT 1 FROM cortex_analysis_threads WHERE thread_id = $1 FOR KEY SHARE", [thread.threadId]);
            const purged = awaitOk(purge(plan.analysisId));
            purged.catch(() => {});
            await someoneWaitsOn(pool, first);
            // `second` is the connection of the launch. The plan commits on its own, before the transaction of the launch.
            await second.query("ROLLBACK");
            const pid = await pidOf(second);
            const launch = (async (): Promise<void> => {
                await awaitOk(upsertPlan(poolOn(second), { ...plan, plan: {} }));
                await second.query("BEGIN");
                await awaitOk(lockForLaunch(second, plan));
                await awaitOk(insertLaunch(second, { plan, thread, runId }));
                await second.query("COMMIT");
            })();
            const launchWaited = await Promise.race([launch.then(() => false), waitsForALock(pool, pid).then(() => true)]);
            await first.query("COMMIT");
            await purged;
            await launch;
            const launched = await launchRows(plan.planId, runId);
            expect(launchWaited).toBe(true);
            const { rows } = await pool.query(
                `SELECT (SELECT count(*) FROM cortex_analysis_threads t
                          WHERE t.analysis_id = $1 AND t.run_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cortex_runs r WHERE r.run_id = t.run_id))::int AS threads,
                        (SELECT count(*) FROM cortex_run_subscriptions s
                          WHERE s.thread_id = $2 AND NOT EXISTS (SELECT 1 FROM cortex_runs r WHERE r.run_id = s.run_id))::int AS subscriptions`,
                [plan.analysisId, thread.threadId],
            );
            expect(rows[0]).toEqual({ threads: 0, subscriptions: 0 });

            await awaitOk(putRunItem(pool, defaultKindRegistry(), { runId, kind: "run.failed", payload: { runId, error: "boom" } }));
            await purgeAgain(plan.analysisId);
            const { rows: named } = await pool.query<{ subscriptions: number; items: number; ids: number }>(
                `SELECT (SELECT count(*) FROM cortex_run_subscriptions WHERE thread_id = $1)::int AS subscriptions,
                        (SELECT count(*) FROM cortex_inbox_items WHERE thread_id = $1)::int AS items,
                        (SELECT count(*) FROM cortex_inbox_item_ids WHERE thread_id = $1)::int AS ids`,
                [thread.threadId],
            );
            expect({ launched, named: named[0] }).toEqual({
                launched: { runs: 1, plans: 1, threads: 1, subscriptions: 0 },
                named: { subscriptions: 0, items: 0, ids: 0 },
            });
        }));

    it("leaves no row of an analysis that it does not know", async () => {
        expect(await awaitOk(purge("purged-unknown"))).toEqual({ threads: 0, messages: 0, workflows: 0 });
        expect((await pool.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1", ["purged-unknown"])).rowCount).toBe(0);
    });

    it("limits the first lock wait of a purge, and the time with no statement from that lock, in its transaction", () =>
        inTransactions(async () => {
            const own = await seedAnalysis("failed");
            await first.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1 FOR SHARE", [own.plan.analysisId]);
            await second.query("ROLLBACK");
            const limited = impatient(second);
            let idle: unknown;
            const beforeTheLock: TransactionQuerier = {
                query: async (queryTextOrConfig, values) => {
                    if (JSON.stringify(queryTextOrConfig).includes("INSERT INTO cortex_analysis_state"))
                        idle = (await second.query("SHOW idle_in_transaction_session_timeout")).rows[0];
                    return limited.query(queryTextOrConfig, values);
                },
            };
            const refused = createAnalysisPurge({ pool: poolOn(beforeTheLock), workflows: NO_WORKFLOWS })
                .purgeAnalysis(own.plan.analysisId)
                .match(
                    () => undefined,
                    (error) => error,
                );
            expect(await within2s(refused)).toMatchObject({ type: "query_failed", op: "purgeAnalysis.analysisLock", cause: { code: "55P03" } });
            expect(idle).toEqual({ idle_in_transaction_session_timeout: "30s" });
        }));

    it("fails for a launch that commits while it waits, on a pool whose default is REPEATABLE READ", () =>
        inTransactions(async () => {
            const own = await seedAnalysis("failed");
            await awaitOk(lockForLaunch(first, { ...own.plan, thread: own.thread }));
            await second.query("ROLLBACK");
            await second.query("SET default_transaction_isolation = 'repeatable read'");
            const refusal = createAnalysisPurge({ pool: poolOn(second), workflows: NO_WORKFLOWS })
                .purgeAnalysis(own.plan.analysisId)
                .match(
                    () => undefined,
                    (error) => error,
                );
            await someoneWaitsOn(pool, first);
            await awaitOk(insertLaunch(first, own));
            await first.query("COMMIT");
            expect(await within2s(refusal)).toMatchObject({ op: "purgeAnalysis.lateRun" });
        }));

    it("ends with no deadlock beside a report write of the analysis", () =>
        inTransactions(async () => {
            const own = await seedAnalysis("failed");
            const { analysisId } = own.plan;
            const reportThread = `report-${analysisId}`;
            await pool.query("INSERT INTO cortex_report_session_state (thread_id, analysis_id) VALUES ($1, $2)", [reportThread, analysisId]);
            await first.query("SELECT 1 FROM cortex_report_session_state WHERE thread_id = $1 FOR UPDATE", [reportThread]);
            const purged = awaitOk(purge(analysisId));
            purged.catch(() => {});
            await someoneWaitsOn(pool, first);
            // The foreign key of the version takes `FOR KEY SHARE` on the row of the analysis.
            await first.query("INSERT INTO cortex_report_versions (version_id, analysis_id, thread_id, document, snapshot) VALUES ($1, $2, $1, '{}', '{}')", [
                reportThread,
                analysisId,
            ]);
            await first.query("COMMIT");
            await purged;
            expect((await pool.query("SELECT 1 FROM cortex_report_versions WHERE analysis_id = $1", [analysisId])).rowCount).toBe(0);
        }));

    /** Land the first edit of a report session. `also` runs in the open transaction of the edit. */
    async function edit(threadId: string, also?: AlsoWrite): Promise<void> {
        const call = { key: "turn-1:c1", result: { title: validDraftDocument.title }, also };
        const landed = createReportSessionStateStore({ pool }).persistDocument({ threadId, document: validDraftDocument, expected: null, call });
        expect(await awaitOk(landed)).toBe("persisted");
    }

    async function leftOfReport(analysisId: string) {
        const { rows } = await pool.query<{ sessions: number; results: number }>(
            `SELECT (SELECT count(*) FROM cortex_report_session_state WHERE analysis_id = $1)::int AS sessions,
                    (SELECT count(*) FROM cortex_authoring_results WHERE analysis_id = $1)::int AS results`,
            [analysisId],
        );
        return rows[0];
    }

    it("leaves no stored result of an edit that is open when the purge starts", async () => {
        const { analysisId } = (await seedAnalysis("failed")).plan;
        const threadId = `report-${analysisId}`;
        await pool.query("INSERT INTO cortex_report_session_state (thread_id, analysis_id) VALUES ($1, $2)", [threadId, analysisId]);
        const purged: Promise<unknown>[] = [];
        await edit(threadId, (client) => holdUntilBlocked(pool, client, () => purged.push(awaitOk(purge(analysisId)))));
        await Promise.all(purged);
        expect(purged).toHaveLength(1);
        expect(await leftOfReport(analysisId)).toEqual({ sessions: 0, results: 0 });
    });

    it("leaves no stored result of a session whose row commits after the purge deleted the sessions", () =>
        inTransactions(async () => {
            const { analysisId } = (await seedAnalysis("failed")).plan;
            const threadId = `report-${analysisId}`;
            await second.query("INSERT INTO cortex_report_session_state (thread_id, analysis_id) VALUES ($1, $2)", [threadId, analysisId]);
            // The one mode that blocks only the delete of the row of the analysis, thus the purge goes past the sessions and stops there.
            await first.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1 FOR KEY SHARE", [analysisId]);
            const purged = awaitOk(purge(analysisId));
            purged.catch(() => {});
            await someoneWaitsOn(pool, second);
            await second.query("COMMIT");
            await someoneWaitsOn(pool, first);
            await edit(threadId);
            await first.query("COMMIT");
            await purged;
            expect(await leftOfReport(analysisId)).toEqual({ sessions: 0, results: 0 });
        }));

    /** `client`, whose `COMMIT` waits until `start` made a different backend wait for its transaction. */
    function openUntilBlocked(client: PoolClient, start: () => void): TransactionQuerier {
        return {
            query: async (queryTextOrConfig, values) => {
                if (queryTextOrConfig === "COMMIT") await awaitOk(holdUntilBlocked(pool, client, start));
                return client.query(queryTextOrConfig, values);
            },
        };
    }

    it("leaves no claim of a script that is open when the purge starts", () =>
        inTransactions(async () => {
            const { analysisId } = (await seedAnalysis("failed")).plan;
            const threadId = `report-${analysisId}`;
            await pool.query("INSERT INTO cortex_report_session_state (thread_id, analysis_id) VALUES ($1, $2)", [threadId, analysisId]);
            await first.query("ROLLBACK");
            const purged: Promise<unknown>[] = [];
            const open = openUntilBlocked(first, () => purged.push(awaitOk(purge(analysisId))));
            expect(await awaitOk(createReportSessionStateStore({ pool: poolOn(open) }).claimScript(threadId, "turn-1:c1", "run-1"))).toEqual([]);
            await Promise.all(purged);
            expect(purged).toHaveLength(1);
            expect(await leftOfReport(analysisId)).toEqual({ sessions: 0, results: 0 });
        }));

    it("leaves no claim of a script that starts while the purge is open", () =>
        inTransactions(async () => {
            const { analysisId } = (await seedAnalysis("failed")).plan;
            const threadId = `report-${analysisId}`;
            await pool.query("INSERT INTO cortex_report_session_state (thread_id, analysis_id) VALUES ($1, $2)", [threadId, analysisId]);
            await first.query("ROLLBACK");
            const claims: Promise<readonly string[]>[] = [];
            const open = openUntilBlocked(first, () =>
                claims.push(awaitOk(createReportSessionStateStore({ pool }).claimScript(threadId, "turn-1:c1", "run-1"))),
            );
            await awaitOk(createAnalysisPurge({ pool: poolOn(open), workflows: NO_WORKFLOWS }).purgeAnalysis(analysisId));
            expect(await Promise.all(claims)).toEqual([[]]);
            expect(await leftOfReport(analysisId)).toEqual({ sessions: 0, results: 0 });
        }));
});
