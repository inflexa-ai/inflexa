/**
 * The migration that ends each workflow of the earlier release, and the script of a rollback that does the same.
 *
 * Each test runs in a database of its own, with its own `dbos.workflow_status`. The migration changes each pending
 * workflow of the harness in that table, thus a test in the shared database of the suite would cancel the workflows
 * of each other test.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Pool } from "pg";

import { makeWorkflowTable, newDatabase, workflowStatuses, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { takeRegistrations } from "../../__tests__/setup/registrations.js";
import { createInMemoryCatalog } from "../../catalog/memory.js";
import { singleCatalog } from "../../catalog/owner.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { putItem, returnUnstoredItems, takeItems } from "../../inbox/items.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { queryWorkByAnalyses } from "../active-work.js";
import { upsertAnalysis } from "../analyses.js";
import { tryStartDataProfile } from "../data-profile.js";
import { claimIndexRootProfile } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { HARNESS_WORKFLOW_NAMES, RELEASE_END_REASON, SCHEDULED_WORKFLOW_NAMES } from "../migrations/20261216120000_end_the_workflows_of_the_earlier_release.js";
import { queryPauses } from "../paused-work.js";
import { requestLease } from "../sandbox-leases.js";
import { insertStepExecution, seedStepExecutions } from "../step-executions.js";
import { LEASE_OBJECT, forgetMigrationsFrom, migrateTo } from "./migration-replay.js";

const MIGRATION = "20261216120000_end_the_workflows_of_the_earlier_release";
const SCRIPT = join(import.meta.dir, "../../../scripts/end-the-workflows-of-the-release.sql");

const WORKFLOWS: readonly (readonly [id: string, name: string, status: string, parent?: string])[] = [
    ["turn-old", "chat-turn", "PENDING"],
    ["run-old", "executeAnalysis", "ENQUEUED"],
    ["profile-old", "data-profile", "DELAYED"],
    ["lease-old", "sandbox-lease", "PENDING"],
    ["planner-old", "sub-agent.planner", "PENDING", "turn-old"],
    ["derive-old", "derive-table-exec", "PENDING", "planner-old"],
    ["planner-done", "sub-agent.planner", "SUCCESS", "turn-old"],
    ["reaper-old", "sandbox-reaper", "PENDING"],
    ["watchdog-old", "sandbox-watchdog-parent", "PENDING"],
    ["shard-old", "sandbox-watchdog-shard", "PENDING", "watchdog-old"],
    ["other-app", "billing-sync", "PENDING"],
];

async function seedWorkflows(pool: Pool): Promise<void> {
    for (const [id, name, status, parent] of WORKFLOWS) {
        await pool.query("INSERT INTO dbos.workflow_status (workflow_uuid, name, status, parent_workflow_id) VALUES ($1, $2, $3, $4)", [
            id,
            name,
            status,
            parent ?? null,
        ]);
    }
}

/** The rows of the work of an earlier release: a turn, a run with its steps, a profile, and a pause with no project. */
async function seedWork(pool: Pool): Promise<void> {
    (await upsertAnalysis(pool, "a1", null, 2))._unsafeUnwrap();
    expect((await tryStartDataProfile(pool, "a1"))._unsafeUnwrap()).toBe(true);
    (await createThreadStore(pool).createThread({ threadId: "t1", analysisId: "a1", userId: "u1" }))._unsafeUnwrap();
    await pool.query("UPDATE cortex_analysis_threads SET active_turn_id = 'turn-old', active_turn_user_id = 'u1', active_turn_claimed_at = now()");
    await pool.query("INSERT INTO cortex_thread_turns (thread_id, start_seq, status) VALUES ('t1', 1, 'open'), ('t1', 0, 'done')");
    await pool.query(
        `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, payload, state, taken_by_turn, taken_at_step, taken_at, stored_at)
         VALUES ('item-taken', 't1', 'user.message', 'user', true, 0, '{}', 'taken', 'turn-old', 'step-1', now(), NULL),
                ('item-stored', 't1', 'user.message', 'user', true, 0, '{}', 'taken', 'turn-old', 'step-0', now(), now())`,
    );
    await pool.query(
        `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at) VALUES
           ('run-old', 'a1', 'executeAnalysis', 'running', '2026-12-01T00:00:00.000Z'),
           ('run-done', 'a1', 'executeAnalysis', 'completed', '2026-11-01T00:00:00.000Z')`,
    );
    await pool.query("UPDATE cortex_analysis_state SET data_profile_workflow_id = 'profile-old' WHERE analysis_id = 'a1'");
    await pool.query(
        `INSERT INTO cortex_sandbox_leases (lease_id, lease_key, analysis_id, owner_workflow_id, work_kind, work_id, requested, granted, state)
         VALUES ('lease-old', 'run-old:s1', 'a1', 'run-old', 'run', 'run-old', '{"cpu":1,"memoryGb":2}', '{"cpu":1,"memoryGb":2}', 'granted')`,
    );
    (await seedStepExecutions(pool, [{ runId: "run-old", stepId: "s2", analysisId: "a1", wave: 1, agentId: "analyst" }]))._unsafeUnwrap();
    (await insertStepExecution(pool, { runId: "run-old", stepId: "s1", analysisId: "a1", wave: 0, agentId: "analyst" }))._unsafeUnwrap();
    const oldSession = {
        identity: { user: "u1", org: "org-1" },
        scope: { kind: "analysis", analysisId: "a1" },
        provenance: { agentId: "runner", callPath: ["runner"] },
        runFrame: { runId: "run-old" },
        auth: {},
    };
    await pool.query(
        `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at, run_session)
         VALUES ('run-old', 'run-old', 'run', 'a1', 'paused', '{"kind":"credential"}', 0, 'pause:1', now(), $1::jsonb)`,
        [JSON.stringify(oldSession)],
    );
}

/** Run the migration again, as at the first start of this release on a database of the earlier release. */
async function migrateAgain(pool: Pool): Promise<void> {
    await forgetMigrationsFrom(pool, MIGRATION);
    await initCortexState(pool);
}

async function expectWorkEnded(pool: Pool): Promise<void> {
    const runs = await pool.query<{ run_id: string; status: string; error: string | null; completed_at: string | null }>(
        "SELECT run_id, status, error, completed_at FROM cortex_runs ORDER BY run_id",
    );
    expect(runs.rows.map((row) => [row.run_id, row.status, row.error])).toEqual([
        ["run-done", "completed", null],
        ["run-old", "canceled", RELEASE_END_REASON],
    ]);
    const ended = runs.rows.find((row) => row.run_id === "run-old")?.completed_at ?? "";
    expect(new Date(ended).toISOString()).toBe(ended);
    const steps = await pool.query<{ step_id: string; status: string; completed_at: string | null }>(
        "SELECT step_id, status, completed_at FROM cortex_step_executions WHERE run_id = 'run-old' ORDER BY step_id",
    );
    expect(steps.rows).toEqual([
        { step_id: "s1", status: "canceled", completed_at: ended },
        { step_id: "s2", status: "pending", completed_at: null },
    ]);
    const profile = await pool.query("SELECT data_profile_status, data_profile_error FROM cortex_analysis_state WHERE analysis_id = 'a1'");
    expect(profile.rows).toEqual([{ data_profile_status: "failed", data_profile_error: "Data profiling was stopped" }]);
    const thread = await pool.query("SELECT active_turn_id, active_turn_user_id, active_turn_claimed_at FROM cortex_analysis_threads");
    expect(thread.rows).toEqual([{ active_turn_id: null, active_turn_user_id: null, active_turn_claimed_at: null }]);
    const turns = await pool.query("SELECT start_seq::int, status FROM cortex_thread_turns ORDER BY start_seq");
    expect(turns.rows).toEqual([
        { start_seq: 0, status: "done" },
        { start_seq: 1, status: "aborted" },
    ]);
    const items = await pool.query("SELECT item_id, state, taken_by_turn FROM cortex_inbox_items ORDER BY item_id");
    expect(items.rows).toEqual([
        { item_id: "item-stored", state: "taken", taken_by_turn: "turn-old" },
        { item_id: "item-taken", state: "new", taken_by_turn: null },
    ]);
    expect((await pool.query("SELECT count(*)::int AS n FROM cortex_paused_work")).rows).toEqual([{ n: 0 }]);
}

async function seedCoalesceConflicts(pool: Pool): Promise<void> {
    (await upsertAnalysis(pool, "a1", null, 2))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ threadId: "t1", analysisId: "a1", userId: "u1" }))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ threadId: "t2", analysisId: "a1", userId: "u1" }))._unsafeUnwrap();

    // Key k1: one taken unstored item (count 2) plus one existing queued new item (count 1).
    for (const [id, step] of [
        ["k1-taken-1", "s1"],
        ["k1-taken-2", "s2"],
    ] as const) {
        (
            await putItem(pool, {
                id,
                threadId: "t1",
                kind: "run.step-failed",
                source: "run:r1",
                wake: false,
                priority: 2,
                coalesceKey: "k1",
                payload: { step },
            })
        )._unsafeUnwrap();
    }
    (await takeItems(pool, "t1", { turnId: "turn-old", step: "0" }))._unsafeUnwrap();

    // Key k2: one stored taken item (stays taken) plus two unstored taken items (counts 1 and 2).
    (
        await putItem(pool, {
            id: "k2-stored",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r2",
            wake: false,
            priority: 2,
            coalesceKey: "k2",
            payload: { step: "a0" },
        })
    )._unsafeUnwrap();
    (await takeItems(pool, "t1", { turnId: "turn-old", step: "s0" }))._unsafeUnwrap();
    await pool.query("UPDATE cortex_inbox_items SET stored_at = now() WHERE item_id = 'k2-stored'");

    (
        await putItem(pool, {
            id: "k2-taken-1",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r2",
            wake: false,
            priority: 3,
            coalesceKey: "k2",
            payload: { step: "a1" },
        })
    )._unsafeUnwrap();
    (await takeItems(pool, "t1", { turnId: "turn-old", step: "s1" }))._unsafeUnwrap();
    (
        await putItem(pool, {
            id: "k2-taken-2",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r2",
            wake: true,
            priority: 2,
            coalesceKey: "k2",
            payload: { step: "a2" },
        })
    )._unsafeUnwrap();
    (
        await putItem(pool, {
            id: "k2-taken-3",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r2",
            wake: true,
            priority: 2,
            coalesceKey: "k2",
            payload: { step: "a3" },
            payloadRef: "ref:a3",
        })
    )._unsafeUnwrap();
    (await takeItems(pool, "t1", { turnId: "turn-old", step: "s2" }))._unsafeUnwrap();

    // Key k3: an older returned new item gets the payload of a newer deleted taken item.
    (
        await putItem(pool, {
            id: "k3-new-older",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r3",
            wake: false,
            priority: 3,
            coalesceKey: "k3",
            payload: { step: "r1" },
        })
    )._unsafeUnwrap();
    (await takeItems(pool, "t1", { turnId: "turn-a", step: "0" }))._unsafeUnwrap();
    (
        await putItem(pool, {
            id: "k3-taken-newer",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r3",
            wake: false,
            priority: 1,
            coalesceKey: "k3",
            payload: { step: "r2" },
            payloadRef: "ref:r2",
        })
    )._unsafeUnwrap();
    (await takeItems(pool, "t1", { turnId: "turn-b", step: "0" }))._unsafeUnwrap();

    // Key k4: merged sum clamps at max 32-bit signed integer.
    (
        await putItem(pool, {
            id: "kmax-1",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r4",
            wake: false,
            priority: 2,
            coalesceKey: "k4",
            payload: { step: "m1" },
        })
    )._unsafeUnwrap();
    await pool.query("UPDATE cortex_inbox_items SET count = 2000000000 WHERE item_id = 'kmax-1'");
    (await takeItems(pool, "t1", { turnId: "turn-old", step: "m1" }))._unsafeUnwrap();
    (
        await putItem(pool, {
            id: "kmax-2",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r4",
            wake: false,
            priority: 2,
            coalesceKey: "k4",
            payload: { step: "m2" },
        })
    )._unsafeUnwrap();
    await pool.query("UPDATE cortex_inbox_items SET count = 500000000 WHERE item_id = 'kmax-2'");
    (await takeItems(pool, "t1", { turnId: "turn-old", step: "m2" }))._unsafeUnwrap();

    // Return k3-new-older and put k1-new after all t1 takes so both remain state = 'new'.
    (await returnUnstoredItems(pool, "t1", "turn-a"))._unsafeUnwrap();
    (
        await putItem(pool, {
            id: "k1-new",
            threadId: "t1",
            kind: "run.step-failed",
            source: "run:r1",
            wake: true,
            priority: 1,
            coalesceKey: "k1",
            payload: { step: "s3" },
            payloadRef: "ref:s3",
        })
    )._unsafeUnwrap();

    // Thread t2 uses the same coalesce key k2 independently.
    (
        await putItem(pool, {
            id: "t2-k2",
            threadId: "t2",
            kind: "run.step-failed",
            source: "run:r2",
            wake: true,
            priority: 2,
            coalesceKey: "k2",
            payload: { step: "t2" },
        })
    )._unsafeUnwrap();
    (await takeItems(pool, "t2", { turnId: "turn-t2", step: "0" }))._unsafeUnwrap();
}

async function expectCoalescedItems(pool: Pool): Promise<void> {
    const items = await pool.query<{
        thread_id: string;
        item_id: string;
        coalesce_key: string;
        state: string;
        count: number;
        wake: boolean;
        priority: number;
        payload: unknown;
        payload_ref: string | null;
        taken_by_turn: string | null;
        returned: boolean;
    }>(
        `SELECT thread_id, item_id, coalesce_key, state, count, wake, priority, payload, payload_ref, taken_by_turn, returned_at IS NOT NULL AS returned
           FROM cortex_inbox_items ORDER BY thread_id, coalesce_key, state, seq`,
    );
    expect(items.rows).toEqual([
        {
            thread_id: "t1",
            item_id: "k1-new",
            coalesce_key: "k1",
            state: "new",
            count: 3,
            wake: true,
            priority: 1,
            payload: { step: "s3" },
            payload_ref: "ref:s3",
            taken_by_turn: null,
            returned: false,
        },
        {
            thread_id: "t1",
            item_id: "k2-taken-2",
            coalesce_key: "k2",
            state: "new",
            count: 3,
            wake: false,
            priority: 2,
            payload: { step: "a3" },
            payload_ref: "ref:a3",
            taken_by_turn: null,
            returned: true,
        },
        {
            thread_id: "t1",
            item_id: "k2-stored",
            coalesce_key: "k2",
            state: "taken",
            count: 1,
            wake: false,
            priority: 2,
            payload: { step: "a0" },
            payload_ref: null,
            taken_by_turn: "turn-old",
            returned: false,
        },
        {
            thread_id: "t1",
            item_id: "k3-new-older",
            coalesce_key: "k3",
            state: "new",
            count: 2,
            wake: false,
            priority: 1,
            payload: { step: "r2" },
            payload_ref: "ref:r2",
            taken_by_turn: null,
            returned: true,
        },
        {
            thread_id: "t1",
            item_id: "kmax-2",
            coalesce_key: "k4",
            state: "new",
            count: 2_147_483_647,
            wake: false,
            priority: 2,
            payload: { step: "m2" },
            payload_ref: null,
            taken_by_turn: null,
            returned: true,
        },
        {
            thread_id: "t2",
            item_id: "t2-k2",
            coalesce_key: "k2",
            state: "new",
            count: 1,
            wake: false,
            priority: 2,
            payload: { step: "t2" },
            payload_ref: null,
            taken_by_turn: null,
            returned: true,
        },
    ]);

    const ids = await pool.query<{ item_id: string }>("SELECT item_id FROM cortex_inbox_item_ids ORDER BY item_id");
    expect(ids.rows.map((row) => row.item_id)).toEqual([
        "k1-new",
        "k1-taken-1",
        "k1-taken-2",
        "k2-stored",
        "k2-taken-1",
        "k2-taken-2",
        "k2-taken-3",
        "k3-new-older",
        "k3-taken-newer",
        "kmax-1",
        "kmax-2",
        "t2-k2",
    ]);
}

describe("the end of the workflows of the earlier release", () => {
    let database: OwnDatabase;

    beforeEach(async () => {
        database = await newDatabase();
    });

    afterEach(async () => {
        await database.drop();
    });

    it("cancels each pending workflow of the harness that a row of its schema names or descends from, and no other workflow, and ends the rows of the work", async () => {
        const { pool } = database;
        await initCortexState(pool);
        await makeWorkflowTable(pool);
        await seedWorkflows(pool);
        await seedWork(pool);
        // The stored session of the pause names no project, thus a read of the paused work fails before the migration.
        expect((await queryPauses(pool))._unsafeUnwrapErr()).toMatchObject({ type: "query_failed" });

        await migrateAgain(pool);

        expect(await workflowStatuses(pool)).toEqual({
            "turn-old": "CANCELLED",
            "run-old": "CANCELLED",
            "profile-old": "CANCELLED",
            "lease-old": "CANCELLED",
            "planner-old": "CANCELLED",
            "derive-old": "CANCELLED",
            "planner-done": "SUCCESS",
            // A scheduled workflow belongs to no schema, and its scheduler starts it again: no row names it, and it ends.
            "reaper-old": "CANCELLED",
            "watchdog-old": "CANCELLED",
            "shard-old": "CANCELLED",
            "other-app": "PENDING",
        });
        await expectWorkEnded(pool);
        // The list of the work of an analysis reads each row with no error.
        expect((await queryPauses(pool))._unsafeUnwrap()).toEqual([]);
        expect((await queryWorkByAnalyses(pool, { analysisIds: ["a1"], limit: 10 }))._unsafeUnwrap()).toEqual([]);
    });

    it("cancels only the workflows that the rows of its own schema name, with two state schemas on one database", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await initCortexState(pool);
        await pool.query("CREATE SCHEMA second");
        // pg keeps the password of a pool as a property that a spread does not copy.
        const second = new Pool({ ...pool.options, password: pool.options.password, options: "-c search_path=second,public" });
        try {
            await initCortexState(second);
            for (const [schemaPool, tag] of [
                [pool, "a"],
                [second, "b"],
            ] as const) {
                (await upsertAnalysis(schemaPool, `an-${tag}`, null, 2))._unsafeUnwrap();
                await schemaPool.query(
                    `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at)
                     VALUES ($1, $2, 'executeTargetAssessment', 'running', '2026-12-01T00:00:00.000Z')`,
                    [`run-${tag}`, `an-${tag}`],
                );
                await pool.query(
                    `INSERT INTO dbos.workflow_status (workflow_uuid, name, status, parent_workflow_id)
                     VALUES ($1, 'executeTargetAssessment', 'PENDING', NULL), ($2, 'derive-table-exec', 'PENDING', $1)`,
                    [`run-${tag}`, `derive-${tag}`],
                );
            }

            await migrateAgain(second);

            expect(await workflowStatuses(pool)).toEqual({ "run-a": "PENDING", "derive-a": "PENDING", "run-b": "CANCELLED", "derive-b": "CANCELLED" });
            expect((await second.query("SELECT run_id, status FROM cortex_runs")).rows).toEqual([{ run_id: "run-b", status: "canceled" }]);
            expect((await pool.query("SELECT run_id, status FROM cortex_runs")).rows).toEqual([{ run_id: "run-a", status: "running" }]);

            await migrateAgain(pool);

            expect(await workflowStatuses(pool)).toEqual({ "run-a": "CANCELLED", "derive-a": "CANCELLED", "run-b": "CANCELLED", "derive-b": "CANCELLED" });
        } finally {
            await second.end();
        }
    });

    it("cancels each pending scheduled workflow and each workflow under one, whichever schema owns it, and no unowned workflow of another name", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await initCortexState(pool);
        await pool.query("CREATE SCHEMA second");
        // pg keeps the password of a pool as a property that a spread does not copy.
        const second = new Pool({ ...pool.options, password: pool.options.password, options: "-c search_path=second,public" });
        try {
            await initCortexState(second);
            (await upsertAnalysis(second, "an-b", null, 2))._unsafeUnwrap();
            await second.query(
                `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at)
                 VALUES ('run-b', 'an-b', 'executeAnalysis', 'running', '2026-12-01T00:00:00.000Z')`,
            );
            for (const [id, name, status, parent] of [
                ["run-b", "executeAnalysis", "PENDING"],
                ["reconciler-other", "sandbox-reconciler", "PENDING"],
                ["reaper-other", "sandbox-reaper", "ENQUEUED"],
                ["watchdog-done", "sandbox-watchdog-parent", "SUCCESS"],
                ["shard-orphan", "sandbox-watchdog-shard", "PENDING", "watchdog-done"],
                ["reconciler-done", "sandbox-reconciler", "SUCCESS"],
                ["turn-unowned", "chat-turn", "PENDING"],
            ] as const satisfies readonly (readonly [string, string, string, string?])[]) {
                await pool.query("INSERT INTO dbos.workflow_status (workflow_uuid, name, status, parent_workflow_id) VALUES ($1, $2, $3, $4)", [
                    id,
                    name,
                    status,
                    parent ?? null,
                ]);
            }

            await migrateAgain(second);

            expect(await workflowStatuses(pool)).toEqual({
                "run-b": "CANCELLED",
                "reconciler-other": "CANCELLED",
                "reaper-other": "CANCELLED",
                "watchdog-done": "SUCCESS",
                "shard-orphan": "CANCELLED",
                "reconciler-done": "SUCCESS",
                // No row of the schema names it, and its chain holds no scheduled name: another schema can own it.
                "turn-unowned": "PENDING",
            });
        } finally {
            await second.end();
        }
    });

    it("ends the rows of the work with no error when the database has no table of workflows", async () => {
        const { pool } = database;
        await initCortexState(pool);
        await seedWork(pool);

        await migrateAgain(pool);

        await expectWorkEnded(pool);
        // The list of the work of an analysis reads each row with no error.
        expect((await queryPauses(pool))._unsafeUnwrap()).toEqual([]);
        expect((await queryWorkByAnalyses(pool, { analysisIds: ["a1"], limit: 10 }))._unsafeUnwrap()).toEqual([]);
    });

    it("changes no workflow from a schema that holds no work: a first boot, and a second empty schema of the database", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await seedWorkflows(pool);
        const before = await workflowStatuses(pool);

        await initCortexState(pool);
        await pool.query("CREATE SCHEMA second");
        // pg keeps the password of a pool as a property that a spread does not copy.
        const second = new Pool({ ...pool.options, password: pool.options.password, options: "-c search_path=second,public" });
        try {
            await initCortexState(second);
        } finally {
            await second.end();
        }

        expect(await workflowStatuses(pool)).toEqual(before);
    });

    it("keeps a new paused row and its project after the migration", async () => {
        const { pool } = database;
        await initCortexState(pool);
        await makeWorkflowTable(pool);
        await seedWork(pool);
        await migrateAgain(pool);
        const session = {
            identity: { user: "u1", org: "org-1" },
            scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
            provenance: { agentId: "runner", callPath: [] },
            runFrame: { runId: "run-new" },
            auth: {},
        };
        await pool.query(
            `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at, run_session)
             VALUES ('run-new', 'run-new', 'run', 'a1', 'paused', '{"kind":"credential"}', 0, 'pause:2', now(), $1::jsonb)`,
            [JSON.stringify(session)],
        );

        const [row] = (await queryPauses(pool, "a1"))._unsafeUnwrap();

        expect(row?.runSession?.scope).toEqual({ kind: "analysis", analysisId: "a1", projectId: "p1" });
    });

    it("merges returned items that share a coalesce key with a new item or another returned item, and keeps all item ids", async () => {
        const { pool } = database;
        await initCortexState(pool);
        await seedCoalesceConflicts(pool);

        await migrateAgain(pool);

        await expectCoalescedItems(pool);
    });
});

describe("the script of a rollback", () => {
    let database: OwnDatabase;

    beforeEach(async () => {
        database = await newDatabase();
    });

    afterEach(async () => {
        await database.drop();
    });

    it("names the same workflows as the migration", async () => {
        const script = await readFile(SCRIPT, "utf8");
        const start = script.indexOf("ARRAY[") + "ARRAY[".length;
        const names = script
            .slice(start, script.indexOf("]", start))
            .split(",")
            .map((entry) => entry.trim().replaceAll("'", ""));
        expect(names).toEqual([...HARNESS_WORKFLOW_NAMES]);
    });

    it("cancels a pending sandbox-reconciler that no row names, and names the live scheduled workflows of the migration", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await migrateTo(pool, LEASE_OBJECT);
        await pool.query(
            `INSERT INTO dbos.workflow_status (workflow_uuid, name, status)
             VALUES ('reconciler-unnamed', 'sandbox-reconciler', 'PENDING'), ('reaper-unnamed', 'sandbox-reaper', 'PENDING')`,
        );
        const script = await readFile(SCRIPT, "utf8");
        const first = script.indexOf("ARRAY[");
        const start = script.indexOf("ARRAY[", first + 1) + "ARRAY[".length;
        const scheduled = script
            .slice(start, script.indexOf("]", start))
            .split(",")
            .map((entry) => entry.trim().replaceAll("'", ""));
        expect(scheduled).toEqual(SCHEDULED_WORKFLOW_NAMES.filter((name) => HARNESS_WORKFLOW_NAMES.includes(name)));

        await pool.query(script);

        expect(await workflowStatuses(pool)).toEqual({ "reconciler-unnamed": "CANCELLED", "reaper-unnamed": "PENDING" });
    });

    it("ends the work of this release, deletes the rows that an earlier release refuses, and forgets the migrations of this release", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await migrateTo(pool, LEASE_OBJECT);
        await seedWorkflows(pool);
        await seedWork(pool);
        (await claimIndexRootProfile(pool, "src-1", "profile-src"))._unsafeUnwrap();
        (
            await requestLease(pool, {
                indexRootId: "src-1",
                rootPath: "/srv/src-1/profile",
                leaseId: "lease-src",
                leaseKey: "k-src",
                ownerWorkflowId: "profile-src",
                workKind: "profile",
                workId: "profile-src",
                requested: { cpu: 1, memoryGb: 2 },
            })
        )._unsafeUnwrap();
        // The methods of the object, by the object that they name: a lease of an analysis, a lease of an index root,
        // and a lease that no row of the schema has.
        await pool.query(
            `INSERT INTO dbos.workflow_status (workflow_uuid, name, status, object_name, object_id, deduplication_id)
             VALUES ('profile-src', 'index-root-profile', 'PENDING', NULL, NULL, NULL),
                    ('start-a1', 'start', 'PENDING', 'sandboxlease', 'lease-old', NULL),
                    ('tick-src', 'tick', 'ENQUEUED', 'sandboxlease', 'lease-src', 'lease-src:tick'),
                    ('release-other', 'release', 'ENQUEUED', 'sandboxlease', 'a2:other', 'a2:other:release')`,
        );

        await pool.query(await readFile(SCRIPT, "utf8"));

        expect((await workflowStatuses(pool))["other-app"]).toBe("PENDING");
        expect((await workflowStatuses(pool))["turn-old"]).toBe("CANCELLED");
        expect((await workflowStatuses(pool))["profile-src"]).toBe("CANCELLED");
        expect((await workflowStatuses(pool))["start-a1"]).toBe("CANCELLED");
        expect((await workflowStatuses(pool))["tick-src"]).toBe("CANCELLED");
        expect((await workflowStatuses(pool))["release-other"]).toBe("ENQUEUED");
        // A canceled method frees its deduplication key, the same as a cancel of the engine.
        const keys = await pool.query("SELECT deduplication_id FROM dbos.workflow_status WHERE deduplication_id IS NOT NULL");
        expect(keys.rows).toEqual([{ deduplication_id: "a2:other:release" }]);
        await expectWorkEnded(pool);
        expect((await pool.query("SELECT status FROM cortex_source_profiles")).rows).toEqual([{ status: "failed" }]);
        const salt = await pool.query(
            `SELECT data_type, is_nullable, column_default FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'cortex_sandbox_leases' AND column_name = 'exec_salt'`,
        );
        expect(salt.rows).toEqual([{ data_type: "text", is_nullable: "NO", column_default: "(gen_random_uuid())::text" }]);
        // The insert of a lease by the earlier release, with its columns.
        await pool.query(
            `INSERT INTO cortex_sandbox_leases (lease_workflow_id, lease_key, generation, analysis_id, owner_workflow_id, work_kind, work_id, requested, state)
             VALUES ('lw-earlier', 'k', 1, 'a1', 'o', 'run', 'w', '{"cpu":1,"memoryGb":2}', 'requested')`,
        );
        await pool.query(
            `UPDATE cortex_sandbox_leases SET state = 'granted', granted = requested, granted_at = now(), last_used_at = NULL,
                    machine = '{"sandboxId":"sbx"}', machine_generation = 1, release_reason = NULL, released_at = NULL`,
        );
        const { rows } = await pool.query<{ name: string }>("SELECT name FROM cortex_migration WHERE name >= $1", [MIGRATION]);
        expect(rows).toEqual([]);

        // A later start of this release runs those migrations again.
        await migrateTo(pool, LEASE_OBJECT);
        expect((await pool.query("SELECT lease_id, state, machine FROM cortex_sandbox_leases")).rows).toEqual([
            { lease_id: "lw-earlier", state: "released", machine: null },
        ]);
        const after = await pool.query(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_sandbox_leases' AND column_name = 'exec_salt'",
        );
        expect(after.rows).toEqual([]);
    });

    it("merges returned items that share a coalesce key with a new item or another returned item, and keeps all item ids", async () => {
        const { pool } = database;
        await migrateTo(pool, LEASE_OBJECT);
        await makeWorkflowTable(pool);
        await seedCoalesceConflicts(pool);

        await pool.query(await readFile(SCRIPT, "utf8"));

        await expectCoalescedItems(pool);
    });
});

describe("the names of the workflows of the harness", () => {
    it("match assembleCoreRuntime after the retirement of file-index-move", async () => {
        const { assembleCoreRuntime } = await import("../../runtime/assemble.js");
        const { conversationDeps, constructionSandbox, constructionWorkflows } = await import("../../runtime/__fixtures__/construction-core.js");
        const registrations = takeRegistrations();
        try {
            assembleCoreRuntime({
                mcp: { stdio: "allow" },
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                conversation: conversationDeps(),
                workflows: constructionWorkflows(),
                sandbox: constructionSandbox(),
                catalogs: singleCatalog(createInMemoryCatalog()),
            });
        } finally {
            registrations.restore();
        }

        expect([...new Set(registrations.names)].sort()).toEqual(HARNESS_WORKFLOW_NAMES.filter((name) => name !== "file-index-move").sort());
    });
});
