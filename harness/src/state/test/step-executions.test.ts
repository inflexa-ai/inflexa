import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { withTransaction, type TransactionQuerier } from "../../lib/db-result.js";
import type { AnsweredBy } from "../../provenance/answered-by.js";
import { initCortexState } from "../init.js";
import type { Querier } from "../db.js";
import { insertRun, lockRun, queryRun, updateRunStatus } from "../runs.js";
import {
    countStepsByRuns,
    endOpenSteps,
    endOpenStepsOfRun,
    insertStepExecution,
    queryFilesNotStored,
    queryReusedStepRuns,
    queryStepModels,
    queryStepsByRun,
    recordStepModels,
    seedStepExecutions,
    updateStepExecution,
    type FileNotStored,
    type SeedStepExecutionRow,
} from "../step-executions.js";
import type { LoopStep, LoopToolCall } from "../../loop/run-loop.js";
import { blockerOf, createStepReportTool } from "../../tools/sandbox/report-blocker.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { begin, blockedBehind } from "./__fixtures__/locks.js";
import { databaseAt, migrateTo } from "./migration-replay.js";

/** Make the row of a run that is `running`, when it has none. A step row needs it. */
async function startRun(pool: Pool, runId: string, analysisId = "analysis-1"): Promise<void> {
    if ((await queryRun(pool, runId))._unsafeUnwrap() !== null) return;
    (await insertRun(pool, { runId, analysisId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
}

/** Seed the rows of steps, each one in a run that has its row. */
async function seedSteps(pool: Pool, rows: readonly SeedStepExecutionRow[]): Promise<void> {
    for (const { runId, analysisId } of rows) await startRun(pool, runId, analysisId);
    (await seedStepExecutions(pool, rows))._unsafeUnwrap();
}

async function seedRunning(pool: Pool, runId: string, stepId: string): Promise<void> {
    await startRun(pool, runId);
    (
        await insertStepExecution(pool, {
            runId,
            stepId,
            analysisId: "analysis-1",
            wave: 0,
            agentId: "analyst",
        })
    )._unsafeUnwrap();
}

async function readStep(pool: Pool, runId: string, stepId: string) {
    const rows = (await queryStepsByRun(pool, runId))._unsafeUnwrap();
    return rows.find((r) => r.stepId === stepId);
}

describe("step-executions: blocked status", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_blocked");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    it("round-trips a blocked status + blocked_reason", async () => {
        await seedRunning(pool, "run-blocked", "step-1");
        (
            await updateStepExecution(pool, "run-blocked", "step-1", {
                status: "blocked",
                durationMs: 1234,
                error: "required input file missing",
                blockedReason: "required input file missing",
                attempts: 1,
                lastErrorClass: "blocked",
                finishReason: "end_turn",
                hitMaxSteps: false,
            })
        )._unsafeUnwrap();

        const row = await readStep(pool, "run-blocked", "step-1");
        expect(row?.status).toBe("blocked");
        expect(row?.blockedReason).toBe("required input file missing");
        expect(row?.error).toBe("required input file missing");
        expect(row?.finishReason).toBe("end_turn");
        expect(row?.durationMs).toBe(1234);
        expect(row?.completedAt).not.toBeNull();
    });

    it("leaves blocked_reason null for non-blocked terminal statuses", async () => {
        await seedRunning(pool, "run-completed", "step-1");
        (
            await updateStepExecution(pool, "run-completed", "step-1", {
                status: "completed",
                durationMs: 10,
                finishReason: "end_turn",
                hitMaxSteps: false,
            })
        )._unsafeUnwrap();

        const row = await readStep(pool, "run-completed", "step-1");
        expect(row?.status).toBe("completed");
        expect(row?.blockedReason).toBeNull();
    });
});

describe("step-executions: pending seeding", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_seed");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    function seedRows(runId: string, stepIds: string[], wave = 0) {
        return stepIds.map((stepId) => ({ runId, stepId, analysisId: "analysis-1", wave, agentId: "analyst" }));
    }

    it("seeds pending rows with null started_at", async () => {
        await seedSteps(pool, seedRows("run-seed", ["s1", "s2", "s3"]));

        const rows = (await queryStepsByRun(pool, "run-seed"))._unsafeUnwrap();
        expect(rows).toHaveLength(3);
        for (const row of rows) {
            expect(row.status).toBe("pending");
            expect(row.startedAt).toBeNull();
            expect(row.completedAt).toBeNull();
        }
    });

    it("replay never regresses an advanced row (DO NOTHING)", async () => {
        await seedSteps(pool, seedRows("run-replay", ["s1", "s2"]));
        await seedRunning(pool, "run-replay", "s1");
        (await updateStepExecution(pool, "run-replay", "s1", { status: "completed", durationMs: 5 }))._unsafeUnwrap();

        // The recovered parent replays the seed — including a step it now also knows about (s3).
        await seedSteps(pool, seedRows("run-replay", ["s1", "s2", "s3"]));

        expect((await readStep(pool, "run-replay", "s1"))?.status).toBe("completed");
        expect((await readStep(pool, "run-replay", "s2"))?.status).toBe("pending");
        expect((await readStep(pool, "run-replay", "s3"))?.status).toBe("pending");
    });

    it("mark-running flips a seeded pending row", async () => {
        await seedSteps(pool, seedRows("run-flip", ["s1"]));
        await seedRunning(pool, "run-flip", "s1");

        const row = await readStep(pool, "run-flip", "s1");
        expect(row?.status).toBe("running");
        expect(row?.startedAt).not.toBeNull();
    });

    it("orders by wave, started_at NULLS LAST, step_id", async () => {
        // Wave 0: one running row; wave 0 pending siblings; wave 1 pending.
        await seedSteps(pool, [...seedRows("run-order", ["s3", "s2"], 0), ...seedRows("run-order", ["s9"], 1)]);
        await seedRunning(pool, "run-order", "s5");

        const ids = (await queryStepsByRun(pool, "run-order"))._unsafeUnwrap().map((r) => r.stepId);
        expect(ids).toEqual(["s5", "s2", "s3", "s9"]);
    });

    it("seeds a reused row completed with the run that ran it, and each other row pending with no such run", async () => {
        (await insertRun(pool, { runId: "run-source", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const rows = [
            { runId: "run-reuse", stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst", reusedFromRunId: "run-source" },
            ...seedRows("run-reuse", ["s2"], 0),
            ...seedRows("run-reuse", ["s3"], 1),
        ];
        await seedSteps(pool, rows);

        const read = (await queryStepsByRun(pool, "run-reuse"))._unsafeUnwrap();
        expect(read.map((r) => [r.stepId, r.status, r.reusedFromRunId])).toEqual([
            ["s1", "completed", "run-source"],
            ["s2", "pending", null],
            ["s3", "pending", null],
        ]);
    });

    it("changes nothing when the same mixed seed runs again", async () => {
        (await insertRun(pool, { runId: "run-source-2", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const rows = [
            { runId: "run-reuse-2", stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst", reusedFromRunId: "run-source-2" },
            ...seedRows("run-reuse-2", ["s2"], 0),
        ];
        await seedSteps(pool, rows);
        await seedRunning(pool, "run-reuse-2", "s2");
        const before = (await queryStepsByRun(pool, "run-reuse-2"))._unsafeUnwrap();
        expect(before.map((r) => [r.stepId, r.status, r.reusedFromRunId])).toEqual([
            ["s2", "running", null],
            ["s1", "completed", "run-source-2"],
        ]);

        await seedSteps(pool, rows);

        expect((await queryStepsByRun(pool, "run-reuse-2"))._unsafeUnwrap()).toEqual(before);
    });

    it("gives the run that ran each reused step of a run, and no fresh step", async () => {
        (await insertRun(pool, { runId: "run-source-3", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const rows = [
            { runId: "run-reuse-3", stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst", reusedFromRunId: "run-source-3" },
            ...seedRows("run-reuse-3", ["s2"], 0),
        ];
        await seedSteps(pool, rows);

        expect((await queryReusedStepRuns(pool, "run-reuse-3"))._unsafeUnwrap()).toEqual({ s1: "run-source-3" });
    });

    it("keeps a step id such as __proto__ as an own key", async () => {
        (await insertRun(pool, { runId: "run-source-4", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const row = { runId: "run-reuse-4", stepId: "__proto__", analysisId: "analysis-1", wave: 0, agentId: "analyst", reusedFromRunId: "run-source-4" };
        await seedSteps(pool, [row]);

        const reused = (await queryReusedStepRuns(pool, "run-reuse-4"))._unsafeUnwrap();
        expect(Object.hasOwn(reused, "__proto__")).toBe(true);
        expect(Object.hasOwn(reused, "toString")).toBe(false);
    });

    it("gives an empty record for a run with no reused step", async () => {
        await seedSteps(pool, seedRows("run-fresh", ["s1", "s2"]));

        expect((await queryReusedStepRuns(pool, "run-fresh"))._unsafeUnwrap()).toEqual({});
        expect((await queryReusedStepRuns(pool, "run-unknown"))._unsafeUnwrap()).toEqual({});
    });

    it("no-ops on an empty seed", async () => {
        await seedSteps(pool, []);
        const rows = (await queryStepsByRun(pool, "run-empty"))._unsafeUnwrap();
        expect(rows).toHaveLength(0);
    });

    it("the run-phase synthesis row orders last and survives a replayed seed", async () => {
        // The parent seeds the reserved `synthesis` row with the DAG (wave after
        // every DAG level) and later advances it through the mark-running upsert;
        // the DO NOTHING seed contract must hold for it exactly as for DAG rows.
        const synthesisRow = { runId: "run-synth", stepId: "synthesis", analysisId: "analysis-1", wave: 1, agentId: "run-synthesizer" };
        await seedSteps(pool, [...seedRows("run-synth", ["s1", "s2"], 0), synthesisRow]);
        (
            await insertStepExecution(pool, {
                runId: "run-synth",
                stepId: "synthesis",
                analysisId: "analysis-1",
                wave: 1,
                agentId: "run-synthesizer",
                childWorkflowId: null,
            })
        )._unsafeUnwrap();

        await seedSteps(pool, [...seedRows("run-synth", ["s1", "s2"], 0), synthesisRow]);

        const rows = (await queryStepsByRun(pool, "run-synth"))._unsafeUnwrap();
        expect(rows.map((r) => r.stepId)).toEqual(["s1", "s2", "synthesis"]);
        const synth = rows.find((r) => r.stepId === "synthesis");
        expect(synth?.status).toBe("running");
        expect(synth?.agentId).toBe("run-synthesizer");
        expect(synth?.startedAt).not.toBeNull();
    });
});

describe("step-executions: step counts of a list of runs", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_counts");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    it("counts the completed, the running, and each row of each run of the list, in one entry for each run with a row", async () => {
        const rows = ["s1", "s2", "s3", "s4", "synthesis"].map((stepId) => ({
            runId: "r1",
            stepId,
            analysisId: "a1",
            wave: 0,
            agentId: "analyst",
        }));
        await seedSteps(pool, rows);
        for (const stepId of ["s1", "s2", "s3"]) {
            (await insertStepExecution(pool, { runId: "r1", stepId, analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
        }
        for (const stepId of ["s1", "s2"]) (await updateStepExecution(pool, "r1", stepId, { status: "completed" }))._unsafeUnwrap();
        await startRun(pool, "r9", "a9");
        (await insertStepExecution(pool, { runId: "r9", stepId: "s1", analysisId: "a9", wave: 0, agentId: "analyst" }))._unsafeUnwrap();

        const counts = (await countStepsByRuns(pool, "a1", ["r1", "r2", "r9"]))._unsafeUnwrap();
        expect(counts).toEqual([{ runId: "r1", doneSteps: 2, runningSteps: 1, totalSteps: 5 }]);
    });

    it("gives no entry for an empty list", async () => {
        expect((await countStepsByRuns(pool, "a1", []))._unsafeUnwrap()).toEqual([]);
    });
});

describe("step-executions: the end of the open steps of a run", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_end_open");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    async function seedPending(runId: string, ...stepIds: string[]): Promise<void> {
        await seedSteps(
            pool,
            stepIds.map((stepId) => ({ runId, stepId, analysisId: "analysis-1", wave: 0, agentId: "analyst" })),
        );
    }

    const cancel = (runId: string, on: Querier = pool) => endOpenSteps(on, runId, { reason: "external_cancel" });

    it("cancels a running step, skips a pending one, gives the two, and changes no other row", async () => {
        await seedPending("run-cut", "pending-step");
        await seedRunning(pool, "run-cut", "running-step");
        await seedRunning(pool, "run-cut", "completed-step");
        (await updateStepExecution(pool, "run-cut", "completed-step", { status: "completed", durationMs: 7 }))._unsafeUnwrap();
        await seedRunning(pool, "run-other", "other-step");
        const completedBefore = await readStep(pool, "run-cut", "completed-step");
        const otherBefore = await readStep(pool, "run-other", "other-step");

        const ended = (await cancel("run-cut"))._unsafeUnwrap();

        expect(ended).toHaveLength(2);
        expect(ended).toContainEqual({ stepId: "pending-step", agentId: "analyst", status: "skipped" });
        expect(ended).toContainEqual({ stepId: "running-step", agentId: "analyst", status: "canceled" });
        const cut = await readStep(pool, "run-cut", "running-step");
        expect(cut).toMatchObject({ status: "canceled", error: "external_cancel" });
        expect(cut?.completedAt).not.toBeNull();
        expect(cut?.durationMs).toBeGreaterThanOrEqual(0);
        const skipped = await readStep(pool, "run-cut", "pending-step");
        expect(skipped).toMatchObject({ status: "skipped", error: null, startedAt: null, durationMs: null });
        expect(skipped?.completedAt).not.toBeNull();
        expect(await readStep(pool, "run-cut", "completed-step")).toEqual(completedBefore);
        expect(await readStep(pool, "run-other", "other-step")).toEqual(otherBefore);
    });

    it("fails a running step that the caller names, and no pending one", async () => {
        await seedPending("run-self", "never");
        await seedRunning(pool, "run-self", "a");
        await seedRunning(pool, "run-self", "b");

        (await endOpenSteps(pool, "run-self", { reason: "the step has no end", failed: ["a", "never", "absent"] }))._unsafeUnwrap();

        const rows = (await queryStepsByRun(pool, "run-self"))._unsafeUnwrap();
        expect(Object.fromEntries(rows.map((row) => [row.stepId, [row.status, row.error]]))).toEqual({
            a: ["failed", "the step has no end"],
            b: ["canceled", "the step has no end"],
            never: ["skipped", null],
        });
    });

    it("gives no step for a run with no open step, and changes no reused row", async () => {
        (await insertRun(pool, { runId: "run-first", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const reused = { runId: "run-closed", stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst", reusedFromRunId: "run-first" };
        await seedSteps(pool, [reused]);
        await seedPending("run-closed", "s2");
        (await cancel("run-closed"))._unsafeUnwrap();
        const before = (await queryStepsByRun(pool, "run-closed"))._unsafeUnwrap();

        expect((await cancel("run-closed"))._unsafeUnwrap()).toEqual([]);
        expect((await cancel("run-absent"))._unsafeUnwrap()).toEqual([]);

        expect((await queryStepsByRun(pool, "run-closed"))._unsafeUnwrap()).toEqual(before);
        expect(before.map((row) => [row.stepId, row.status, row.completedAt === null])).toEqual([
            ["s1", "completed", true],
            ["s2", "skipped", false],
        ]);
    });

    it("computes the duration from started_at and leaves it null without started_at", async () => {
        await seedRunning(pool, "run-timing", "timed");
        await seedRunning(pool, "run-timing", "untimed");
        await pool.query({
            text: "UPDATE cortex_step_executions SET started_at = $2 WHERE run_id = $1 AND step_id = 'timed'",
            values: ["run-timing", new Date(Date.now() - 60_000).toISOString()],
        });
        await pool.query({ text: "UPDATE cortex_step_executions SET started_at = NULL WHERE run_id = $1 AND step_id = 'untimed'", values: ["run-timing"] });

        (await cancel("run-timing"))._unsafeUnwrap();

        const timed = await readStep(pool, "run-timing", "timed");
        expect(timed?.status).toBe("canceled");
        expect(timed?.durationMs).toBe(Date.parse(timed?.completedAt ?? "") - Date.parse(timed?.startedAt ?? ""));
        expect(timed?.durationMs).toBeGreaterThanOrEqual(59_000);
        expect(timed?.durationMs).toBeLessThan(120_000);
        const untimed = await readStep(pool, "run-timing", "untimed");
        expect(untimed?.status).toBe("canceled");
        expect(untimed?.durationMs).toBeNull();
    });

    it("locks the rows in the order of their ids, thus two writers of one run cannot deadlock", async () => {
        // The order of the rows in the table is the opposite one.
        await seedPending("run-locks", "b");
        await seedPending("run-locks", "a");
        const { client, pid } = await begin(pool);
        try {
            await client.query("SELECT 1 FROM cortex_step_executions WHERE run_id = 'run-locks' AND step_id = 'a' FOR UPDATE");
            const waiting = cancel("run-locks");
            await blockedBehind(pool, pid, 1);

            const later = await pool.query("SELECT 1 FROM cortex_step_executions WHERE run_id = 'run-locks' AND step_id = 'b' FOR UPDATE SKIP LOCKED");
            expect(later.rowCount).toBe(1);

            await client.query("COMMIT");
            expect((await waiting)._unsafeUnwrap()).toHaveLength(2);
        } finally {
            client.release(true);
        }
    });
});

describe("step-executions: a step row ends one time", () => {
    const STEP = { stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst" };

    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_one_end");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    async function seed(runId: string): Promise<void> {
        await seedSteps(pool, [{ runId, ...STEP }]);
    }

    const start = (runId: string, on: Querier = pool) => insertStepExecution(on, { runId, ...STEP });
    const complete = (runId: string, on: Querier = pool) => updateStepExecution(on, runId, "s1", { status: "completed", durationMs: 7 });
    const cancel = (runId: string, on: Querier = pool) => endOpenSteps(on, runId, { reason: "external_cancel" });

    /** `held` writes in a transaction that commits only when `waiting` waits for its lock. */
    async function inOrder<T>(runId: string, held: (client: Querier) => Promise<unknown>, waiting: () => PromiseLike<T>): Promise<T> {
        const { client, pid } = await begin(pool);
        try {
            await client.query("SELECT 1 FROM cortex_step_executions WHERE run_id = $1 FOR UPDATE", [runId]);
            const second = waiting();
            await blockedBehind(pool, pid, 1);
            // The times of the rows have the resolution of a millisecond.
            await Bun.sleep(5);
            await held(client);
            await client.query("COMMIT");
            return await second;
        } finally {
            client.release(true);
        }
    }

    it("says that a write changed the row, and that a write of an absent row did not", async () => {
        await seedRunning(pool, "run-says", "s1");

        expect((await updateStepExecution(pool, "run-says", "s1", { status: "running", attempts: 2 }))._unsafeUnwrap()).toBe(true);
        expect((await complete("run-says"))._unsafeUnwrap()).toBe(true);
        expect((await complete("run-absent"))._unsafeUnwrap()).toBe(false);
    });

    it("keeps the canceled row when the last write of the step comes after the cancel", async () => {
        await seedRunning(pool, "run-late-end", "s1");
        (await cancel("run-late-end"))._unsafeUnwrap();
        const canceled = await readStep(pool, "run-late-end", "s1");

        const changed = (await complete("run-late-end"))._unsafeUnwrap();

        expect(await readStep(pool, "run-late-end", "s1")).toEqual(canceled);
        expect(canceled).toMatchObject({ status: "canceled", error: "external_cancel" });
        expect(changed).toBe(false);
    });

    it("keeps the skipped row when the first write of the step comes after the cancel", async () => {
        await seed("run-late-start");
        (await cancel("run-late-start"))._unsafeUnwrap();
        const skipped = await readStep(pool, "run-late-start", "s1");

        (await start("run-late-start"))._unsafeUnwrap();

        expect(await readStep(pool, "run-late-start", "s1")).toEqual(skipped);
        expect(skipped).toMatchObject({ status: "skipped", startedAt: null });
    });

    it("keeps the first end of the step when the same step writes a second one", async () => {
        await seedRunning(pool, "run-two-ends", "s1");
        (await complete("run-two-ends"))._unsafeUnwrap();
        const completed = await readStep(pool, "run-two-ends", "s1");

        expect((await updateStepExecution(pool, "run-two-ends", "s1", { status: "failed", error: "late" }))._unsafeUnwrap()).toBe(false);

        expect(await readStep(pool, "run-two-ends", "s1")).toEqual(completed);
    });

    it("starts a step with no end again, with the values of the new start", async () => {
        await seedRunning(pool, "run-restart", "s1");
        (await updateStepExecution(pool, "run-restart", "s1", { status: "running", attempts: 3, lastErrorClass: "timeout" }))._unsafeUnwrap();

        (await insertStepExecution(pool, { runId: "run-restart", ...STEP, wave: 2, agentId: "modeler", childWorkflowId: "wf-2" }))._unsafeUnwrap();

        expect(await readStep(pool, "run-restart", "s1")).toMatchObject({
            status: "running",
            wave: 2,
            agentId: "modeler",
            childWorkflowId: "wf-2",
            attempts: 1,
            lastErrorClass: null,
            completedAt: null,
            durationMs: null,
            error: null,
        });
    });

    describe("when a cancel and a write of the step come at the same time", () => {
        it("cancels the step whose start came first, at a time after that start", async () => {
            await seed("run-start-cancel");

            const ended = await inOrder(
                "run-start-cancel",
                async (client) => (await start("run-start-cancel", client))._unsafeUnwrap(),
                () => cancel("run-start-cancel"),
            );

            expect(ended._unsafeUnwrap()).toEqual([{ stepId: "s1", agentId: "analyst", status: "canceled" }]);
            const row = await readStep(pool, "run-start-cancel", "s1");
            expect(row).toMatchObject({ status: "canceled", error: "external_cancel" });
            expect(row?.durationMs).toBeGreaterThanOrEqual(0);
            expect(Date.parse(row?.completedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(row?.startedAt ?? ""));
        });

        it("skips the step when the cancel comes before its start", async () => {
            await seed("run-cancel-start");

            const started = await inOrder(
                "run-cancel-start",
                async (client) => (await cancel("run-cancel-start", client))._unsafeUnwrap(),
                () => start("run-cancel-start"),
            );

            expect(started.isOk()).toBe(true);
            expect(await readStep(pool, "run-cancel-start", "s1")).toMatchObject({ status: "skipped", startedAt: null, error: null });
        });

        it("ends no step whose last write came first", async () => {
            await seedRunning(pool, "run-end-cancel", "s1");

            const ended = await inOrder(
                "run-end-cancel",
                async (client) => (await complete("run-end-cancel", client))._unsafeUnwrap(),
                () => cancel("run-end-cancel"),
            );

            expect(ended._unsafeUnwrap()).toEqual([]);
            expect(await readStep(pool, "run-end-cancel", "s1")).toMatchObject({ status: "completed", durationMs: 7, error: null });
        });

        it("refuses the last write when the cancel comes first", async () => {
            await seedRunning(pool, "run-cancel-end", "s1");

            const changed = await inOrder(
                "run-cancel-end",
                async (client) => (await cancel("run-cancel-end", client))._unsafeUnwrap(),
                () => complete("run-cancel-end"),
            );

            expect(await readStep(pool, "run-cancel-end", "s1")).toMatchObject({ status: "canceled", error: "external_cancel" });
            expect(changed._unsafeUnwrap()).toBe(false);
        });
    });
});

describe("step-executions: an ended run takes no step", () => {
    const ANALYSIS = "analysis-1";
    const COORDINATES = { analysisId: ANALYSIS, wave: 0, agentId: "analyst" };

    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_ended_run");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    /** The end of a run, as the canceler writes it: the lock of the run, its row, and then its steps. */
    const end = (runId: string, on: TransactionQuerier) =>
        lockRun(on, { runId, analysisId: ANALYSIS })
            .andThen(() => updateRunStatus(on, runId, "canceled", "external_cancel"))
            .andThen(() => endOpenSteps(on, runId, { reason: "external_cancel" }));

    const seedOf = (runId: string, on: Querier) =>
        seedStepExecutions(on, [
            { runId, stepId: "s1", ...COORDINATES },
            { runId, stepId: "s2", ...COORDINATES },
        ]);
    const startOf = (runId: string, on: Querier) => insertStepExecution(on, { runId, stepId: "s1", ...COORDINATES });

    const statuses = async (runId: string): Promise<[string, string][]> =>
        (await queryStepsByRun(pool, runId))._unsafeUnwrap().map((row) => [row.stepId, row.status]);

    /** `held` writes and keeps its transaction open until `waiting` waits for it. */
    async function inOrder<T>(held: (client: TransactionQuerier) => ResultAsync<unknown, unknown>, waiting: () => PromiseLike<T>): Promise<T> {
        const { client, pid } = await begin(pool);
        try {
            (await held(client))._unsafeUnwrap();
            const second = waiting();
            await blockedBehind(pool, pid, 1);
            await client.query("COMMIT");
            return await second;
        } finally {
            client.release(true);
        }
    }

    const cases = [
        {
            name: "the seed",
            write: seedOf,
            ended: [
                ["s1", "skipped"],
                ["s2", "skipped"],
            ],
        },
        { name: "the start of a step", write: startOf, ended: [["s1", "canceled"]] },
    ] as const;

    for (const { name, write, ended } of cases) {
        it(`ends the rows of ${name} when the end of the run waits for it`, async () => {
            const runId = `first: ${name}`;
            await startRun(pool, runId);

            const steps = await inOrder(
                (client) => write(runId, client),
                () => withTransaction(pool, "test.end", (client) => end(runId, client)),
            );

            expect(steps._unsafeUnwrap()).toHaveLength(ended.length);
            expect(await statuses(runId)).toEqual(ended.map(([stepId, status]) => [stepId, status]));
        });

        it(`writes no row when ${name} waits for the end of the run`, async () => {
            const runId = `second: ${name}`;
            await startRun(pool, runId);

            const written = await inOrder(
                (client) => end(runId, client),
                () => write(runId, pool),
            );

            expect(await statuses(runId)).toEqual([]);
            expect(written.isOk()).toBe(true);
        });

        it(`writes no row when ${name} waits for the end of the run in a transaction of REPEATABLE READ`, async () => {
            const runId = `repeatable: ${name}`;
            await startRun(pool, runId);
            const { client } = await begin(pool, "BEGIN ISOLATION LEVEL REPEATABLE READ");
            try {
                const refused = await inOrder(
                    (holder) => end(runId, holder),
                    () => write(runId, client),
                );
                await client.query("ROLLBACK");

                expect(await statuses(runId)).toEqual([]);
                expect(refused._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", cause: { code: "40001" } });
            } finally {
                client.release(true);
            }
        });

        it(`writes the rows of ${name} after a lock of the run that did not end it`, async () => {
            const runId = `locked: ${name}`;
            await startRun(pool, runId);

            // The record of a pause takes this lock, and the row of a paused run stays `running`.
            const written = await inOrder(
                (client) => lockRun(client, { runId, analysisId: ANALYSIS }),
                () => write(runId, pool),
            );

            expect(written.isOk()).toBe(true);
            expect((await statuses(runId)).map(([stepId]) => stepId)).toEqual(ended.map(([stepId]) => stepId));
        });

        it(`writes no row for ${name} of a run that ended or that has no row`, async () => {
            const runId = `ended: ${name}`;
            await startRun(pool, runId);
            (await updateRunStatus(pool, runId, "completed"))._unsafeUnwrap();

            (await write(runId, pool))._unsafeUnwrap();
            (await write(`absent: ${name}`, pool))._unsafeUnwrap();

            expect(await statuses(runId)).toEqual([]);
            expect(await statuses(`absent: ${name}`)).toEqual([]);
        });
    }

    it("ends the open steps of a run, and leaves its row, after it waits for the lock of the run", async () => {
        const run = { runId: "run-steps-only", analysisId: ANALYSIS };
        await startRun(pool, run.runId);
        (await seedOf(run.runId, pool))._unsafeUnwrap();
        (await startOf(run.runId, pool))._unsafeUnwrap();

        const steps = await inOrder(
            (client) => lockRun(client, run),
            () => endOpenStepsOfRun(pool, run, { reason: "the step has no end", failed: ["s1"] }),
        );

        expect(steps._unsafeUnwrap()).toHaveLength(2);
        expect(await statuses(run.runId)).toEqual([
            ["s1", "failed"],
            ["s2", "skipped"],
        ]);
        expect((await queryRun(pool, run.runId))._unsafeUnwrap()?.status).toBe("running");
    });

    it("keeps an open step as it is when its start comes after the end of the row of the run", async () => {
        // The launch of a retry ends the row of the paused run, and the steps of that run end after it.
        await startRun(pool, "run-between");
        (await seedOf("run-between", pool))._unsafeUnwrap();
        (await updateRunStatus(pool, "run-between", "canceled"))._unsafeUnwrap();

        (await startOf("run-between", pool))._unsafeUnwrap();

        expect(await statuses("run-between")).toEqual([
            ["s1", "pending"],
            ["s2", "pending"],
        ]);
    });
});

describe("step-executions: the start of a step from the database clock", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_db_clock");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    it("writes the start in the ISO shape of the other time texts of the rows", async () => {
        const before = new Date().toISOString();
        await seedRunning(pool, "run-clock", "s1");
        (await updateStepExecution(pool, "run-clock", "s1", { status: "completed", durationMs: 1 }))._unsafeUnwrap();

        const row = await readStep(pool, "run-clock", "s1");
        const startedAt = row?.startedAt ?? "";
        // The shape of `Date.toISOString()`, the shape of `completed_at`, which the host clock writes.
        expect(new Date(startedAt).toISOString()).toBe(startedAt);
        const completedAt = row?.completedAt ?? "";
        expect(new Date(completedAt).toISOString()).toBe(completedAt);
        expect(startedAt.length).toBe(completedAt.length);
        // The host and the database of a test share one machine, thus the two clocks agree to the second.
        expect(Math.abs(Date.parse(startedAt) - Date.parse(before))).toBeLessThan(5_000);
    });

    it("writes a new start for a replayed mark-running of the step", async () => {
        await seedRunning(pool, "run-again", "s1");
        const first = (await readStep(pool, "run-again", "s1"))?.startedAt ?? "";
        // The start has the resolution of a millisecond, thus the replay waits for the next one.
        await Bun.sleep(5);
        await seedRunning(pool, "run-again", "s1");

        expect(((await readStep(pool, "run-again", "s1"))?.startedAt ?? "") > first).toBe(true);
    });
});

describe("report tool", () => {
    const { ctx } = makeToolContext();

    function blockerCall(toolCallId: string, reason: string, output: LoopToolCall["output"]): LoopToolCall {
        return { toolCallId, toolName: "report", input: { reason }, output, refused: false, answered: true };
    }

    function okBlocker(toolCallId: string, reason: string): LoopToolCall {
        return blockerCall(toolCallId, reason, { outcome: "ok", value: { kind: "blocker", reason, message: "Blocker recorded." } });
    }

    function stepOf(...calls: LoopToolCall[]): LoopStep {
        return { finishReason: "tool-calls", calls };
    }

    it("gives the reason back in its result", async () => {
        const result = (await createStepReportTool().execute({ reason: "no usable data" }, ctx))._unsafeUnwrap();

        expect(result).toMatchObject({ kind: "blocker", reason: "no usable data" });
    });

    it("refuses a placeholder reason with its input schema", () => {
        const parsed = createStepReportTool().inputSchema.safeParse({ reason: "TODO: fill in the reason" });

        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues.map((issue) => issue.message).join(" ")).toContain("placeholder");
    });

    it("selects the reason of the first call whose result is ok", () => {
        const steps = [
            stepOf(blockerCall("b0", "", { outcome: "error", text: "input validation failed" }), okBlocker("b1", "first")),
            stepOf(okBlocker("b2", "second")),
        ];

        expect(blockerOf(steps)).toEqual({ kind: "blocker", reason: "first" });
    });

    it("selects no blocker from a run whose blocker calls all failed", () => {
        const steps = [stepOf(blockerCall("b0", "TBD", { outcome: "error", text: "input validation failed" }), blockerCall("b1", "x", undefined))];

        expect(blockerOf(steps)).toBeNull();
    });
});

describe("step-executions: usage", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_usage");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    async function usageOf(runId: string, stepId: string): Promise<unknown> {
        const { rows } = await pool.query<{ usage: unknown }>("SELECT usage FROM cortex_step_executions WHERE run_id = $1 AND step_id = $2", [runId, stepId]);
        return rows[0]?.usage;
    }

    it("stores the usage of the result in the terminal write", async () => {
        await seedRunning(pool, "run-usage", "step-1");
        (
            await updateStepExecution(pool, "run-usage", "step-1", { status: "completed", durationMs: 5, usage: { inputTokens: 100, outputTokens: 30 } })
        )._unsafeUnwrap();

        expect(await usageOf("run-usage", "step-1")).toEqual({ inputTokens: 100, outputTokens: 30 });
    });

    it("stores a null usage when the result has none, and leaves the column alone when the update omits it", async () => {
        await seedRunning(pool, "run-null", "step-1");
        (await updateStepExecution(pool, "run-null", "step-1", { status: "completed", durationMs: 5, usage: null }))._unsafeUnwrap();
        expect(await usageOf("run-null", "step-1")).toBeNull();

        await seedRunning(pool, "run-omit", "step-1");
        (await updateStepExecution(pool, "run-omit", "step-1", { status: "running", usage: { inputTokens: 1 } }))._unsafeUnwrap();
        (await updateStepExecution(pool, "run-omit", "step-1", { status: "running", attempts: 2 }))._unsafeUnwrap();
        expect(await usageOf("run-omit", "step-1")).toEqual({ inputTokens: 1 });
    });

    it("keeps a null usage on a failed step and on a seeded row", async () => {
        await seedRunning(pool, "run-failed", "step-1");
        (await updateStepExecution(pool, "run-failed", "step-1", { status: "failed", durationMs: 5, error: "boom" }))._unsafeUnwrap();
        await seedSteps(pool, [{ runId: "run-failed", stepId: "step-2", analysisId: "analysis-1", wave: 1, agentId: "analyst" }]);

        expect(await usageOf("run-failed", "step-1")).toBeNull();
        expect(await usageOf("run-failed", "step-2")).toBeNull();
    });
});

describe("step-executions: files that are not stored", () => {
    const BEFORE_THE_FILES = "20261224190000_mark_an_ad_hoc_plan";
    const COUNTS = { path: "output/counts.csv", error: "The storage is full." };
    const PLOT = { path: "figures/a-plot.png", error: "The upload was refused." };

    let pool: Pool;
    let drop: () => Promise<void>;

    beforeEach(async () => {
        const ctx = await withSchema("step_exec_files_not_stored");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterEach(async () => {
        await drop();
    });

    async function complete(runId: string, stepId: string, filesNotStored: readonly FileNotStored[]): Promise<void> {
        await seedRunning(pool, runId, stepId);
        (await updateStepExecution(pool, runId, stepId, { status: "completed", durationMs: 5, filesNotStored }))._unsafeUnwrap();
    }

    /** A step that runs, and whose row has files already. */
    async function runWithFiles(runId: string, stepId: string, filesNotStored: readonly FileNotStored[]): Promise<void> {
        await seedRunning(pool, runId, stepId);
        (await updateStepExecution(pool, runId, stepId, { status: "running", filesNotStored }))._unsafeUnwrap();
    }

    // A JSONB `null` and an SQL NULL both read as `null` in JavaScript, thus the database tells them apart.
    async function isSqlNull(runId: string, stepId: string, from: Pool = pool): Promise<boolean | undefined> {
        const { rows } = await from.query<{ absent: boolean }>(
            "SELECT files_not_stored IS NULL AS absent FROM cortex_step_executions WHERE run_id = $1 AND step_id = $2",
            [runId, stepId],
        );
        return rows[0]?.absent;
    }

    it("gives the files of steps of two runs in the order of the request, and keeps the order of the files", async () => {
        await complete("run-1", "s1", [COUNTS, PLOT]);
        await complete("run-2", "s2", [PLOT]);

        const read = await queryFilesNotStored(pool, "analysis-1", [
            { runId: "run-2", stepId: "s2" },
            { runId: "run-1", stepId: "s1" },
        ]);

        expect(read._unsafeUnwrap()).toEqual([
            { runId: "run-2", stepId: "s2", files: [PLOT] },
            { runId: "run-1", stepId: "s1", files: [COUNTS, PLOT] },
        ]);
    });

    it("matches the exact pairs of a run and a step", async () => {
        for (const runId of ["run-1", "run-2"]) {
            for (const stepId of ["s1", "s2"]) await complete(runId, stepId, [{ path: `${runId}/${stepId}.csv`, error: "refused" }]);
        }

        const read = await queryFilesNotStored(pool, "analysis-1", [
            { runId: "run-1", stepId: "s1" },
            { runId: "run-2", stepId: "s2" },
        ]);

        expect(read._unsafeUnwrap()).toEqual([
            { runId: "run-1", stepId: "s1", files: [{ path: "run-1/s1.csv", error: "refused" }] },
            { runId: "run-2", stepId: "s2", files: [{ path: "run-2/s2.csv", error: "refused" }] },
        ]);
    });

    it("gives no file of a step of a different analysis", async () => {
        await complete("run-1", "s1", [COUNTS]);

        const read = (await queryFilesNotStored(pool, "analysis-2", [{ runId: "run-1", stepId: "s1" }]))._unsafeUnwrap();

        expect(read).toEqual([]);
    });

    it("clears the files when the step starts again", async () => {
        await runWithFiles("run-1", "s1", [COUNTS]);
        expect(await isSqlNull("run-1", "s1")).toBe(false);

        await seedRunning(pool, "run-1", "s1");

        expect(await isSqlNull("run-1", "s1")).toBe(true);
    });

    it.each([
        ["an empty list", []],
        ["null", null],
    ])("stores an SQL NULL for %s", async (_name, filesNotStored) => {
        await runWithFiles("run-1", "s1", [COUNTS]);

        (await updateStepExecution(pool, "run-1", "s1", { status: "completed", filesNotStored }))._unsafeUnwrap();

        expect(await isSqlNull("run-1", "s1")).toBe(true);
    });

    it("leaves the files alone when the update omits them", async () => {
        await runWithFiles("run-1", "s1", [COUNTS, PLOT]);

        (await updateStepExecution(pool, "run-1", "s1", { status: "completed", durationMs: 9 }))._unsafeUnwrap();

        expect((await queryFilesNotStored(pool, "analysis-1", [{ runId: "run-1", stepId: "s1" }]))._unsafeUnwrap()).toEqual([
            { runId: "run-1", stepId: "s1", files: [COUNTS, PLOT] },
        ]);
    });

    it("removes U+0000 and each unpaired surrogate from the path and from the error", async () => {
        await complete("run-1", "s1", [{ path: "out\u0000put/\ud800a-\u{1f9ec}.csv", error: "re\u0000fused \udc00 \u{1f9ec}" }]);

        expect((await queryFilesNotStored(pool, "analysis-1", [{ runId: "run-1", stepId: "s1" }]))._unsafeUnwrap()).toEqual([
            { runId: "run-1", stepId: "s1", files: [{ path: "output/a-\u{1f9ec}.csv", error: "refused  \u{1f9ec}" }] },
        ]);
    });

    it.each([
        ["an empty list", []],
        ["an object", COUNTS],
        ["101 entries", Array.from({ length: 101 }, () => COUNTS)],
    ])("refuses %s in the column", async (_name, value) => {
        await seedRunning(pool, "run-1", "s1");

        const write = pool.query("UPDATE cortex_step_executions SET files_not_stored = $1::jsonb WHERE run_id = 'run-1' AND step_id = 's1'", [
            JSON.stringify(value),
        ]);

        await expect(write).rejects.toMatchObject({ code: "23514", constraint: "cortex_step_executions_files_not_stored_check" });
    });

    it("keeps a row from before the migration, with no files", async () => {
        const earlier = await newDatabase();
        try {
            await migrateTo(earlier.pool, BEFORE_THE_FILES);
            await earlier.pool.query(
                `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status)
                 VALUES ('run-1', 's1', 'analysis-1', 0, 'analyst', 'pending')`,
            );

            await initCortexState(earlier.pool);

            expect((await readStep(earlier.pool, "run-1", "s1"))?.status).toBe("pending");
            expect(await isSqlNull("run-1", "s1", earlier.pool)).toBe(true);
            const read = (await queryFilesNotStored(earlier.pool, "analysis-1", [{ runId: "run-1", stepId: "s1" }]))._unsafeUnwrap();
            expect(read).toEqual([]);
        } finally {
            await earlier.drop();
        }
    });
});

describe("step-executions: the models of a step", () => {
    const BEFORE_THE_MODELS = "20261228090000_keep_a_user_grant_in_one_organization";
    const OPUS = { model: "claude-opus-5-6" };
    const SONNET = { model: "claude-sonnet-5-6" };
    const SONNET_FOR_OPUS = { model: "claude-sonnet-5-6", askedModel: "claude-opus-5-6" };

    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_models");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    async function record(runId: string, models: readonly AnsweredBy[], on: Querier = pool, stepId = "s1"): Promise<void> {
        (await recordStepModels(on, { runId, stepId, models }))._unsafeUnwrap();
    }

    async function modelsOf(runId: string, stepId = "s1", from: Pool = pool) {
        return (await readStep(from, runId, stepId))?.models;
    }

    // The text tells an SQL NULL (`null`) from a JSONB `null` (`"null"`) and from an empty list (`"[]"`).
    async function storedModels(runId: string, stepId = "s1", from: Pool = pool): Promise<string | null | undefined> {
        const { rows } = await from.query<{ models: string | null }>(
            "SELECT models::text AS models FROM cortex_step_executions WHERE run_id = $1 AND step_id = $2",
            [runId, stepId],
        );
        return rows[0]?.models;
    }

    it("stores an empty list in a new seeded row, pending or reused", async () => {
        (await insertRun(pool, { runId: "run-models-source", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const row = { runId: "run-seeded", analysisId: "analysis-1", wave: 0, agentId: "analyst" };
        await seedSteps(pool, [
            { ...row, stepId: "s1" },
            { ...row, stepId: "s2", reusedFromRunId: "run-models-source" },
        ]);

        for (const stepId of ["s1", "s2"]) {
            expect(await storedModels("run-seeded", stepId)).toBe("[]");
            expect(await modelsOf("run-seeded", stepId)).toEqual([]);
        }
    });

    it("stores an empty list in a new row that mark-running inserts", async () => {
        await seedRunning(pool, "run-direct", "s1");

        expect(await storedModels("run-direct")).toBe("[]");
        expect(await modelsOf("run-direct")).toEqual([]);
    });

    it("keeps the models in the order of their first reply", async () => {
        await seedRunning(pool, "run-order", "s1");
        await record("run-order", [SONNET]);
        await record("run-order", [OPUS]);
        await record("run-order", [{ model: null }]);

        expect(await modelsOf("run-order")).toEqual([SONNET, OPUS, { model: null }]);
    });

    it("keeps one entry for a model that answers again, and its first position", async () => {
        await seedRunning(pool, "run-repeat", "s1");
        for (const by of [OPUS, OPUS, SONNET_FOR_OPUS, OPUS, SONNET_FOR_OPUS]) await record("run-repeat", [by]);

        expect(await modelsOf("run-repeat")).toEqual([OPUS, SONNET_FOR_OPUS]);
    });

    // JSONB containment finds `{model}` inside `{model, askedModel}`, thus only an exact comparison keeps the plain entry.
    it("records the plain model after the same model answered as a fallback", async () => {
        await seedRunning(pool, "run-fallback-first", "s1");
        await record("run-fallback-first", [SONNET_FOR_OPUS]);
        await record("run-fallback-first", [SONNET]);

        expect(await modelsOf("run-fallback-first")).toEqual([SONNET_FOR_OPUS, SONNET]);
    });

    it("records the fallback after the plain model, and one entry for each asked model", async () => {
        const sonnetForHaiku = { ...SONNET, askedModel: "claude-haiku-5-5" };
        await seedRunning(pool, "run-plain-first", "s1");
        for (const by of [SONNET, SONNET_FOR_OPUS, sonnetForHaiku]) await record("run-plain-first", [by]);

        expect(await modelsOf("run-plain-first")).toEqual([SONNET, SONNET_FOR_OPUS, sonnetForHaiku]);
    });

    it("keeps the models when mark-running or the seed runs again", async () => {
        await seedRunning(pool, "run-marked", "s1");
        await record("run-marked", [OPUS]);
        await record("run-marked", [SONNET_FOR_OPUS]);

        await seedRunning(pool, "run-marked", "s1");
        await seedSteps(pool, [{ runId: "run-marked", stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst" }]);

        expect(await modelsOf("run-marked")).toEqual([OPUS, SONNET_FOR_OPUS]);
    });

    it("adds the new entries of a batch in the order of their first reply, and each entry one time", async () => {
        await seedRunning(pool, "run-batch", "s1");
        await record("run-batch", [OPUS]);
        await record("run-batch", [SONNET_FOR_OPUS, OPUS, SONNET, SONNET_FOR_OPUS, { model: null }, SONNET]);

        expect(await modelsOf("run-batch")).toEqual([OPUS, SONNET_FOR_OPUS, SONNET, { model: null }]);
    });

    it("sends no query for an empty batch", async () => {
        let queries = 0;
        const counting: Querier = {
            query: () => {
                queries += 1;
                return Promise.resolve({ rows: [], rowCount: 0 });
            },
        };
        await record("run-empty", [], counting);
        expect(queries).toBe(0);

        await record("run-empty", [OPUS, SONNET, OPUS], counting);
        expect(queries).toBe(1);
    });

    it("reads the models of one step by its key, and null for a step that is absent", async () => {
        for (const [runId, stepId] of [
            ["run-keyed", "s1"],
            ["run-keyed", "s2"],
            ["run-keyed", "s3"],
            ["run-keyed-other", "s1"],
        ] as const) {
            await seedRunning(pool, runId, stepId);
        }
        const attributed = { ...SONNET_FOR_OPUS, provider: "anthropic" };
        await record("run-keyed", [attributed, OPUS]);
        await record("run-keyed", [SONNET], pool, "s2");
        await record("run-keyed-other", [{ model: null }]);

        const read = async (runId: string, stepId: string) => (await queryStepModels(pool, runId, stepId))._unsafeUnwrap();
        expect(await read("run-keyed", "s1")).toEqual([attributed, OPUS]);
        expect(await read("run-keyed", "s2")).toEqual([SONNET]);
        expect(await read("run-keyed", "s3")).toEqual([]);
        expect(await read("run-keyed-other", "s1")).toEqual([{ model: null }]);
        expect(await read("run-keyed", "s-absent")).toBeNull();
        expect(await read("run-keyed-absent", "s1")).toBeNull();
    });

    it("changes only the row of the run and the step", async () => {
        await seedRunning(pool, "run-target", "s1");
        await seedRunning(pool, "run-target", "s2");
        await seedRunning(pool, "run-neighbor", "s1");
        await record("run-target", [OPUS]);

        expect(await modelsOf("run-target")).toEqual([OPUS]);
        expect(await modelsOf("run-target", "s2")).toEqual([]);
        expect(await modelsOf("run-neighbor")).toEqual([]);
    });

    it("changes nothing for a row that is absent", async () => {
        await seedRunning(pool, "run-absent", "s1");
        await record("run-absent", [OPUS], pool, "s-absent");

        const rows = (await queryStepsByRun(pool, "run-absent"))._unsafeUnwrap();
        expect(rows.map((row) => [row.stepId, row.models])).toEqual([["s1", []]]);
    });

    it("adds no model to a step that ended, also when the reply waits for that end", async () => {
        for (const runId of ["run-ended", "run-ends"]) {
            await seedRunning(pool, runId, "s1");
            await record(runId, [OPUS]);
        }
        (await endOpenSteps(pool, "run-ended", { reason: "external_cancel" }))._unsafeUnwrap();
        await record("run-ended", [SONNET]);

        const { client, pid } = await begin(pool);
        try {
            (await endOpenSteps(client, "run-ends", { reason: "external_cancel" }))._unsafeUnwrap();
            const late = record("run-ends", [SONNET]);
            await blockedBehind(pool, pid, 1);
            await client.query("COMMIT");
            await late;
        } finally {
            client.release(true);
        }

        expect([await modelsOf("run-ended"), await modelsOf("run-ends")]).toEqual([[OPUS], [OPUS]]);
    });

    it("adds only the new entries of a batch that waits for another batch of the row", async () => {
        await seedRunning(pool, "run-concurrent", "s1");
        const first = await pool.connect();
        let waiting: Promise<unknown> = Promise.resolve();
        try {
            await first.query("BEGIN");
            const { rows: self } = await first.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            await record("run-concurrent", [OPUS, SONNET], first);

            // The second write starts before the commit, thus its snapshot holds the empty list.
            waiting = Promise.allSettled([record("run-concurrent", [SONNET, SONNET_FOR_OPUS, OPUS])]);
            const deadline = Date.now() + 3_000;
            let blocked = false;
            while (!blocked && Date.now() < deadline) {
                const { rows } = await pool.query<{ blocked: boolean }>(
                    "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))) AS blocked",
                    [self[0]?.pid],
                );
                blocked = rows[0]?.blocked === true;
                if (!blocked) await Bun.sleep(10);
            }
            expect(blocked).toBe(true);

            await first.query("COMMIT");
            expect(await waiting).toEqual([{ status: "fulfilled", value: undefined }]);
        } finally {
            // After the commit, the rollback only gives a warning.
            await first.query("ROLLBACK");
            first.release();
            await waiting;
        }

        expect(await modelsOf("run-concurrent")).toEqual([OPUS, SONNET, SONNET_FOR_OPUS]);
    });

    describe("on a row from before the migration", () => {
        let earlier: OwnDatabase;

        beforeEach(async () => {
            earlier = await databaseAt(BEFORE_THE_MODELS);
            await earlier.pool.query(
                `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status, started_at, completed_at)
                 VALUES ('run-1', 'running', 'analysis-1', 0, 'analyst', 'running', '2026-12-27T10:00:00.000Z', NULL),
                        ('run-1', 'completed', 'analysis-1', 0, 'analyst', 'completed', '2026-12-27T10:00:00.000Z', '2026-12-27T10:05:00.000Z'),
                        ('run-1', 'pending', 'analysis-1', 1, 'analyst', 'pending', NULL, NULL),
                        ('run-1', 'skipped', 'analysis-1', 1, 'analyst', 'skipped', NULL, '2026-12-27T10:05:00.000Z')`,
            );
            await initCortexState(earlier.pool);
        }, 20_000);

        afterEach(async () => {
            await earlier.drop();
        });

        it("adds a nullable column with no default, and writes no value into the row", async () => {
            const { rows } = await earlier.pool.query(
                `SELECT data_type, is_nullable, column_default FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = 'cortex_step_executions' AND column_name = 'models'`,
            );
            expect(rows).toEqual([{ data_type: "jsonb", is_nullable: "YES", column_default: null }]);
            for (const stepId of ["running", "completed", "pending", "skipped"]) {
                expect(await storedModels("run-1", stepId, earlier.pool)).toBeNull();
            }
        });

        it("reads one model that nobody recorded for a started step, and no model for a step that never started", async () => {
            const rows = (await queryStepsByRun(earlier.pool, "run-1"))._unsafeUnwrap();

            expect(Object.fromEntries(rows.map((row) => [row.stepId, row.models]))).toEqual({
                running: [{ model: null }],
                completed: [{ model: null }],
                pending: [],
                skipped: [],
            });
        });

        it("reads the same models by the key of the step", async () => {
            const read = async (stepId: string) => (await queryStepModels(earlier.pool, "run-1", stepId))._unsafeUnwrap();

            expect(await read("running")).toEqual([{ model: null }]);
            expect(await read("completed")).toEqual([{ model: null }]);
            expect(await read("pending")).toEqual([]);
            expect(await read("skipped")).toEqual([]);
        });

        it("adds a batch after the model that nobody recorded, and keeps that entry one time", async () => {
            await record("run-1", [OPUS, { model: null }, SONNET, OPUS], earlier.pool, "running");

            expect(await modelsOf("run-1", "running", earlier.pool)).toEqual([{ model: null }, OPUS, SONNET]);
        });

        it("adds a new model after the one that nobody recorded, one time", async () => {
            await record("run-1", [OPUS], earlier.pool, "running");
            expect(await modelsOf("run-1", "running", earlier.pool)).toEqual([{ model: null }, OPUS]);

            await record("run-1", [OPUS], earlier.pool, "running");
            await record("run-1", [SONNET_FOR_OPUS], earlier.pool, "running");
            expect(await modelsOf("run-1", "running", earlier.pool)).toEqual([{ model: null }, OPUS, SONNET_FOR_OPUS]);
        });

        it("stores one entry when the first recorded reply names no model", async () => {
            expect(await storedModels("run-1", "running", earlier.pool)).toBeNull();

            await record("run-1", [{ model: null }], earlier.pool, "running");

            expect(await storedModels("run-1", "running", earlier.pool)).toBe('[{"model": null}]');
            expect(await modelsOf("run-1", "running", earlier.pool)).toEqual([{ model: null }]);
        });

        it("records a complete model list when a seeded step starts for the first time", async () => {
            expect(await storedModels("run-1", "pending", earlier.pool)).toBeNull();
            expect((await readStep(earlier.pool, "run-1", "pending"))?.startedAt).toBeNull();

            await seedRunning(earlier.pool, "run-1", "pending");

            expect(await modelsOf("run-1", "pending", earlier.pool)).toEqual([]);
            expect(await storedModels("run-1", "pending", earlier.pool)).toBe("[]");

            await record("run-1", [OPUS], earlier.pool, "pending");
            expect(await modelsOf("run-1", "pending", earlier.pool)).toEqual([OPUS]);
        });

        it("keeps the NULL when mark-running runs again for a step that already started", async () => {
            await seedRunning(earlier.pool, "run-1", "running");

            expect(await storedModels("run-1", "running", earlier.pool)).toBeNull();
            expect(await modelsOf("run-1", "running", earlier.pool)).toEqual([{ model: null }]);
        });
    });
});
