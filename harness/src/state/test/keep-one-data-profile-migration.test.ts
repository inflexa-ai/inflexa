/**
 * The migration that drops the profile of an analysis.
 *
 * Each test runs in a database of its own, because the migration cancels workflows of `dbos.workflow_status`. The
 * database stops at the migration before this one, then plain SQL writes its rows, then the migration runs.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { makeWorkflowTable, newDatabase, workflowStatuses, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261223120000_keep_one_item_for_each_file";
const MIGRATION = "20261223140000_keep_one_data_profile";

let database: OwnDatabase;
let pool: Pool;

beforeEach(async () => {
    database = await newDatabase();
    pool = database.pool;
});

afterEach(async () => {
    await database.drop();
});

async function seedEarlierRelease(): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_analysis_state (analysis_id, status, context, data_profile_status, data_profile_workflow_id,
                                            data_profile_started_at, data_profile_result, seed_input_count, created_at, updated_at)
         VALUES ('a1', 'active', 'ctx', 'running', 'dataprofile:a1:n1', now()::text, '{"summary":"old"}', 2, now()::text, now()::text)`,
    );
    await pool.query(
        `INSERT INTO cortex_index_root_profiles (index_root_id, status, started_at, completed_at, workflow_id, requested, result)
         VALUES ('r-running', 'running', now(), NULL, 'indexrootprofile:r-running:n1', true, '{"summary":"kept"}'),
                ('r-completed', 'completed', now(), now(), 'indexrootprofile:r-completed:n1', false, '{"summary":"done"}')`,
    );
    await pool.query("UPDATE cortex_index_root_profiles SET ended_by = workflow_id, end_requested = false WHERE index_root_id = 'r-completed'");
    await pool.query(
        `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, index_root_id, state, cause, attempt, topic, paused_at)
         VALUES ('dataprofile:a1:n1', 'dataprofile:a1:n1', 'profile', 'a1', NULL, 'paused', '{"kind":"credential"}', 0, 't', now()),
                ('indexrootprofile:r-running:n1', 'indexrootprofile:r-running:n1', 'profile', NULL, 'r-running', 'paused', '{"kind":"credential"}', 0, 't', now()),
                ('run-1', 'run-1', 'run', 'a1', NULL, 'paused', '{"kind":"credential"}', 0, 't', now())`,
    );
}

async function rowsOf(text: string): Promise<unknown[]> {
    return (await pool.query<Record<string, unknown>>(text)).rows;
}

/** A claim commits a `running` row with no start time, and the record of the attempt that ended a row is gone. */
async function expectTheShapeOfTheProfiles(): Promise<void> {
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status, workflow_id) VALUES ('r-claimed', 'running', 'wf')");
    await expect(pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('r-none', 'running')")).rejects.toMatchObject({
        constraint: "cortex_index_root_profiles_running_check",
    });
    expect(
        await rowsOf(
            `SELECT column_name FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'cortex_index_root_profiles' AND column_name IN ('ended_by', 'end_requested')`,
        ),
    ).toEqual([]);
}

async function runningIndex(): Promise<unknown[]> {
    return rowsOf("SELECT 1 AS found FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_index_root_profiles_running'");
}

async function profileColumns(): Promise<unknown[]> {
    return rowsOf(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'cortex_analysis_state'
            AND (column_name LIKE 'data\\_profile%' OR column_name = 'seed_input_count')`,
    );
}

const INDEX_ROOTS = `SELECT index_root_id AS id, status, error, started_at IS NOT NULL AS started, completed_at IS NOT NULL AS ended,
                            workflow_id AS workflow, requested, result
                     FROM cortex_index_root_profiles ORDER BY index_root_id`;

const INDEX_ROOTS_AFTER = [
    {
        id: "r-completed",
        status: "completed",
        error: null,
        started: true,
        ended: true,
        workflow: "indexrootprofile:r-completed:n1",
        requested: false,
        result: { summary: "done" },
    },
    { id: "r-running", status: "pending", error: null, started: false, ended: false, workflow: null, requested: false, result: { summary: "kept" } },
];

describe("the migration that keeps one data profile", () => {
    it("ends the profile workflows of its schema, frees each running index root, and drops the profile of an analysis", async () => {
        await makeWorkflowTable(pool);
        await migrateTo(pool, PREVIOUS);
        await seedEarlierRelease();
        expect(await runningIndex()).toHaveLength(1);
        await pool.query(`
            INSERT INTO dbos.workflow_status (workflow_uuid, name, status) VALUES
              ('dataprofile:a1:n1', 'data-profile', 'PENDING'),
              ('indexrootprofile:r-running:n1', 'index-root-profile', 'ENQUEUED'),
              ('indexrootprofile:r-completed:n1', 'index-root-profile', 'SUCCESS'),
              ('dataprofile:a1:n2', 'data-profile', 'SUSPENDED'),
              ('indexrootprofile:r-running:n2', 'index-root-profile', 'DELAYED'),
              ('dataprofile:a1-elsewhere:n1', 'data-profile', 'PENDING'),
              ('turn-live', 'chat-turn', 'PENDING'),
              ('dataprofile:a1:turn', 'chat-turn', 'SUSPENDED')`);

        await migrateTo(pool, MIGRATION);

        expect(await workflowStatuses(pool)).toEqual({
            "dataprofile:a1:n1": "CANCELLED",
            "indexrootprofile:r-running:n1": "CANCELLED",
            "indexrootprofile:r-completed:n1": "SUCCESS",
            "dataprofile:a1:n2": "CANCELLED",
            "indexrootprofile:r-running:n2": "CANCELLED",
            "dataprofile:a1-elsewhere:n1": "PENDING",
            "turn-live": "PENDING",
            "dataprofile:a1:turn": "SUSPENDED",
        });
        // A canceled workflow ended, thus it holds the time of its end, as after a cancel of DBOS.
        expect(await rowsOf("SELECT workflow_uuid AS id FROM dbos.workflow_status WHERE completed_at = updated_at ORDER BY workflow_uuid")).toEqual([
            { id: "dataprofile:a1:n1" },
            { id: "dataprofile:a1:n2" },
            { id: "indexrootprofile:r-running:n1" },
            { id: "indexrootprofile:r-running:n2" },
        ]);
        expect(await rowsOf("SELECT count(*)::int AS n FROM dbos.workflow_status WHERE completed_at IS NULL")).toEqual([{ n: 4 }]);
        expect(await rowsOf("SELECT workflow_id FROM cortex_paused_work")).toEqual([{ workflow_id: "run-1" }]);
        expect(await rowsOf(INDEX_ROOTS)).toEqual(INDEX_ROOTS_AFTER);
        expect(await profileColumns()).toEqual([]);
        expect(await rowsOf("SELECT analysis_id, status, context FROM cortex_analysis_state")).toEqual([
            { analysis_id: "a1", status: "active", context: "ctx" },
        ]);
        await expectTheShapeOfTheProfiles();
        expect(await runningIndex()).toEqual([]);
    });

    it("runs on a database with no dbos schema", async () => {
        await migrateTo(pool, PREVIOUS);
        await seedEarlierRelease();

        await migrateTo(pool, MIGRATION);

        expect(await rowsOf(INDEX_ROOTS)).toEqual(INDEX_ROOTS_AFTER);
        expect(await profileColumns()).toEqual([]);
    });

    it("changes nothing when it runs a second time", async () => {
        await makeWorkflowTable(pool);
        await migrateTo(pool, MIGRATION);
        await pool.query(
            `INSERT INTO cortex_index_root_profiles (index_root_id, status, started_at, workflow_id)
             VALUES ('r-new', 'running', now(), 'indexrootprofile:r-new:n1')`,
        );
        await pool.query(
            "INSERT INTO dbos.workflow_status (workflow_uuid, name, status) VALUES ('indexrootprofile:r-new:n1', 'index-root-profile', 'PENDING')",
        );

        await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [MIGRATION]);
        await migrateTo(pool, MIGRATION);

        expect(await workflowStatuses(pool)).toEqual({ "indexrootprofile:r-new:n1": "PENDING" });
        expect(await rowsOf("SELECT status FROM cortex_index_root_profiles")).toEqual([{ status: "running" }]);
    });
});
