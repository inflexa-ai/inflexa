import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { initCortexState } from "../init.js";
import { insertRun } from "../runs.js";
import { forgetMigrationsFrom } from "./migration-replay.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("reused-step-runs"));
});

afterEach(async () => {
    await drop();
});

async function reusedFromColumn(): Promise<{ data_type: string; is_nullable: string } | undefined> {
    const { rows } = await pool.query<{ data_type: string; is_nullable: string }>(
        `SELECT data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'cortex_step_executions' AND column_name = 'reused_from_run_id'`,
    );
    return rows[0];
}

async function reusedFromForeignKey(): Promise<{ target: string; on_delete: string } | undefined> {
    const { rows } = await pool.query<{ target: string; on_delete: string }>(
        `SELECT c.confrelid::regclass::text AS target, c.confdeltype::text AS on_delete
           FROM pg_constraint c
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
          WHERE c.contype = 'f'
            AND c.conrelid = 'cortex_step_executions'::regclass
            AND a.attname = 'reused_from_run_id'`,
    );
    return rows[0];
}

async function reusedFromIndex(): Promise<string | undefined> {
    const { rows } = await pool.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
          WHERE schemaname = current_schema() AND tablename = 'cortex_step_executions' AND indexname = 'idx_cortex_step_executions_reused_from'`,
    );
    return rows[0]?.indexdef;
}

describe("the migration that records the run that ran a reused step", () => {
    it("adds a nullable text column that references a run and becomes null when that run goes", async () => {
        expect(await reusedFromColumn()).toEqual({ data_type: "text", is_nullable: "YES" });
        // confdeltype 'n' is ON DELETE SET NULL.
        expect(await reusedFromForeignKey()).toEqual({ target: "cortex_runs", on_delete: "n" });
    });

    it("indexes the column only where it holds a link, for the lookup of the delete of a run", async () => {
        const definition = await reusedFromIndex();
        expect(definition).toContain("(reused_from_run_id)");
        expect(definition).toContain("WHERE (reused_from_run_id IS NOT NULL)");
    });

    it("sets the column of a step to null when the run that ran it is deleted", async () => {
        (await insertRun(pool, { runId: "r-source", analysisId: "a1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        await pool.query(
            `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status, reused_from_run_id)
             VALUES ('r-retry', 's1', 'a1', 0, 'analyst', 'completed', 'r-source')`,
        );

        await pool.query("DELETE FROM cortex_runs WHERE run_id = 'r-source'");

        const { rows } = await pool.query<{ reused_from_run_id: string | null }>(
            "SELECT reused_from_run_id FROM cortex_step_executions WHERE run_id = 'r-retry'",
        );
        expect(rows).toEqual([{ reused_from_run_id: null }]);
    });

    it("adds the column to a database that predates it, over rows that it leaves standing", async () => {
        await pool.query("DROP INDEX idx_cortex_step_executions_reused_from");
        await pool.query("ALTER TABLE cortex_step_executions DROP COLUMN reused_from_run_id");
        await pool.query(
            `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status)
             VALUES ('r-legacy', 's1', 'a1', 0, 'analyst', 'completed')`,
        );
        expect(await reusedFromColumn()).toBeUndefined();
        await forgetMigrationsFrom(pool, "20261217150000_record_reused_step_runs");

        await initCortexState(pool);

        expect(await reusedFromColumn()).toEqual({ data_type: "text", is_nullable: "YES" });
        expect(await reusedFromIndex()).toContain("WHERE (reused_from_run_id IS NOT NULL)");
        const { rows } = await pool.query<{ reused_from_run_id: string | null }>(
            "SELECT reused_from_run_id FROM cortex_step_executions WHERE run_id = 'r-legacy'",
        );
        expect(rows).toEqual([{ reused_from_run_id: null }]);
    });

    it("changes nothing on a second run", async () => {
        const column = await reusedFromColumn();
        expect(column).toBeDefined();
        const foreignKey = await reusedFromForeignKey();
        const index = await reusedFromIndex();
        await forgetMigrationsFrom(pool, "20261217150000_record_reused_step_runs");

        await initCortexState(pool);

        expect(await reusedFromColumn()).toEqual(column);
        expect(await reusedFromForeignKey()).toEqual(foreignKey);
        expect(await reusedFromIndex()).toEqual(index);
    });
});
