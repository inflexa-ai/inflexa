/**
 * `cortex_analysis_threads` must acquire `thread_type`, `parent_thread_id` and
 * `parent_seq` on a database that predates them, and the partial index over the
 * parent column must be creatable at the same moment.
 *
 * The ordering is the whole point, and it is invisible on a fresh schema. The
 * DDL text runs before the additive `ALTER TABLE` block, and
 * `CREATE TABLE IF NOT EXISTS` adds no column to a table that already exists —
 * so on every database but a brand new one these columns arrive from an ALTER.
 * An index declared over one of them earlier in the text fails with 42703 on
 * exactly the databases a migration exists to serve, while every fresh-schema
 * test stays green. That is why this file drops the columns first: without the
 * drop it asserts nothing the `CREATE TABLE` did not already satisfy.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { initCortexState } from "../init.js";
import { forgetMigrationsForReplay } from "./migration-replay.js";

let pool: Pool;
let drop: () => Promise<void>;

async function threadColumns(): Promise<Record<string, { data_type: string; column_default: string | null }>> {
    const { rows } = await pool.query<{ column_name: string; data_type: string; column_default: string | null }>(
        `SELECT column_name, data_type, column_default FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'cortex_analysis_threads'`,
    );
    const byName: Record<string, { data_type: string; column_default: string | null }> = {};
    for (const row of rows) byName[row.column_name] = { data_type: row.data_type, column_default: row.column_default };
    return byName;
}

async function threadIndexes(): Promise<Record<string, string>> {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE schemaname = current_schema() AND tablename = 'cortex_analysis_threads'
          ORDER BY indexname`,
    );
    const byName: Record<string, string> = {};
    for (const row of rows) byName[row.indexname] = row.indexdef;
    return byName;
}

beforeEach(async () => {
    ({ pool, drop } = await withSchema("thread-parent-columns"));
});

afterEach(async () => {
    await drop();
});

describe("cortex_analysis_threads parent and type columns", () => {
    it("adds them to a database that predates them, over rows it leaves standing", async () => {
        await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, user_id) VALUES ('legacy', 'a1', 'Kept', 'u-1')");
        await pool.query("DROP INDEX idx_cortex_analysis_threads_parent_fk");
        await pool.query("ALTER TABLE cortex_analysis_threads DROP COLUMN parent_seq, DROP COLUMN parent_thread_id, DROP COLUMN thread_type");
        expect(Object.keys(await threadColumns())).not.toContain("thread_type");

        await forgetMigrationsForReplay(pool);
        await initCortexState(pool);

        const columns = await threadColumns();
        expect(columns.thread_type).toEqual({ data_type: "text", column_default: "'conversation'::text" });
        expect(columns.parent_thread_id?.data_type).toBe("text");
        expect(columns.parent_seq?.data_type).toBe("bigint");
        expect(await threadIndexes()).toHaveProperty("idx_cortex_analysis_threads_parent_fk");

        // The row predates all three, so it has to read as what it is: a root
        // conversation with no anchor. A backfill inventing an edge here would
        // hand a later reader a parent nothing ever spawned it from.
        const { rows } = await pool.query<{ title: string; thread_type: string; parent_thread_id: string | null; parent_seq: string | null }>(
            "SELECT title, thread_type, parent_thread_id, parent_seq::text AS parent_seq FROM cortex_analysis_threads WHERE thread_id = 'legacy'",
        );
        expect(rows[0]).toEqual({ title: "Kept", thread_type: "conversation", parent_thread_id: null, parent_seq: null });
    });

    // The referential trigger behind ON DELETE CASCADE reads this column with no
    // deleted_at predicate. Postgres uses a partial index only where it can prove
    // the predicate, so a predicate on this index gives the trigger a sequential scan.
    it("indexes the parent column over every row, live or archived", async () => {
        const definition = (await threadIndexes()).idx_cortex_analysis_threads_parent_fk;
        expect(definition).toContain("(parent_thread_id)");
        expect(definition).not.toContain("WHERE");
    });

    // CREATE INDEX IF NOT EXISTS keeps whatever definition already holds the
    // name, so a database that built the partial form needs the drop to reach it.
    it("replaces a partial index on the parent column that an earlier build left", async () => {
        await pool.query("DROP INDEX idx_cortex_analysis_threads_parent_fk");
        await pool.query("CREATE INDEX idx_cortex_analysis_threads_parent ON cortex_analysis_threads(parent_thread_id) WHERE deleted_at IS NULL");

        await forgetMigrationsForReplay(pool);
        await initCortexState(pool);

        const indexes = await threadIndexes();
        expect(indexes).not.toHaveProperty("idx_cortex_analysis_threads_parent");
        expect(indexes.idx_cortex_analysis_threads_parent_fk).not.toContain("WHERE");
    });

    it("changes nothing on a second run", async () => {
        await initCortexState(pool);
        const columns = await threadColumns();
        const indexes = await threadIndexes();

        await initCortexState(pool);

        expect(await threadColumns()).toEqual(columns);
        expect(await threadIndexes()).toEqual(indexes);
    });
});

// A transaction that read the table holds a lock on it until it ends, and an
// ALTER TABLE waits for that lock. A reader that stays idle in its transaction
// thus stops an init that runs DDL.
describe("initCortexState and an open transaction on cortex_analysis_threads", () => {
    async function withOpenReader(body: () => Promise<void>): Promise<void> {
        const reader = await pool.connect();
        try {
            await reader.query("BEGIN");
            await reader.query("SELECT count(*) FROM cortex_analysis_threads");
            await body();
        } finally {
            await reader.query("ROLLBACK");
            reader.release();
        }
    }

    it("does not wait for the reader when no migration is pending", async () => {
        await withOpenReader(() => initCortexState(pool));
    });

    it("stops a pending migration at the lock timeout, and records nothing", async () => {
        await forgetMigrationsForReplay(pool);

        await withOpenReader(async () => {
            await expect(initCortexState(pool)).rejects.toThrow("lock timeout");
        });

        await initCortexState(pool);
        const { rows } = await pool.query<{ name: string }>("SELECT name FROM cortex_migration ORDER BY name");
        expect(rows.map((row) => row.name)).toEqual([
            "20260927120000_baseline",
            "20260927180000_thread_title_set_by_user",
            "20261005120000_drop_the_active_exec_tracking",
            "20261012120000_index_the_runs_by_start",
            "20261013120000_index_the_ended_runs_and_the_recent_threads",
            "20261013180000_narrow_the_active_run_index",
            "20261014120000_index_the_plans_by_parent_and_the_runs_by_plan",
            "20261026120000_add_the_edit_intents",
            "20261027120000_record_the_applied_memory_edits",
            "20261027120100_store_the_authoring_results",
            "20261027120200_key_the_groups_of_a_turn",
            "20261027120300_mark_the_active_turn_of_a_thread",
            "20261028120000_record_the_paused_work",
            "20261028120100_end_the_suspended_runs",
            "20261029120000_reference_the_run_mandate",
            "20261029120100_record_the_run_session_of_a_pause",
            "20261030120000_lease_the_sandboxes",
            "20261030120100_drop_the_report_derivations",
            "20261030120200_keep_the_report_derivations",
            "20261102120000_record_the_waiter_of_a_pause",
            "20261106120000_pin_the_model_of_a_thread",
            "20261112120000_add_the_run_mandate_column_again",
            "20261114120000_record_the_person_of_work",
            "20261116120000_record_the_agent_of_a_step",
            "20261116120000_record_the_template_of_an_artifact",
            "20261123120000_count_the_seed_inputs",
            "20261124120000_record_the_waiter_and_the_user_grants",
            "20261129120000_add_the_thread_inbox_and_the_background_calls",
            "20261129120100_mark_the_turn_starts",
            "20261130120000_name_the_turn_of_a_turn_record",
            "20261130120100_order_the_events_of_a_thread",
            "20261130120200_list_the_background_items_of_a_thread",
            "20261130120300_keep_the_mandate_of_a_thread",
            "20261130120400_order_the_parts_of_a_call",
            "20261201120000_subscribe_the_threads_to_a_run",
            "20261201120100_add_the_agent_instances",
            "20261202120000_add_the_run_agent",
            "20261202130000_watch_the_steps_of_a_run",
            "20261202140000_watch_the_start_of_a_step",
            "20261209120000_give_each_thread_an_owner",
            "20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version",
            "20261216120000_end_the_workflows_of_the_earlier_release",
            "20261216120100_record_the_profiles_of_the_sources",
            "20261216120200_record_the_staged_files_of_the_sources",
            "20261216120300_give_the_leases_and_the_pauses_a_source",
            "20261216120400_record_the_project_of_a_thread",
            "20261216120500_index_the_files_of_the_projects",
            "20261216120600_keep_the_end_of_an_attempt_of_a_source_profile",
            "20261217120000_add_the_memory_module_tables",
            "20261217130000_rename_sources_to_index_roots",
            "20261217140000_link_retried_runs",
            "20261217150000_record_reused_step_runs",
            "20261220120000_reserve_retry_attempts",
            "20261221120000_run_dispatch_token",
            "20261222120000_report_view",
            "20261222130000_record_the_downloads",
            "20261222140000_clear_the_old_data_profiles",
            "20261222150000_guard_the_leases_with_an_object",
            "20261222160000_start_a_run_with_its_row",
            "20261223120000_keep_one_item_for_each_file",
            "20261223130000_permit_a_dataset_of_a_step",
            "20261223140000_keep_one_data_profile",
            "20261223150000_drop_the_thread_index_of_the_tool_outputs",
            "20261224120000_name_the_chat_of_a_plan_and_keep_the_pauses_of_a_run",
            "20261224140000_give_a_note_a_title",
            "20261224150000_keep_the_time_of_a_listing",
            "20261224160000_keep_the_last_attempt_of_a_profile_and_the_digest_of_a_note",
            "20261224170000_keep_the_reason_of_a_download",
            "20261224180000_keep_the_workbench_states",
            "20261224190000_mark_an_ad_hoc_plan",
            "20261224200000_keep_the_files_that_are_not_stored",
            "20261225180000_keep_the_names_of_the_slices",
            "20261226090000_drop_the_guidance_corpus",
            "20261226200000_keep_the_target_of_a_link",
            "20261226210000_keep_the_regions_of_a_file",
            "20261227120000_split_the_listing_and_the_outputs",
            "20261227200000_keep_the_line_about_an_analysis",
            "20261228090000_keep_a_user_grant_in_one_organization",
            "20261228100000_keep_the_models_of_a_step",
            "20261228110000_give_a_chat_to_a_person_who_wrote_in_it",
            "20261228120000_keep_the_provenance_events",
            "20261229120000_remember_the_purged_analyses",
            "20261230090000_ask_about_the_files_that_left",
            "20261231090000_drop_the_unused_live_background_calls_index",
        ]);
    }, 20_000);
});
