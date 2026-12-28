/**
 * The migration that names the chat of a plan and keeps the pauses of a run
 * (`20261224120000_name_the_chat_of_a_plan_and_keep_the_pauses_of_a_run`), run on rows that the earlier release wrote.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261223150000_drop_the_thread_index_of_the_tool_outputs";
const MIGRATION = "20261224120000_name_the_chat_of_a_plan_and_keep_the_pauses_of_a_run";

let database: OwnDatabase;

beforeEach(async () => {
    database = await newDatabase();
    await migrateTo(database.pool, PREVIOUS);
});

afterEach(async () => {
    await database.drop();
});

describe("the migration of the waiting plans and the pauses of a run", () => {
    it("gives each new value to no row of the earlier release", async () => {
        const { pool } = database;
        await pool.query(`INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ('a1', 'active', 'x', 'x')`);
        await pool.query(`INSERT INTO cortex_plans (plan_id, analysis_id, plan, created_at) VALUES ('pln-0000000a', 'a1', '{}', 'x')`);
        await pool.query(`INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at) VALUES ('r1', 'a1', 'w', 'completed', 'x')`);
        await pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, thread_id)
             VALUES ('analysis', 'a1', 'notes/a.md', 'thread', 'file', 1, 'h', 't1')`,
        );

        await migrateTo(pool, MIGRATION);

        const { rows } = await pool.query(
            `SELECT (SELECT thread_id FROM cortex_plans) AS thread_id, (SELECT approved_at FROM cortex_runs) AS approved_at,
                    (SELECT first_thread_id FROM cortex_items) AS first_thread_id, (SELECT count(*)::int FROM cortex_run_pauses) AS pauses`,
        );
        expect(rows).toEqual([{ thread_id: null, approved_at: null, first_thread_id: null, pauses: 0 }]);
    });
});
