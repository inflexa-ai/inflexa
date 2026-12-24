import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { forgetMigrationsFrom } from "./migration-replay.js";
import { upsertAnalysis } from "../analyses.js";
import { initCortexState } from "../init.js";
import { insertPlan } from "../plans.js";
import {
    insertRun,
    queryActiveRun,
    queryActiveRunsByAnalysis,
    queryNonTerminalRunsByAnalysis,
    queryRun,
    queryRunsByAnalysis,
    queryRunsByThread,
    queryRunsForInspection,
    updateRunStatus,
} from "../runs.js";
import type { CortexRunRow } from "../schema.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("retried-from-run"));
});

afterEach(async () => {
    await drop();
});

async function retriedFromColumn(): Promise<{ data_type: string; is_nullable: string } | undefined> {
    const { rows } = await pool.query<{ data_type: string; is_nullable: string }>(
        `SELECT data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'cortex_runs' AND column_name = 'retried_from_run_id'`,
    );
    return rows[0];
}

async function retriedFromIndex(): Promise<string | undefined> {
    const { rows } = await pool.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
          WHERE schemaname = current_schema() AND tablename = 'cortex_runs' AND indexname = 'idx_cortex_runs_retried_from'`,
    );
    return rows[0]?.indexdef;
}

async function retriedFromForeignKey(): Promise<{ target: string; on_delete: string } | undefined> {
    const { rows } = await pool.query<{ target: string; on_delete: string }>(
        `SELECT c.confrelid::regclass::text AS target, c.confdeltype::text AS on_delete
           FROM pg_constraint c
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
          WHERE c.contype = 'f'
            AND c.conrelid = 'cortex_runs'::regclass
            AND a.attname = 'retried_from_run_id'`,
    );
    return rows[0];
}

async function failedRun(runId: string, fields: { threadId?: string; planId?: string } = {}): Promise<void> {
    (await insertRun(pool, { runId, analysisId: "a1", workflowName: "executeAnalysis", ...fields }))._unsafeUnwrap();
    (await updateRunStatus(pool, runId, "failed", "boom"))._unsafeUnwrap();
}

describe("the migration that links a retry run to its failed run", () => {
    it("adds a nullable text column that references a run and becomes null when that run goes", async () => {
        expect(await retriedFromColumn()).toEqual({ data_type: "text", is_nullable: "YES" });
        // confdeltype 'n' is ON DELETE SET NULL.
        expect(await retriedFromForeignKey()).toEqual({ target: "cortex_runs", on_delete: "n" });
    });

    it("indexes the column only where it holds a link", async () => {
        const definition = await retriedFromIndex();
        expect(definition).toContain("(retried_from_run_id)");
        expect(definition).toContain("WHERE (retried_from_run_id IS NOT NULL)");
    });

    it("adds the column and the index to a database that predates them, over rows that it leaves standing", async () => {
        await pool.query("DROP INDEX idx_cortex_runs_retried_from");
        await pool.query("ALTER TABLE cortex_runs DROP COLUMN retried_from_run_id");
        await pool.query(
            `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at)
             VALUES ('r-legacy', 'a1', 'executeAnalysis', 'failed', NOW())`,
        );
        expect(await retriedFromColumn()).toBeUndefined();
        await forgetMigrationsFrom(pool, "20261217140000_link_retried_runs");

        await initCortexState(pool);

        expect(await retriedFromColumn()).toEqual({ data_type: "text", is_nullable: "YES" });
        expect(await retriedFromIndex()).toContain("WHERE (retried_from_run_id IS NOT NULL)");
        expect((await queryRun(pool, "r-legacy"))._unsafeUnwrap()?.retriedFromRunId).toBeNull();
    });

    it("changes nothing on a second run", async () => {
        const column = await retriedFromColumn();
        const index = await retriedFromIndex();
        await forgetMigrationsFrom(pool, "20261217140000_link_retried_runs");

        await initCortexState(pool);

        expect(await retriedFromColumn()).toEqual(column);
        expect(await retriedFromIndex()).toEqual(index);
    });
});

describe("the write of the link of a retry run", () => {
    it("persists the failed run that insertRun receives, and gives null for a run that is no retry", async () => {
        await failedRun("r-failed");
        (await insertRun(pool, { runId: "r-retry", analysisId: "a1", workflowName: "executeAnalysis", retriedFromRunId: "r-failed" }))._unsafeUnwrap();

        expect((await queryRun(pool, "r-retry"))._unsafeUnwrap()?.retriedFromRunId).toBe("r-failed");
        expect((await queryRun(pool, "r-failed"))._unsafeUnwrap()?.retriedFromRunId).toBeNull();
    });

    it("writes null when insertRun receives an explicit null", async () => {
        (await insertRun(pool, { runId: "r-null", analysisId: "a1", workflowName: "executeAnalysis", retriedFromRunId: null }))._unsafeUnwrap();

        expect((await queryRun(pool, "r-null"))._unsafeUnwrap()?.retriedFromRunId).toBeNull();
    });

    it("refuses a link to a run that does not exist as a constraint violation, and writes no row", async () => {
        const inserted = await insertRun(pool, { runId: "r-orphan", analysisId: "a1", workflowName: "executeAnalysis", retriedFromRunId: "r-missing" });
        expect(inserted._unsafeUnwrapErr()).toMatchObject({
            type: "constraint_violation",
            op: "runs.insertRun",
            constraint: "cortex_runs_retried_from_run_id_fkey",
        });

        expect((await queryRun(pool, "r-orphan"))._unsafeUnwrap()).toBeNull();
    });

    it("sets the link to null when the failed run is deleted, and keeps the retry run", async () => {
        await failedRun("r-failed");
        (await insertRun(pool, { runId: "r-retry", analysisId: "a1", workflowName: "executeAnalysis", retriedFromRunId: "r-failed" }))._unsafeUnwrap();

        await pool.query("DELETE FROM cortex_runs WHERE run_id = 'r-failed'");

        const retry = (await queryRun(pool, "r-retry"))._unsafeUnwrap();
        expect(retry?.runId).toBe("r-retry");
        expect(retry?.retriedFromRunId).toBeNull();
    });
});

describe("the read of the link on each query that gives run rows", () => {
    let planId: string;

    beforeEach(async () => {
        (await upsertAnalysis(pool, "a1", null))._unsafeUnwrap();
        planId = (await insertPlan(pool, { analysisId: "a1", plan: { steps: [] } }))._unsafeUnwrap();
        await failedRun("r-failed", { threadId: "t1", planId });
        (
            await insertRun(pool, {
                runId: "r-retry",
                analysisId: "a1",
                threadId: "t1",
                workflowName: "executeAnalysis",
                planId,
                retriedFromRunId: "r-failed",
                startedAt: new Date(Date.now() + 1000).toISOString(),
            })
        )._unsafeUnwrap();
    });

    const links = (rows: readonly { runId: string; retriedFromRunId: string | null }[]): Record<string, string | null> =>
        Object.fromEntries(rows.map((row) => [row.runId, row.retriedFromRunId]));

    it("gives the link from queryRun", async () => {
        expect((await queryRun(pool, "r-retry"))._unsafeUnwrap()?.retriedFromRunId).toBe("r-failed");
    });

    it("gives the link from queryActiveRun", async () => {
        expect((await queryActiveRun(pool, "a1", planId))._unsafeUnwrap()?.retriedFromRunId).toBe("r-failed");
    });

    it("gives the link from queryActiveRunsByAnalysis, with and without an analysis", async () => {
        expect(links((await queryActiveRunsByAnalysis(pool, "a1"))._unsafeUnwrap())).toEqual({ "r-retry": "r-failed" });
        expect(links((await queryActiveRunsByAnalysis(pool, undefined))._unsafeUnwrap())).toEqual({ "r-retry": "r-failed" });
    });

    it("gives the link from queryRunsByAnalysis", async () => {
        expect(links((await queryRunsByAnalysis(pool, "a1"))._unsafeUnwrap())).toEqual({ "r-retry": "r-failed", "r-failed": null });
    });

    it("gives the link from queryNonTerminalRunsByAnalysis", async () => {
        const page = (await queryNonTerminalRunsByAnalysis(pool, "a1"))._unsafeUnwrap();
        expect(links(page.runs)).toEqual({ "r-retry": "r-failed" });
    });

    it("gives the link from queryRunsForInspection", async () => {
        const page = (await queryRunsForInspection(pool, "a1"))._unsafeUnwrap();
        expect(links(page.runs)).toEqual({ "r-retry": "r-failed", "r-failed": null });
    });

    it("gives the link from queryRunsByThread", async () => {
        expect(links((await queryRunsByThread(pool, "a1", "t1"))._unsafeUnwrap())).toEqual({ "r-retry": "r-failed", "r-failed": null });
    });
});

describe("the newest retry that each read of a run row gives", () => {
    const SOURCE = { runId: "r-source", analysisId: "a1", threadId: "t1", workflowName: "executeAnalysis" };
    let planId: string;

    beforeEach(async () => {
        (await upsertAnalysis(pool, "a1", null))._unsafeUnwrap();
        planId = (await insertPlan(pool, { analysisId: "a1", plan: { steps: [] } }))._unsafeUnwrap();
        // The source stays `running`, thus the reads of the active runs give it too.
        (await insertRun(pool, { ...SOURCE, planId }))._unsafeUnwrap();
    });

    /** A retry with no plan, thus it takes no slot of the active run of the plan of its source. */
    async function retry(runId: string, startedAt: string, userId?: string): Promise<void> {
        (
            await insertRun(pool, { runId, analysisId: "a1", workflowName: "executeAnalysis", retriedFromRunId: SOURCE.runId, startedAt, userId })
        )._unsafeUnwrap();
    }

    async function sourceThroughEachRead(): Promise<Record<string, CortexRunRow["retriedBy"] | undefined>> {
        const reads: Record<string, readonly (CortexRunRow | null)[]> = {
            queryRun: [(await queryRun(pool, SOURCE.runId))._unsafeUnwrap()],
            queryRunOfAnalysis: [(await queryRun(pool, SOURCE.runId, { analysisId: "a1" }))._unsafeUnwrap()],
            queryActiveRun: [(await queryActiveRun(pool, "a1", planId))._unsafeUnwrap()],
            queryActiveRunsByAnalysis: (await queryActiveRunsByAnalysis(pool, "a1"))._unsafeUnwrap(),
            queryActiveRunsOfEachAnalysis: (await queryActiveRunsByAnalysis(pool, undefined))._unsafeUnwrap(),
            queryRunsByAnalysis: (await queryRunsByAnalysis(pool, "a1"))._unsafeUnwrap(),
            queryNonTerminalRunsByAnalysis: (await queryNonTerminalRunsByAnalysis(pool, "a1"))._unsafeUnwrap().runs,
            queryRunsForInspection: (await queryRunsForInspection(pool, "a1"))._unsafeUnwrap().runs,
            queryRunsByThread: (await queryRunsByThread(pool, "a1", "t1"))._unsafeUnwrap(),
        };
        return Object.fromEntries(Object.entries(reads).map(([name, rows]) => [name, rows.find((row) => row?.runId === SOURCE.runId)?.retriedBy]));
    }

    function eachRead(retriedBy: CortexRunRow["retriedBy"]): Record<string, CortexRunRow["retriedBy"]> {
        return {
            queryRun: retriedBy,
            queryRunOfAnalysis: retriedBy,
            queryActiveRun: retriedBy,
            queryActiveRunsByAnalysis: retriedBy,
            queryActiveRunsOfEachAnalysis: retriedBy,
            queryRunsByAnalysis: retriedBy,
            queryNonTerminalRunsByAnalysis: retriedBy,
            queryRunsForInspection: retriedBy,
            queryRunsByThread: retriedBy,
        };
    }

    it("gives null for a run with no retry", async () => {
        expect(await sourceThroughEachRead()).toEqual(eachRead(null));
    });

    it("gives null when the only run that names the source is of a different analysis", async () => {
        (
            await insertRun(pool, { runId: "r-foreign", analysisId: "a2", workflowName: "executeAnalysis", retriedFromRunId: SOURCE.runId, userId: "u2" })
        )._unsafeUnwrap();

        expect(await sourceThroughEachRead()).toEqual({ ...eachRead(null), queryActiveRunsOfEachAnalysis: null });
    });

    it("gives the retry and its person, and null on the retry itself", async () => {
        await retry("r-first", "2030-01-01T00:00:00.000Z", "u2");

        expect(await sourceThroughEachRead()).toEqual(eachRead({ runId: "r-first", userId: "u2" }));
        expect((await queryRun(pool, "r-first"))._unsafeUnwrap()?.retriedBy).toBeNull();
    });

    it("gives the retry that started last of two", async () => {
        await retry("r-b", "2030-01-01T00:00:00.000Z", "u2");
        await retry("r-a", "2030-01-02T00:00:00.000Z", "u3");

        expect(await sourceThroughEachRead()).toEqual(eachRead({ runId: "r-a", userId: "u3" }));
    });

    it("gives the highest run id on a tie of start times, and a null person", async () => {
        await retry("r-b", "2030-01-01T00:00:00.000Z");
        await retry("r-a", "2030-01-01T00:00:00.000Z", "u2");

        expect(await sourceThroughEachRead()).toEqual(eachRead({ runId: "r-b", userId: null }));
    });
});
