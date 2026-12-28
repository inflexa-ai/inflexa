import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { AnsweredBy } from "../../provenance/answered-by.js";
import { initCortexState } from "../init.js";
import type { Querier } from "../db.js";
import { insertRun } from "../runs.js";
import {
    cancelRunningStepExecutions,
    countStepsByRuns,
    insertStepExecution,
    queryFilesNotStored,
    queryReusedStepRuns,
    queryStepModels,
    queryStepsByRun,
    recordStepModels,
    seedStepExecutions,
    updateStepExecution,
    type FileNotStored,
} from "../step-executions.js";
import type { LoopStep, LoopToolCall } from "../../loop/run-loop.js";
import { blockerOf, createStepReportTool } from "../../tools/sandbox/report-blocker.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { databaseAt, migrateTo } from "./migration-replay.js";

async function seedRunning(pool: Pool, runId: string, stepId: string): Promise<void> {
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
        (await seedStepExecutions(pool, seedRows("run-seed", ["s1", "s2", "s3"])))._unsafeUnwrap();

        const rows = (await queryStepsByRun(pool, "run-seed"))._unsafeUnwrap();
        expect(rows).toHaveLength(3);
        for (const row of rows) {
            expect(row.status).toBe("pending");
            expect(row.startedAt).toBeNull();
            expect(row.completedAt).toBeNull();
        }
    });

    it("replay never regresses an advanced row (DO NOTHING)", async () => {
        (await seedStepExecutions(pool, seedRows("run-replay", ["s1", "s2"])))._unsafeUnwrap();
        await seedRunning(pool, "run-replay", "s1");
        (await updateStepExecution(pool, "run-replay", "s1", { status: "completed", durationMs: 5 }))._unsafeUnwrap();

        // The recovered parent replays the seed — including a step it now also knows about (s3).
        (await seedStepExecutions(pool, seedRows("run-replay", ["s1", "s2", "s3"])))._unsafeUnwrap();

        expect((await readStep(pool, "run-replay", "s1"))?.status).toBe("completed");
        expect((await readStep(pool, "run-replay", "s2"))?.status).toBe("pending");
        expect((await readStep(pool, "run-replay", "s3"))?.status).toBe("pending");
    });

    it("mark-running flips a seeded pending row", async () => {
        (await seedStepExecutions(pool, seedRows("run-flip", ["s1"])))._unsafeUnwrap();
        await seedRunning(pool, "run-flip", "s1");

        const row = await readStep(pool, "run-flip", "s1");
        expect(row?.status).toBe("running");
        expect(row?.startedAt).not.toBeNull();
    });

    it("orders by wave, started_at NULLS LAST, step_id", async () => {
        // Wave 0: one running row; wave 0 pending siblings; wave 1 pending.
        (await seedStepExecutions(pool, [...seedRows("run-order", ["s3", "s2"], 0), ...seedRows("run-order", ["s9"], 1)]))._unsafeUnwrap();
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
        (await seedStepExecutions(pool, rows))._unsafeUnwrap();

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
        (await seedStepExecutions(pool, rows))._unsafeUnwrap();
        await seedRunning(pool, "run-reuse-2", "s2");
        const before = (await queryStepsByRun(pool, "run-reuse-2"))._unsafeUnwrap();
        expect(before.map((r) => [r.stepId, r.status, r.reusedFromRunId])).toEqual([
            ["s2", "running", null],
            ["s1", "completed", "run-source-2"],
        ]);

        (await seedStepExecutions(pool, rows))._unsafeUnwrap();

        expect((await queryStepsByRun(pool, "run-reuse-2"))._unsafeUnwrap()).toEqual(before);
    });

    it("gives the run that ran each reused step of a run, and no fresh step", async () => {
        (await insertRun(pool, { runId: "run-source-3", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const rows = [
            { runId: "run-reuse-3", stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst", reusedFromRunId: "run-source-3" },
            ...seedRows("run-reuse-3", ["s2"], 0),
        ];
        (await seedStepExecutions(pool, rows))._unsafeUnwrap();

        expect((await queryReusedStepRuns(pool, "run-reuse-3"))._unsafeUnwrap()).toEqual({ s1: "run-source-3" });
    });

    it("keeps a step id such as __proto__ as an own key", async () => {
        (await insertRun(pool, { runId: "run-source-4", analysisId: "analysis-1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        const row = { runId: "run-reuse-4", stepId: "__proto__", analysisId: "analysis-1", wave: 0, agentId: "analyst", reusedFromRunId: "run-source-4" };
        (await seedStepExecutions(pool, [row]))._unsafeUnwrap();

        const reused = (await queryReusedStepRuns(pool, "run-reuse-4"))._unsafeUnwrap();
        expect(Object.hasOwn(reused, "__proto__")).toBe(true);
        expect(Object.hasOwn(reused, "toString")).toBe(false);
    });

    it("gives an empty record for a run with no reused step", async () => {
        (await seedStepExecutions(pool, seedRows("run-fresh", ["s1", "s2"])))._unsafeUnwrap();

        expect((await queryReusedStepRuns(pool, "run-fresh"))._unsafeUnwrap()).toEqual({});
        expect((await queryReusedStepRuns(pool, "run-unknown"))._unsafeUnwrap()).toEqual({});
    });

    it("no-ops on an empty seed", async () => {
        (await seedStepExecutions(pool, []))._unsafeUnwrap();
        const rows = (await queryStepsByRun(pool, "run-empty"))._unsafeUnwrap();
        expect(rows).toHaveLength(0);
    });

    it("the run-phase synthesis row orders last and survives a replayed seed", async () => {
        // The parent seeds the reserved `synthesis` row with the DAG (wave after
        // every DAG level) and later advances it through the mark-running upsert;
        // the DO NOTHING seed contract must hold for it exactly as for DAG rows.
        const synthesisRow = { runId: "run-synth", stepId: "synthesis", analysisId: "analysis-1", wave: 1, agentId: "run-synthesizer" };
        (await seedStepExecutions(pool, [...seedRows("run-synth", ["s1", "s2"], 0), synthesisRow]))._unsafeUnwrap();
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

        (await seedStepExecutions(pool, [...seedRows("run-synth", ["s1", "s2"], 0), synthesisRow]))._unsafeUnwrap();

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
        (await seedStepExecutions(pool, rows))._unsafeUnwrap();
        for (const stepId of ["s1", "s2", "s3"]) {
            (await insertStepExecution(pool, { runId: "r1", stepId, analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
        }
        for (const stepId of ["s1", "s2"]) (await updateStepExecution(pool, "r1", stepId, { status: "completed" }))._unsafeUnwrap();
        (await insertStepExecution(pool, { runId: "r9", stepId: "s1", analysisId: "a9", wave: 0, agentId: "analyst" }))._unsafeUnwrap();

        const counts = (await countStepsByRuns(pool, "a1", ["r1", "r2", "r9"]))._unsafeUnwrap();
        expect(counts).toEqual([{ runId: "r1", doneSteps: 2, runningSteps: 1, totalSteps: 5 }]);
    });

    it("gives no entry for an empty list", async () => {
        expect((await countStepsByRuns(pool, "a1", []))._unsafeUnwrap()).toEqual([]);
    });
});

describe("step-executions: running settle", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("step_exec_cancel_running");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    it("touches only running rows", async () => {
        (await seedStepExecutions(pool, [{ runId: "run-cut", stepId: "pending-step", analysisId: "analysis-1", wave: 1, agentId: "analyst" }]))._unsafeUnwrap();
        await seedRunning(pool, "run-cut", "running-step");
        await seedRunning(pool, "run-cut", "completed-step");
        (await updateStepExecution(pool, "run-cut", "completed-step", { status: "completed", durationMs: 7 }))._unsafeUnwrap();
        await seedRunning(pool, "run-other", "other-step");
        const completedBefore = await readStep(pool, "run-cut", "completed-step");
        const pendingBefore = await readStep(pool, "run-cut", "pending-step");

        (await cancelRunningStepExecutions(pool, "run-cut", "external_cancel"))._unsafeUnwrap();

        const cut = await readStep(pool, "run-cut", "running-step");
        expect(cut?.status).toBe("canceled");
        expect(cut?.error).toBe("external_cancel");
        expect(cut?.completedAt).not.toBeNull();
        expect(cut?.durationMs).toBeGreaterThanOrEqual(0);
        expect(await readStep(pool, "run-cut", "completed-step")).toEqual(completedBefore);
        expect(await readStep(pool, "run-cut", "pending-step")).toEqual(pendingBefore);
        expect((await readStep(pool, "run-other", "other-step"))?.status).toBe("running");
    });

    it("computes the duration from started_at and leaves it null without started_at", async () => {
        await seedRunning(pool, "run-timing", "timed");
        await seedRunning(pool, "run-timing", "untimed");
        await pool.query({
            text: "UPDATE cortex_step_executions SET started_at = $2 WHERE run_id = $1 AND step_id = 'timed'",
            values: ["run-timing", new Date(Date.now() - 60_000).toISOString()],
        });
        await pool.query({ text: "UPDATE cortex_step_executions SET started_at = NULL WHERE run_id = $1 AND step_id = 'untimed'", values: ["run-timing"] });

        (await cancelRunningStepExecutions(pool, "run-timing", "external_cancel"))._unsafeUnwrap();

        const timed = await readStep(pool, "run-timing", "timed");
        expect(timed?.status).toBe("canceled");
        expect(timed?.durationMs).toBeGreaterThanOrEqual(60_000);
        expect(timed?.durationMs).toBeLessThan(120_000);
        const untimed = await readStep(pool, "run-timing", "untimed");
        expect(untimed?.status).toBe("canceled");
        expect(untimed?.durationMs).toBeNull();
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
        (await insertStepExecution(pool, { runId: "run-clock", stepId: "s1", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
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
        (await insertStepExecution(pool, { runId: "run-again", stepId: "s1", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
        const first = (await readStep(pool, "run-again", "s1"))?.startedAt ?? "";
        // The start has the resolution of a millisecond, thus the replay waits for the next one.
        await Bun.sleep(5);
        (await insertStepExecution(pool, { runId: "run-again", stepId: "s1", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();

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
        (await seedStepExecutions(pool, [{ runId: "run-failed", stepId: "step-2", analysisId: "analysis-1", wave: 1, agentId: "analyst" }]))._unsafeUnwrap();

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
        await complete("run-1", "s1", [COUNTS]);
        expect(await isSqlNull("run-1", "s1")).toBe(false);

        await seedRunning(pool, "run-1", "s1");

        expect(await isSqlNull("run-1", "s1")).toBe(true);
    });

    it.each([
        ["an empty list", []],
        ["null", null],
    ])("stores an SQL NULL for %s", async (_name, filesNotStored) => {
        await complete("run-1", "s1", [COUNTS]);

        (await updateStepExecution(pool, "run-1", "s1", { status: "completed", filesNotStored }))._unsafeUnwrap();

        expect(await isSqlNull("run-1", "s1")).toBe(true);
    });

    it("leaves the files alone when the update omits them", async () => {
        await complete("run-1", "s1", [COUNTS, PLOT]);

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
        (
            await seedStepExecutions(pool, [
                { ...row, stepId: "s1" },
                { ...row, stepId: "s2", reusedFromRunId: "run-models-source" },
            ])
        )._unsafeUnwrap();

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
        (await seedStepExecutions(pool, [{ runId: "run-marked", stepId: "s1", analysisId: "analysis-1", wave: 0, agentId: "analyst" }]))._unsafeUnwrap();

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
        await record("run-keyed", [SONNET_FOR_OPUS, OPUS]);
        await record("run-keyed", [SONNET], pool, "s2");
        await record("run-keyed-other", [{ model: null }]);

        const read = async (runId: string, stepId: string) => (await queryStepModels(pool, runId, stepId))._unsafeUnwrap();
        expect(await read("run-keyed", "s1")).toEqual([SONNET_FOR_OPUS, OPUS]);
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
