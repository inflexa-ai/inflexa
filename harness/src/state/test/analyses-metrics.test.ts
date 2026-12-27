import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import {
    queryAboutLinesByAnalyses,
    queryDatasetTotalsByAnalyses,
    queryLatestRunsByAnalyses,
    queryRunProgressByRuns,
    queryRunsEndedSince,
    queryRunsInFlightByAnalyses,
} from "../analyses-metrics.js";
import type { FolderDatasetKind } from "../../input-scan/datasets.js";
import { upsertListedItems, upsertStepItems, type ItemOf, type WriteOwner } from "../items.js";
import { presentAt } from "../../lib/present.js";

async function seedAnalysis(pool: Pool, analysisId: string): Promise<void> {
    const now = new Date().toISOString();
    await pool.query({
        text: `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at)
               VALUES ($1, 'active', $2, $2)`,
        values: [analysisId, now],
    });
}

async function seedPlan(pool: Pool, planId: string, analysisId: string, plan: unknown): Promise<void> {
    await pool.query({
        text: "INSERT INTO cortex_plans (plan_id, analysis_id, plan, created_at) VALUES ($1, $2, $3::jsonb, $4)",
        values: [planId, analysisId, JSON.stringify(plan), new Date().toISOString()],
    });
}

async function seedRun(
    pool: Pool,
    run: {
        runId: string;
        analysisId: string;
        startedAt: string;
        status?: string;
        planId?: string | null;
        completedAt?: string | null;
        threadId?: string | null;
        userId?: string | null;
        aboutLine?: string | null;
    },
): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at, completed_at, plan_id, thread_id, user_id, about_line)
               VALUES ($1, $2, 'executeAnalysis', $3, $4, $5, $6, $7, $8, $9)`,
        values: [
            run.runId,
            run.analysisId,
            run.status ?? "running",
            run.startedAt,
            run.completedAt ?? null,
            run.planId ?? null,
            run.threadId ?? null,
            run.userId ?? null,
            run.aboutLine ?? null,
        ],
    });
}

async function seedSteps(pool: Pool, runId: string, analysisId: string, statuses: readonly string[]): Promise<void> {
    for (const [index, status] of statuses.entries()) {
        await pool.query({
            text: `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status)
                   VALUES ($1, $2, $3, 0, 'agent', $4)`,
            values: [runId, `s${index}`, analysisId, status],
        });
    }
}

/** Seeds one step row with a raw JSONB `usage`, so a test can store a value that the writer never makes. */
async function seedStepUsage(pool: Pool, runId: string, analysisId: string, stepId: string, status: string, usageJson: string | null): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status, usage)
               VALUES ($1, $2, $3, 0, 'agent', $4, $5::jsonb)`,
        values: [runId, stepId, analysisId, status, usageJson],
    });
}

describe("the indexes on the runs", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("runs_start_index"));
    });
    afterAll(async () => {
        await drop();
    });

    it("exists after the migrations, over the analysis, the start time, and the run id", async () => {
        const { rows } = await pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_runs_analysis_started'",
        );
        expect(rows).toHaveLength(1);
        expect(presentAt(rows, 0).indexdef).toContain("(analysis_id, started_at DESC, run_id DESC)");
    });

    it("has an index on the runs with a line after the migrations, in the order of the newest run", async () => {
        const { rows } = await pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_runs_about_line'",
        );
        expect(rows).toHaveLength(1);
        expect(presentAt(rows, 0).indexdef).toContain("(analysis_id, started_at DESC, run_id DESC) WHERE (about_line IS NOT NULL)");
    });

    it("has an index on the completion time and the run id after the migrations", async () => {
        const { rows } = await pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_runs_completed'",
        );
        expect(rows).toHaveLength(1);
        expect(presentAt(rows, 0).indexdef).toContain("(completed_at DESC, run_id DESC)");
    });
});

describe("queryLatestRunsByAnalyses", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("latest_runs_by_analyses"));
    });
    afterAll(async () => {
        await drop();
    });

    it("gives the newest run of each analysis, and no entry for an analysis with no run", async () => {
        await seedAnalysis(pool, "newest-a1");
        await seedAnalysis(pool, "newest-a2");
        await seedRun(pool, { runId: "newest-r1", analysisId: "newest-a1", startedAt: "2026-10-01T10:00:00.000Z", status: "completed" });
        await seedRun(pool, { runId: "newest-r2", analysisId: "newest-a1", startedAt: "2026-10-02T10:00:00.000Z", completedAt: "2026-10-02T11:00:00.000Z" });

        const entries = (await queryLatestRunsByAnalyses(pool, ["newest-a1", "newest-a2"]))._unsafeUnwrap();

        expect(entries).toEqual([
            {
                analysisId: "newest-a1",
                runId: "newest-r2",
                status: "running",
                planTitle: null,
                doneSteps: 0,
                totalSteps: 0,
                startedAt: "2026-10-02T10:00:00.000Z",
                completedAt: "2026-10-02T11:00:00.000Z",
                usage: null,
            },
        ]);
    });

    it("breaks a tie of the start time with the run id, descending", async () => {
        await seedAnalysis(pool, "tie-a");
        await seedRun(pool, { runId: "tie-r1", analysisId: "tie-a", startedAt: "2026-10-03T10:00:00.000Z" });
        await seedRun(pool, { runId: "tie-r2", analysisId: "tie-a", startedAt: "2026-10-03T10:00:00.000Z" });

        const entries = (await queryLatestRunsByAnalyses(pool, ["tie-a"]))._unsafeUnwrap();

        expect(entries.map((entry) => entry.runId)).toEqual(["tie-r2"]);
    });

    it("counts the step rows of the newest run only, the synthesis row included", async () => {
        await seedAnalysis(pool, "steps-a");
        await seedRun(pool, { runId: "steps-old", analysisId: "steps-a", startedAt: "2026-10-01T10:00:00.000Z", status: "completed" });
        await seedSteps(pool, "steps-old", "steps-a", ["completed", "completed", "completed"]);
        await seedRun(pool, { runId: "steps-new", analysisId: "steps-a", startedAt: "2026-10-02T10:00:00.000Z" });
        await seedSteps(pool, "steps-new", "steps-a", ["completed", "completed", "running", "pending", "pending"]);

        const [entry] = (await queryLatestRunsByAnalyses(pool, ["steps-a"]))._unsafeUnwrap();

        expect(entry?.runId).toBe("steps-new");
        expect(entry?.totalSteps).toBe(5);
        expect(entry?.doneSteps).toBe(2);
    });

    it("gives the trimmed title of the plan of the run", async () => {
        await seedAnalysis(pool, "title-a");
        await seedPlan(pool, "pln-title001", "title-a", { title: "  Differential expression  ", steps: [] });
        await seedRun(pool, { runId: "title-r", analysisId: "title-a", startedAt: "2026-10-01T10:00:00.000Z", planId: "pln-title001" });

        const [entry] = (await queryLatestRunsByAnalyses(pool, ["title-a"]))._unsafeUnwrap();

        expect(entry?.planTitle).toBe("Differential expression");
    });

    it("trims with the rule of JavaScript trim(): a no-break space edges a title, or is the whole title", async () => {
        await seedAnalysis(pool, "nbsp-edged");
        await seedAnalysis(pool, "nbsp-only");
        await seedPlan(pool, "plan-nbsp-edged", "nbsp-edged", { title: "\u00a0Survival model\u00a0" });
        await seedPlan(pool, "plan-nbsp-only", "nbsp-only", { title: "\u00a0" });
        await seedRun(pool, { runId: "nbsp-edged-r", analysisId: "nbsp-edged", startedAt: "2026-10-01T10:00:00.000Z", planId: "plan-nbsp-edged" });
        await seedRun(pool, { runId: "nbsp-only-r", analysisId: "nbsp-only", startedAt: "2026-10-01T10:00:00.000Z", planId: "plan-nbsp-only" });

        const entries = (await queryLatestRunsByAnalyses(pool, ["nbsp-edged", "nbsp-only"]))._unsafeUnwrap();

        const titleOf = (id: string) => entries.find((entry) => entry.analysisId === id)?.planTitle;
        expect(titleOf("nbsp-edged")).toBe("Survival model");
        expect(titleOf("nbsp-only")).toBeNull();
    });

    it("gives a null title for a plan of a different analysis", async () => {
        await seedAnalysis(pool, "scope-a");
        await seedAnalysis(pool, "scope-other");
        await seedPlan(pool, "pln-scope0001", "scope-other", { title: "Not mine" });
        await seedRun(pool, { runId: "scope-r", analysisId: "scope-a", startedAt: "2026-10-01T10:00:00.000Z", planId: "pln-scope0001" });

        const [entry] = (await queryLatestRunsByAnalyses(pool, ["scope-a"]))._unsafeUnwrap();

        expect(entry?.runId).toBe("scope-r");
        expect(entry?.planTitle).toBeNull();
    });

    it("gives a null title for a blank title, a title that is not a string, a missing title, and a run with no plan", async () => {
        const plans = [
            { name: "blank", plan: { title: "   " } },
            { name: "number", plan: { title: 7 } },
            { name: "missing", plan: { steps: [] } },
        ];
        for (const { name, plan } of plans) {
            await seedAnalysis(pool, `null-${name}`);
            await seedPlan(pool, `plan-null-${name}`, `null-${name}`, plan);
            await seedRun(pool, { runId: `null-${name}-r`, analysisId: `null-${name}`, startedAt: "2026-10-01T10:00:00.000Z", planId: `plan-null-${name}` });
        }
        await seedAnalysis(pool, "null-noplan");
        await seedRun(pool, { runId: "null-noplan-r", analysisId: "null-noplan", startedAt: "2026-10-01T10:00:00.000Z" });

        const entries = (await queryLatestRunsByAnalyses(pool, ["null-blank", "null-number", "null-missing", "null-noplan"]))._unsafeUnwrap();

        expect(entries).toHaveLength(4);
        expect(entries.map((entry) => entry.planTitle)).toEqual([null, null, null, null]);
    });

    it("sends one query for a long list, and none for an empty list", async () => {
        const ids = Array.from({ length: 20 }, (_, index) => `many-${index}`);
        for (const id of ids) {
            await seedAnalysis(pool, id);
            await seedRun(pool, { runId: `${id}-r`, analysisId: id, startedAt: "2026-10-01T10:00:00.000Z" });
        }
        const counted = countingQuerier(pool);

        const entries = (await queryLatestRunsByAnalyses(counted.querier, ids))._unsafeUnwrap();
        expect(entries).toHaveLength(20);
        expect(counted.calls()).toBe(1);

        expect((await queryLatestRunsByAnalyses(counted.querier, []))._unsafeUnwrap()).toEqual([]);
        expect(counted.calls()).toBe(1);
    });
});

describe("queryAboutLinesByAnalyses", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("about_lines_by_analyses"));
    });
    afterAll(async () => {
        await drop();
    });

    it("A newer run with no line: the entry has the line of the first run", async () => {
        await seedRun(pool, { runId: "older-r1", analysisId: "older-a", startedAt: "2026-10-01T10:00:00.000Z", aboutLine: "The first run" });
        await seedRun(pool, { runId: "older-r2", analysisId: "older-a", startedAt: "2026-10-02T10:00:00.000Z" });

        const entries = (await queryAboutLinesByAnalyses(pool, ["older-a"]))._unsafeUnwrap();

        expect(entries).toEqual([{ analysisId: "older-a", aboutLine: "The first run" }]);
    });

    it("A newer line: the entry has the line of the newer run", async () => {
        // The run ids sort against the start times, thus an order by the run id alone fails.
        await seedRun(pool, { runId: "newer-r2", analysisId: "newer-a", startedAt: "2026-10-01T10:00:00.000Z", aboutLine: "The older line" });
        await seedRun(pool, { runId: "newer-r1", analysisId: "newer-a", startedAt: "2026-10-02T10:00:00.000Z", aboutLine: "The newer line" });

        const entries = (await queryAboutLinesByAnalyses(pool, ["newer-a"]))._unsafeUnwrap();

        expect(entries).toEqual([{ analysisId: "newer-a", aboutLine: "The newer line" }]);
    });

    it("breaks a tie of the start time with the run id, descending", async () => {
        await seedRun(pool, { runId: "line-tie-r1", analysisId: "line-tie-a", startedAt: "2026-10-03T10:00:00.000Z", aboutLine: "Lower id" });
        await seedRun(pool, { runId: "line-tie-r2", analysisId: "line-tie-a", startedAt: "2026-10-03T10:00:00.000Z", aboutLine: "Higher id" });

        const entries = (await queryAboutLinesByAnalyses(pool, ["line-tie-a"]))._unsafeUnwrap();

        expect(entries).toEqual([{ analysisId: "line-tie-a", aboutLine: "Higher id" }]);
    });

    it("An analysis with no line: the answer has no entry for it", async () => {
        await seedRun(pool, { runId: "silent-r", analysisId: "silent-a", startedAt: "2026-10-01T10:00:00.000Z" });
        await seedRun(pool, { runId: "spoken-r", analysisId: "spoken-a", startedAt: "2026-10-01T10:00:00.000Z", aboutLine: "A line" });

        const entries = (await queryAboutLinesByAnalyses(pool, ["no-run-a", "silent-a", "spoken-a"]))._unsafeUnwrap();

        expect(entries).toEqual([{ analysisId: "spoken-a", aboutLine: "A line" }]);
    });

    it("sends one query for a long list, and none for an empty list", async () => {
        const ids = Array.from({ length: 20 }, (_, index) => `lines-${index}`);
        for (const id of ids) {
            await seedRun(pool, { runId: `${id}-r`, analysisId: id, startedAt: "2026-10-01T10:00:00.000Z", aboutLine: `Line of ${id}` });
        }
        const counted = countingQuerier(pool);

        const entries = (await queryAboutLinesByAnalyses(counted.querier, ids))._unsafeUnwrap();
        expect(entries).toHaveLength(20);
        expect(counted.calls()).toBe(1);

        expect((await queryAboutLinesByAnalyses(counted.querier, []))._unsafeUnwrap()).toEqual([]);
        expect(counted.calls()).toBe(1);
    });
});

describe("queryRunProgressByRuns", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("run_progress_by_runs"));
    });
    afterAll(async () => {
        await drop();
    });

    it("gives an entry for each named run, with its thread, and none for an unknown id", async () => {
        await seedAnalysis(pool, "named-a1");
        await seedAnalysis(pool, "named-a2");
        await seedPlan(pool, "pln-named001", "named-a1", { title: " Pathway scan " });
        await seedRun(pool, {
            runId: "named-r1",
            analysisId: "named-a1",
            startedAt: "2026-10-01T10:00:00.000Z",
            planId: "pln-named001",
            threadId: "named-t1",
        });
        await seedRun(pool, {
            runId: "named-r2",
            analysisId: "named-a2",
            startedAt: "2026-10-02T10:00:00.000Z",
            status: "failed",
            completedAt: "2026-10-02T11:00:00.000Z",
        });

        const entries = (await queryRunProgressByRuns(pool, ["named-r1", "named-r2", "named-gone"]))._unsafeUnwrap();

        expect(entries).toEqual([
            {
                analysisId: "named-a2",
                runId: "named-r2",
                status: "failed",
                planTitle: null,
                doneSteps: 0,
                totalSteps: 0,
                startedAt: "2026-10-02T10:00:00.000Z",
                completedAt: "2026-10-02T11:00:00.000Z",
                usage: null,
                threadId: null,
            },
            {
                analysisId: "named-a1",
                runId: "named-r1",
                status: "running",
                planTitle: "Pathway scan",
                doneSteps: 0,
                totalSteps: 0,
                startedAt: "2026-10-01T10:00:00.000Z",
                completedAt: null,
                usage: null,
                threadId: "named-t1",
            },
        ]);
    });

    it("counts the step rows of each named run only", async () => {
        await seedAnalysis(pool, "count-a");
        await seedRun(pool, { runId: "count-r1", analysisId: "count-a", startedAt: "2026-10-01T10:00:00.000Z" });
        await seedSteps(pool, "count-r1", "count-a", ["completed", "completed", "running", "pending"]);
        await seedRun(pool, { runId: "count-r2", analysisId: "count-a", startedAt: "2026-10-02T10:00:00.000Z" });
        await seedSteps(pool, "count-r2", "count-a", ["completed", "failed"]);
        await seedRun(pool, { runId: "count-other", analysisId: "count-a", startedAt: "2026-10-03T10:00:00.000Z" });
        await seedSteps(pool, "count-other", "count-a", ["completed", "completed", "completed"]);

        const entries = (await queryRunProgressByRuns(pool, ["count-r1", "count-r2"]))._unsafeUnwrap();

        expect(entries.map((entry) => [entry.runId, entry.doneSteps, entry.totalSteps])).toEqual([
            ["count-r2", 1, 2],
            ["count-r1", 2, 4],
        ]);
    });

    it("gives a null title for a plan of a different analysis", async () => {
        await seedAnalysis(pool, "scope-a");
        await seedAnalysis(pool, "scope-other");
        await seedPlan(pool, "pln-pscope001", "scope-other", { title: "Not mine" });
        await seedRun(pool, { runId: "pscope-r", analysisId: "scope-a", startedAt: "2026-10-01T10:00:00.000Z", planId: "pln-pscope001" });

        const [entry] = (await queryRunProgressByRuns(pool, ["pscope-r"]))._unsafeUnwrap();

        expect(entry?.runId).toBe("pscope-r");
        expect(entry?.planTitle).toBeNull();
    });

    it("orders the entries newest start first, and breaks a tie with the run id, descending", async () => {
        await seedAnalysis(pool, "order-a");
        await seedRun(pool, { runId: "order-r1", analysisId: "order-a", startedAt: "2026-10-01T10:00:00.000Z" });
        await seedRun(pool, { runId: "order-r2", analysisId: "order-a", startedAt: "2026-10-03T10:00:00.000Z" });
        await seedRun(pool, { runId: "order-r3", analysisId: "order-a", startedAt: "2026-10-03T10:00:00.000Z" });

        const entries = (await queryRunProgressByRuns(pool, ["order-r1", "order-r2", "order-r3"]))._unsafeUnwrap();

        expect(entries.map((entry) => entry.runId)).toEqual(["order-r3", "order-r2", "order-r1"]);
    });

    it("sends one query for a long list, and none for an empty list", async () => {
        const ids = Array.from({ length: 20 }, (_, index) => `pmany-${index}`);
        await seedAnalysis(pool, "pmany-a");
        for (const id of ids) await seedRun(pool, { runId: id, analysisId: "pmany-a", startedAt: "2026-10-01T10:00:00.000Z" });
        const counted = countingQuerier(pool);

        const entries = (await queryRunProgressByRuns(counted.querier, ids))._unsafeUnwrap();
        expect(entries).toHaveLength(20);
        expect(counted.calls()).toBe(1);

        expect((await queryRunProgressByRuns(counted.querier, []))._unsafeUnwrap()).toEqual([]);
        expect(counted.calls()).toBe(1);
    });
});

describe("queryRunsInFlightByAnalyses", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("runs_in_flight_by_analyses"));
    });
    afterAll(async () => {
        await drop();
    });

    it("gives the running runs of one person with the plan title and the step counts, and not a run of another person or a completed run", async () => {
        await seedAnalysis(pool, "flight-a1");
        await seedPlan(pool, "pln-flight001", "flight-a1", { title: " Pathway scan " });
        await seedRun(pool, {
            runId: "flight-own",
            analysisId: "flight-a1",
            startedAt: "2026-10-01T10:00:00.000Z",
            userId: "u1",
            planId: "pln-flight001",
            threadId: "flight-t1",
        });
        await seedSteps(pool, "flight-own", "flight-a1", ["completed", "running", "pending"]);
        await seedRun(pool, { runId: "flight-other", analysisId: "flight-a1", startedAt: "2026-10-01T11:00:00.000Z", userId: "u2" });
        await seedRun(pool, {
            runId: "flight-done",
            analysisId: "flight-a1",
            startedAt: "2026-10-01T12:00:00.000Z",
            userId: "u1",
            status: "completed",
            completedAt: "2026-10-01T13:00:00.000Z",
        });
        await seedRun(pool, { runId: "flight-nobody", analysisId: "flight-a1", startedAt: "2026-10-01T14:00:00.000Z" });

        const entries = (await queryRunsInFlightByAnalyses(pool, { analysisIds: ["flight-a1"], userId: "u1", limit: 10 }))._unsafeUnwrap();

        expect(entries).toEqual([
            {
                analysisId: "flight-a1",
                runId: "flight-own",
                status: "running",
                planTitle: "Pathway scan",
                doneSteps: 1,
                totalSteps: 3,
                startedAt: "2026-10-01T10:00:00.000Z",
                completedAt: null,
                usage: null,
                threadId: "flight-t1",
            },
        ]);
    });

    it("gives the running runs of each listed analysis newest start first, and breaks a tie with the run id, descending", async () => {
        await seedAnalysis(pool, "order-a1");
        await seedAnalysis(pool, "order-a2");
        await seedAnalysis(pool, "order-a3");
        await seedRun(pool, { runId: "order-r1", analysisId: "order-a1", startedAt: "2026-10-01T10:00:00.000Z" });
        await seedRun(pool, { runId: "order-r2", analysisId: "order-a2", startedAt: "2026-10-03T10:00:00.000Z" });
        await seedRun(pool, { runId: "order-r3", analysisId: "order-a1", startedAt: "2026-10-03T10:00:00.000Z" });
        await seedRun(pool, { runId: "order-outside", analysisId: "order-a3", startedAt: "2026-10-04T10:00:00.000Z" });

        const entries = (await queryRunsInFlightByAnalyses(pool, { analysisIds: ["order-a1", "order-a2"], limit: 10 }))._unsafeUnwrap();

        expect(entries.map((entry) => entry.runId)).toEqual(["order-r3", "order-r2", "order-r1"]);
    });

    it("bounds the result with the limit and gives the runs with the newest start, and clamps the limit to 1 to 200", async () => {
        await seedAnalysis(pool, "limit-a");
        for (const [index, id] of ["limit-r1", "limit-r2", "limit-r3"].entries()) {
            await seedRun(pool, { runId: id, analysisId: "limit-a", startedAt: `2026-10-0${index + 1}T10:00:00.000Z` });
        }

        const limited = (await queryRunsInFlightByAnalyses(pool, { analysisIds: ["limit-a"], limit: 2 }))._unsafeUnwrap();
        const zero = (await queryRunsInFlightByAnalyses(pool, { analysisIds: ["limit-a"], limit: 0 }))._unsafeUnwrap();
        const negative = (await queryRunsInFlightByAnalyses(pool, { analysisIds: ["limit-a"], limit: -5 }))._unsafeUnwrap();
        const large = (await queryRunsInFlightByAnalyses(pool, { analysisIds: ["limit-a"], limit: 1000 }))._unsafeUnwrap();

        expect(limited.map((entry) => entry.runId)).toEqual(["limit-r3", "limit-r2"]);
        expect(zero).toHaveLength(1);
        expect(negative).toHaveLength(1);
        expect(large).toHaveLength(3);
    });

    it("never matches a run with no user to a user id", async () => {
        await seedAnalysis(pool, "nouser-a");
        await seedRun(pool, { runId: "nouser-r", analysisId: "nouser-a", startedAt: "2026-10-01T10:00:00.000Z" });

        expect((await queryRunsInFlightByAnalyses(pool, { analysisIds: ["nouser-a"], userId: "u1", limit: 10 }))._unsafeUnwrap()).toEqual([]);
        expect((await queryRunsInFlightByAnalyses(pool, { analysisIds: ["nouser-a"], limit: 10 }))._unsafeUnwrap()).toHaveLength(1);
    });

    it("sends one query for a list of 20 analyses, and none for an empty list", async () => {
        const ids = Array.from({ length: 20 }, (_, index) => `fmany-${index}`);
        for (const id of ids) {
            await seedAnalysis(pool, id);
            await seedRun(pool, { runId: `${id}-r`, analysisId: id, startedAt: "2026-10-01T10:00:00.000Z", userId: "u1" });
        }
        const counted = countingQuerier(pool);

        const entries = (await queryRunsInFlightByAnalyses(counted.querier, { analysisIds: ids, userId: "u1", limit: 50 }))._unsafeUnwrap();
        expect(entries).toHaveLength(20);
        expect(counted.calls()).toBe(1);

        expect((await queryRunsInFlightByAnalyses(counted.querier, { analysisIds: [], limit: 50 }))._unsafeUnwrap()).toEqual([]);
        expect(counted.calls()).toBe(1);
    });
});

describe("queryRunsEndedSince", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("runs_ended_since"));
    });
    afterAll(async () => {
        await drop();
    });

    const since = "2026-10-05T00:00:00.000Z";

    it("gives the terminal runs that ended at or after the time, newest completion first, and no run that ended before it", async () => {
        await seedAnalysis(pool, "since-a1");
        await seedAnalysis(pool, "since-a2");
        await seedRun(pool, {
            runId: "since-old",
            analysisId: "since-a1",
            startedAt: "2026-10-04T10:00:00.000Z",
            status: "completed",
            completedAt: "2026-10-04T11:00:00.000Z",
        });
        await seedRun(pool, { runId: "since-edge", analysisId: "since-a1", startedAt: "2026-10-04T23:00:00.000Z", status: "completed", completedAt: since });
        await seedRun(pool, {
            runId: "since-new",
            analysisId: "since-a2",
            startedAt: "2026-10-05T01:00:00.000Z",
            status: "failed",
            completedAt: "2026-10-05T02:00:00.000Z",
        });

        const entries = (await queryRunsEndedSince(pool, { since, limit: 10 }))._unsafeUnwrap();

        expect(entries).toEqual([
            { analysisId: "since-a2", runId: "since-new", status: "failed", completedAt: "2026-10-05T02:00:00.000Z" },
            { analysisId: "since-a1", runId: "since-edge", status: "completed", completedAt: since },
        ]);
    });

    it("gives each terminal status, and no run that still runs", async () => {
        await seedAnalysis(pool, "status-a");
        const statuses = ["completed", "partial", "failed", "canceled", "running"];
        for (const [index, status] of statuses.entries()) {
            await seedRun(pool, {
                runId: `status-${status}`,
                analysisId: "status-a",
                startedAt: "2026-10-06T00:00:00.000Z",
                status,
                completedAt: `2026-10-06T0${index}:00:00.000Z`,
            });
        }

        const entries = (await queryRunsEndedSince(pool, { since: "2026-10-06T00:00:00.000Z", limit: 10 }))._unsafeUnwrap();

        expect(entries.map((entry) => entry.status)).toEqual(["canceled", "failed", "partial", "completed"]);
    });

    it("bounds the result with the limit, and breaks a tie of the completion time with the run id, descending", async () => {
        await seedAnalysis(pool, "limit-a");
        for (const id of ["limit-r1", "limit-r2", "limit-r3", "limit-r4", "limit-r5"]) {
            await seedRun(pool, {
                runId: id,
                analysisId: "limit-a",
                startedAt: "2026-10-08T00:00:00.000Z",
                status: "completed",
                completedAt: "2026-10-08T01:00:00.000Z",
            });
        }

        const entries = (await queryRunsEndedSince(pool, { since: "2026-10-08T00:00:00.000Z", limit: 2 }))._unsafeUnwrap();

        expect(entries.map((entry) => entry.runId)).toEqual(["limit-r5", "limit-r4"]);
    });

    it("sends one query", async () => {
        const counted = countingQuerier(pool);

        (await queryRunsEndedSince(counted.querier, { since, limit: 5 }))._unsafeUnwrap();
        expect(counted.calls()).toBe(1);
    });
});

describe("the usage of a run in the run summaries", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("run_summary_usage"));
    });
    afterAll(async () => {
        await drop();
    });

    it("sums each field over the step rows and leaves a field that no row reported absent, in the three reads", async () => {
        await seedAnalysis(pool, "usage-a");
        await seedRun(pool, { runId: "usage-r", analysisId: "usage-a", startedAt: "2026-10-01T10:00:00.000Z" });
        await seedStepUsage(pool, "usage-r", "usage-a", "s0", "completed", JSON.stringify({ inputTokens: 100 }));
        await seedStepUsage(pool, "usage-r", "usage-a", "s1", "blocked", JSON.stringify({ inputTokens: 50, outputTokens: 20 }));
        await seedStepUsage(pool, "usage-r", "usage-a", "s2", "running", null);

        const latest = (await queryLatestRunsByAnalyses(pool, ["usage-a"]))._unsafeUnwrap();
        const progress = (await queryRunProgressByRuns(pool, ["usage-r"]))._unsafeUnwrap();
        const inFlight = (await queryRunsInFlightByAnalyses(pool, { analysisIds: ["usage-a"], limit: 10 }))._unsafeUnwrap();

        const expected = { inputTokens: 150, outputTokens: 20 };
        expect(latest.map((entry) => entry.usage)).toEqual([expected]);
        expect(progress.map((entry) => entry.usage)).toEqual([expected]);
        expect(inFlight.map((entry) => entry.usage)).toEqual([expected]);
        expect(Object.keys(latest[0]?.usage ?? {}).sort()).toEqual(["inputTokens", "outputTokens"]);
    });

    it("sums every field of the rollup", async () => {
        await seedAnalysis(pool, "all-a");
        await seedRun(pool, { runId: "all-r", analysisId: "all-a", startedAt: "2026-10-01T10:00:00.000Z" });
        const rollup = { inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 3, cacheReadInputTokens: 4, reasoningTokens: 5 };
        await seedStepUsage(pool, "all-r", "all-a", "s0", "completed", JSON.stringify(rollup));
        await seedStepUsage(pool, "all-r", "all-a", "s1", "completed", JSON.stringify(rollup));

        const [entry] = (await queryRunProgressByRuns(pool, ["all-r"]))._unsafeUnwrap();

        expect(entry?.usage).toEqual({
            inputTokens: 2,
            outputTokens: 4,
            cacheCreationInputTokens: 6,
            cacheReadInputTokens: 8,
            reasoningTokens: 10,
        });
    });

    it("gives null, never an all-zero rollup, for a run whose rows reported no usage", async () => {
        await seedAnalysis(pool, "none-a");
        await seedRun(pool, { runId: "none-r", analysisId: "none-a", startedAt: "2026-10-01T10:00:00.000Z" });
        await seedStepUsage(pool, "none-r", "none-a", "s0", "completed", null);
        await seedStepUsage(pool, "none-r", "none-a", "s1", "completed", "{}");
        await seedRun(pool, { runId: "empty-r", analysisId: "none-a", startedAt: "2026-10-02T10:00:00.000Z" });

        const entries = (await queryRunProgressByRuns(pool, ["none-r", "empty-r"]))._unsafeUnwrap();

        expect(entries.map((entry) => [entry.runId, entry.usage])).toEqual([
            ["empty-r", null],
            ["none-r", null],
        ]);
    });

    it("reads a malformed stored usage as not reported and keeps the read of the list", async () => {
        await seedAnalysis(pool, "bad-a");
        await seedRun(pool, { runId: "bad-r", analysisId: "bad-a", startedAt: "2026-10-01T10:00:00.000Z" });
        await seedStepUsage(pool, "bad-r", "bad-a", "s0", "completed", JSON.stringify({ inputTokens: "many", outputTokens: [1], reasoningTokens: null }));
        await seedStepUsage(pool, "bad-r", "bad-a", "s1", "completed", JSON.stringify("text"));
        await seedStepUsage(pool, "bad-r", "bad-a", "s2", "completed", JSON.stringify([1, 2]));
        await seedStepUsage(pool, "bad-r", "bad-a", "s3", "completed", JSON.stringify({ inputTokens: 7 }));
        await seedRun(pool, { runId: "bad-ok", analysisId: "bad-a", startedAt: "2026-10-02T10:00:00.000Z" });
        await seedStepUsage(pool, "bad-ok", "bad-a", "s0", "completed", JSON.stringify({ outputTokens: 9 }));

        const entries = (await queryRunProgressByRuns(pool, ["bad-r", "bad-ok"]))._unsafeUnwrap();

        expect(entries.map((entry) => [entry.runId, entry.usage])).toEqual([
            ["bad-ok", { outputTokens: 9 }],
            ["bad-r", { inputTokens: 7 }],
        ]);
    });
});

describe("queryDatasetTotalsByAnalyses", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    function stepItem(path: string, dataset: FolderDatasetKind | null, members = 0): ItemOf<"step"> {
        const origin = {
            by: "step",
            runId: "r1",
            stepId: "s1",
            stepTitle: "Step",
            role: "output",
            hash: "h",
            artifactType: "output",
            template: null,
            linkTarget: null,
        } as const;
        const facts = { path, sizeBytes: 1, format: null, columns: null, origin };
        if (dataset === null) return { ...facts, kind: "file" };
        const shape = dataset === "dicom" ? { dataset, anySliceName: false } : { dataset };
        return { ...facts, ...shape, kind: "dataset", members };
    }

    async function stepItems(analysisId: string, items: readonly ItemOf<"step">[]): Promise<void> {
        (await upsertStepItems(pool, { kind: "analysis", analysisId, projectId: "P" }, items))._unsafeUnwrap();
    }

    async function listedStore(owner: WriteOwner, path: string): Promise<void> {
        (
            await upsertListedItems(pool, owner, [
                {
                    path,
                    sizeBytes: 1,
                    format: "zarr",
                    columns: null,
                    version: "v1",
                    modifiedAt: "2026-12-01T00:00:00.000Z",
                    fileKey: null,
                    kind: "dataset",
                    dataset: "zarr",
                    members: 500,
                },
            ])
        )._unsafeUnwrap();
    }

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("metrics_datasets"));
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('d1', 'pending')");
        await stepItems("one-store", [stepItem("cells.zarr", "zarr", 1000), ...["a.csv", "b.csv", "c.csv"].map((path) => stepItem(path, null))]);
        await stepItems("two-kinds", [stepItem("matrix", "10x", 3), stepItem("series", "dicom", 40)]);
        await stepItems("tables", [stepItem("a.csv", null)]);
        await listedStore({ kind: "analysis", analysisId: "tables", projectId: "P" }, "data/inputs/in.zarr");
        await listedStore({ kind: "index_root", indexRootId: "d1" }, "drive.zarr");
    });

    afterAll(async () => {
        await drop();
    });

    it("gives the datasets of a store beside tables, and the files of the store", async () => {
        const totals = (await queryDatasetTotalsByAnalyses(pool, ["one-store"]))._unsafeUnwrap();

        expect(totals).toEqual([{ analysisId: "one-store", datasets: 1, files: 1000 }]);
    });

    it("gives an entry for each analysis with a dataset, and none for one without, in one statement", async () => {
        const { querier, calls } = countingQuerier(pool);

        const totals = (await queryDatasetTotalsByAnalyses(querier, ["one-store", "two-kinds", "tables", "unknown"]))._unsafeUnwrap();

        expect(totals.sort((a, b) => a.analysisId.localeCompare(b.analysisId))).toEqual([
            { analysisId: "one-store", datasets: 1, files: 1000 },
            { analysisId: "two-kinds", datasets: 2, files: 43 },
        ]);
        expect(calls()).toBe(1);
    });

    it("counts no dataset that no step wrote", async () => {
        const totals = (await queryDatasetTotalsByAnalyses(pool, ["tables", "d1"]))._unsafeUnwrap();

        expect(totals).toEqual([]);
    });

    it("sends no statement for an empty list", async () => {
        const { querier, calls } = countingQuerier(pool);

        expect((await queryDatasetTotalsByAnalyses(querier, []))._unsafeUnwrap()).toEqual([]);
        expect(calls()).toBe(0);
    });

    it("gives a sum of the files past the range of a 32-bit integer", async () => {
        await stepItems("large", [stepItem("first.zarr", "zarr", 2_000_000_000), stepItem("second.zarr", "zarr", 2_000_000_000)]);

        const totals = (await queryDatasetTotalsByAnalyses(pool, ["large"]))._unsafeUnwrap();

        expect(totals).toEqual([{ analysisId: "large", datasets: 2, files: 4_000_000_000 }]);
    });

    it("sends one statement for 1,001 ids, and gives an analysis one entry", async () => {
        const unknown = Array.from({ length: 998 }, (_, i) => `unknown-${i}`);
        const ids = ["one-store", ...unknown, "two-kinds", "one-store"];
        const { querier, calls } = countingQuerier(pool);

        const totals = (await queryDatasetTotalsByAnalyses(querier, ids))._unsafeUnwrap();

        expect(ids).toHaveLength(1001);
        expect(totals.map((total) => total.analysisId).sort()).toEqual(["one-store", "two-kinds"]);
        expect(calls()).toBe(1);
    });
});
