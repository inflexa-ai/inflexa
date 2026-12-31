/**
 * The tables of the thread inbox and of the background calls, in a fresh test schema.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { SWEEP_INTERRUPTED_SQL, SWEEP_THREADS_SQL } from "../../background/call-rows.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("inbox-tables"));
});

afterEach(async () => {
    await drop();
});

describe("the tables of the inbox and of the background calls", () => {
    it("exist in a fresh schema", async () => {
        const { rows } = await pool.query<{ table_name: string }>(
            `SELECT table_name FROM information_schema.tables
              WHERE table_schema = current_schema()
                AND table_name IN ('cortex_inbox_items', 'cortex_inbox_item_ids', 'cortex_thread_wakes', 'cortex_background_calls', 'cortex_call_parts', 'cortex_signals')
              ORDER BY table_name`,
        );
        expect(rows.map((row) => row.table_name)).toEqual([
            "cortex_background_calls",
            "cortex_call_parts",
            "cortex_inbox_item_ids",
            "cortex_inbox_items",
            "cortex_signals",
            "cortex_thread_wakes",
        ]);
    });

    it("sweeps through the index of the live calls, and reads no terminal row", async () => {
        const { rows: indexes } = await pool.query<{ indexname: string }>(
            `SELECT indexname FROM pg_indexes
              WHERE schemaname = current_schema() AND tablename = 'cortex_background_calls'
                AND indexname IN ('idx_cortex_background_calls_live', 'idx_cortex_background_calls_live_thread')`,
        );
        expect(indexes.map((row) => row.indexname)).toEqual(["idx_cortex_background_calls_live_thread"]);

        await pool.query(
            `INSERT INTO cortex_background_calls (call_id, short_id, thread_id, turn_id, tool_call_id, tool, class, state, executor_id, incarnation, lease_expires_at)
             SELECT 'old-' || g, 'o' || g, 't-old', 'turn', 'c', 'lookup', 'memory', (ARRAY['done', 'canceled', 'interrupted', 'failed'])[1 + g % 4],
                    'host-' || (g % 20), 'old', clock_timestamp() - interval '1 day'
               FROM generate_series(1, 20000) AS g`,
        );
        await pool.query(
            `INSERT INTO cortex_background_calls (call_id, short_id, thread_id, turn_id, tool_call_id, tool, class, state, executor_id, incarnation, lease_expires_at)
             SELECT 'live-' || g, 'l' || g, 't-live', 'turn', 'c', 'lookup', 'memory', 'running', 'host-c', 'now', clock_timestamp() + interval '1 hour'
               FROM generate_series(1, 8) AS g`,
        );
        // The sweep reads the analysis of each thread, and the planner reads a small table as a whole.
        await pool.query(
            `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id)
             SELECT id, 'a', 'u' FROM unnest(ARRAY['t-live', 't-old']) AS id UNION ALL SELECT 't-' || g, 'a', 'u' FROM generate_series(1, 2000) AS g`,
        );
        await pool.query("ANALYZE cortex_background_calls, cortex_analysis_threads");
        const sweep = ["host-x", "incarnation-x"];
        for (const [sql, params] of [
            [SWEEP_THREADS_SQL, sweep],
            [SWEEP_INTERRUPTED_SQL, [...sweep, ["t-live", "t-old"]]],
        ] as const) {
            const { rows } = await pool.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`, [...params]);
            const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
            expect(plan).toContain("idx_cortex_background_calls_live_thread");
            expect(plan).not.toContain("Seq Scan");
        }
    });
});
