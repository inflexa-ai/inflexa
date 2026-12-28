/**
 * The migration that starts a run with its row (`20261222160000_start_a_run_with_its_row`), run on the rows that the
 * earlier release wrote: a `running` run with no live workflow ends as `canceled` with its running steps, a run that the
 * end of the earlier release wrote as `failed` becomes `canceled`, and the retry attempts and the columns of the
 * dispatch token go.
 *
 * Each test runs in a database of its own, thus it gives the database its own `dbos.workflow_status`, or none.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { makeWorkflowTable, newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { initCortexState } from "../init.js";
import { RELEASE_END_REASON } from "../migrations/20261216120000_end_the_workflows_of_the_earlier_release.js";
import { insertRun, queryRun } from "../runs.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261222150000_guard_the_leases_with_an_object";
/** The last migration before `20261216120000_end_the_workflows_of_the_earlier_release`. */
const BEFORE_THE_END_OF_THE_RELEASE = "20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version";
const STEP_STARTED = "2026-12-01T00:00:00.000Z";
const ENDED = ["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"] as const;
const LIVE = ["PENDING", "ENQUEUED", "DELAYED", "SUSPENDED"] as const;

let database: OwnDatabase;

beforeEach(async () => {
    database = await newDatabase();
    await migrateTo(database.pool, PREVIOUS);
});

afterEach(async () => {
    await database.drop();
});

type EarlierRun = { id: string; status?: "running" | "completed" | "failed"; error?: string; claimed?: boolean };

async function seedRuns(pool: Pool, runs: readonly EarlierRun[]): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at, error, dispatch_token, claimed_token)
         SELECT seeded.id, 'a1', 'executeAnalysis', seeded.status, '2026-12-01T00:00:00.000Z', seeded.error,
                seeded.token, CASE WHEN seeded.claimed THEN seeded.token END
         FROM (SELECT *, gen_random_uuid() AS token
               FROM unnest($1::text[], $2::text[], $3::text[], $4::boolean[]) AS t(id, status, error, claimed)) AS seeded`,
        [runs.map((r) => r.id), runs.map((r) => r.status ?? "running"), runs.map((r) => r.error ?? null), runs.map((r) => r.claimed ?? false)],
    );
}

async function seedWorkflows(pool: Pool, workflows: readonly (readonly [id: string, status: string])[]): Promise<void> {
    await pool.query(
        `INSERT INTO dbos.workflow_status (workflow_uuid, name, status)
         SELECT w.id, 'executeAnalysis', w.status FROM unnest($1::text[], $2::text[]) AS w(id, status)`,
        [workflows.map(([id]) => id), workflows.map(([, status]) => status)],
    );
}

async function seedSteps(pool: Pool, steps: readonly (readonly [runId: string, stepId: string, status: string])[]): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status, started_at)
         SELECT s.run_id, s.step_id, 'a1', 0, 'runner', s.status, $4
         FROM unnest($1::text[], $2::text[], $3::text[]) AS s(run_id, step_id, status)`,
        [steps.map(([runId]) => runId), steps.map(([, stepId]) => stepId), steps.map(([, , status]) => status), STEP_STARTED],
    );
}

type StepOutcome = { run_id: string; step_id: string; status: string; error: string | null; completed_at: string | null; duration_ms: string | null };

async function stepsOf(pool: Pool): Promise<StepOutcome[]> {
    const { rows } = await pool.query<StepOutcome>(
        `SELECT run_id, step_id, status, error, completed_at, duration_ms FROM cortex_step_executions ORDER BY run_id, step_id`,
    );
    return rows;
}

async function outcomeOf(pool: Pool, runId: string): Promise<{ status: string; error: string | null; ended: boolean } | null> {
    const run = (await queryRun(pool, runId))._unsafeUnwrap();
    return run === null ? null : { status: run.status, error: run.error, ended: run.completedAt !== null };
}

/** Each column of a run that the migration under test keeps, but the status. */
async function columnsButTheStatus(pool: Pool, runId: string): Promise<unknown> {
    const { rows } = await pool.query<{ columns: unknown }>(
        `SELECT to_jsonb(r) - ARRAY['status', 'dispatch_token', 'claimed_token', 'approved_at', 'about_line'] AS columns FROM cortex_runs r WHERE run_id = $1`,
        [runId],
    );
    return rows[0]?.columns;
}

/** Give the database a `running` run of the earlier release, before the migration that ends it. */
async function seedRunBeforeTheEndOfTheRelease(runId: string): Promise<void> {
    await database.drop();
    database = await newDatabase();
    await migrateTo(database.pool, BEFORE_THE_END_OF_THE_RELEASE);
    await database.pool.query(
        `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at)
         VALUES ($1, 'a1', 'executeAnalysis', 'running', '2026-12-01T00:00:00.000Z')`,
        [runId],
    );
}

const CANCELED = { status: "canceled", error: RELEASE_END_REASON, ended: true };
const RUNNING = { status: "running", error: null, ended: false };

describe("the migration that starts a run with its row", () => {
    it("cancels a running run with no workflow, and one with an ended workflow", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await seedRuns(pool, [{ id: "no-workflow" }, ...ENDED.map((status) => ({ id: status, claimed: status === "ERROR" }))]);
        await seedWorkflows(
            pool,
            ENDED.map((status) => [status, status] as const),
        );

        await initCortexState(pool);

        for (const id of ["no-workflow", ...ENDED]) expect(await outcomeOf(pool, id)).toEqual(CANCELED);
    });

    it("keeps a running run with a live workflow", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await seedRuns(
            pool,
            LIVE.map((status) => ({ id: status, claimed: status === "PENDING" })),
        );
        await seedWorkflows(
            pool,
            LIVE.map((status) => [status, status] as const),
        );

        await initCortexState(pool);

        for (const id of LIVE) expect(await outcomeOf(pool, id)).toEqual(RUNNING);
    });

    it("cancels the running steps of each run that it cancels, and changes no other step", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await seedRuns(pool, [{ id: "ended" }, { id: "live" }]);
        await seedWorkflows(pool, [
            ["ended", "ERROR"],
            ["live", "PENDING"],
        ]);
        await seedSteps(pool, [
            ["ended", "done", "completed"],
            ["ended", "open", "running"],
            ["live", "open", "running"],
        ]);

        await initCortexState(pool);

        const completedAt = (await queryRun(pool, "ended"))._unsafeUnwrap()?.completedAt ?? "";
        const untouched = { error: null, completed_at: null, duration_ms: null };
        expect(await stepsOf(pool)).toEqual([
            { run_id: "ended", step_id: "done", status: "completed", ...untouched },
            {
                run_id: "ended",
                step_id: "open",
                status: "canceled",
                error: RELEASE_END_REASON,
                completed_at: completedAt,
                duration_ms: String(Date.parse(completedAt) - Date.parse(STEP_STARTED)),
            },
            { run_id: "live", step_id: "open", status: "running", ...untouched },
        ]);
    });

    it("keeps the outcome of a run that already ended", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await seedRuns(pool, [
            { id: "completed", status: "completed" },
            { id: "failed", status: "failed", error: "budget_exceeded" },
        ]);

        await initCortexState(pool);

        expect(await outcomeOf(pool, "completed")).toEqual({ status: "completed", error: null, ended: false });
        expect(await outcomeOf(pool, "failed")).toEqual({ status: "failed", error: "budget_exceeded", ended: false });
    });

    it("cancels each running run of a database with no table of workflows", async () => {
        const { pool } = database;
        await seedRuns(pool, [{ id: "r1" }, { id: "r2", claimed: true }, { id: "done", status: "completed" }]);

        await initCortexState(pool);

        expect(await outcomeOf(pool, "r1")).toEqual(CANCELED);
        expect(await outcomeOf(pool, "r2")).toEqual(CANCELED);
        expect(await outcomeOf(pool, "done")).toEqual({ status: "completed", error: null, ended: false });
    });

    it("cancels a run that an earlier start ended as failed, and changes no other column", async () => {
        await seedRunBeforeTheEndOfTheRelease("released");
        const { pool } = database;
        await migrateTo(pool, PREVIOUS);
        expect(await outcomeOf(pool, "released")).toEqual({ status: "failed", error: RELEASE_END_REASON, ended: true });
        const before = await columnsButTheStatus(pool, "released");

        await initCortexState(pool);

        expect(await outcomeOf(pool, "released")).toEqual(CANCELED);
        expect(await columnsButTheStatus(pool, "released")).toEqual(before);
    });

    it("cancels a run that the same start ended as failed", async () => {
        await seedRunBeforeTheEndOfTheRelease("released");
        const { pool } = database;

        await initCortexState(pool);

        expect(await outcomeOf(pool, "released")).toEqual(CANCELED);
    });

    it("drops the table of the retry attempts and the columns of the dispatch, and keeps the runs writable", async () => {
        const { pool } = database;
        await seedRuns(pool, [{ id: "retried", status: "failed", claimed: true }]);
        await pool.query(
            `INSERT INTO cortex_retry_attempts (attempt_id, run_id, source_run_id, org_id, project_id)
             VALUES (gen_random_uuid(), 'retried', 'source', 'org-1', 'p-1')`,
        );

        await initCortexState(pool);

        const { rows } = await pool.query<{ attempts: string | null; columns: string[] }>(
            `SELECT to_regclass('cortex_retry_attempts')::text AS attempts,
                    ARRAY(SELECT column_name::text FROM information_schema.columns
                          WHERE table_schema = current_schema() AND table_name = 'cortex_runs'
                            AND column_name IN ('dispatch_token', 'claimed_token')) AS columns`,
        );
        expect(rows).toEqual([{ attempts: null, columns: [] }]);
        (await insertRun(pool, { runId: "after", analysisId: "a1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        expect(await outcomeOf(pool, "after")).toEqual(RUNNING);
    });
});
