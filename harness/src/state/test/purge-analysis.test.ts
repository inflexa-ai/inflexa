/**
 * The purge reaches the durability engine's own system tables, so it runs against
 * the DBOS rig — a plain Postgres schema has no `dbos` schema to reach. Those
 * tables are SHARED by every test in the process and are partitioned only by
 * unique workflow ids: every workflow row here is seeded under an id minted by
 * `rig.nextWorkflowId`, the data-profile namespace carries a per-run nonce, and
 * the purge only ever deletes ids it read back out of this test's own rows.
 *
 * What a purge under test deliberately does not reach — every row behind a
 * refusal or a stubbed failure — would otherwise outlive the process, since
 * dropping the per-test schema takes nothing out of `dbos`. So `afterAll` deletes
 * exactly the rows this file wrote, scoped to the `executor_id` literal it stamps
 * on all of them and nothing else in the process writes. A delete broader than
 * that literal would destroy other tests' rows.
 *
 * The `cortex_*` rows are seeded with literal SQL rather than through the state
 * modules so the full set of analysis-keyed tables sits in one place. That set is
 * hand-written, so it is pinned against `information_schema` — a table added to the
 * schema with an `analysis_id` column fails that check until it is listed, and
 * listing it then demands a seeded row and a post-purge zero like every other
 * table's. The `dbos` cascade set is hand-written for the same reason and pinned
 * the same way, against the engine's live foreign keys. Drift therefore surfaces
 * as a failure here rather than as a silently missed store.
 *
 * Workflow rows are seeded directly rather than by running workflows — the
 * assertions are about which rows the purge reaches (a run's descendants, the
 * data-profile namespace, and the tables that cascade off `workflow_status`), and
 * a hand-built shape pins that without depending on a live workflow's timing.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { errAsync } from "neverthrow";

import { createDbosLedgerSeeder, WORKFLOW_CASCADE_TABLES, type DbosLedgerSeeder } from "../../__tests__/setup/dbos-ledger.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { createDbosWorkflowPurger } from "../../execution/dbos-workflow-purger.js";
import type { WorkflowPurger } from "../../execution/workflow-purger.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { fileIndexMoveWorkflowId, FILE_INDEX_MOVE_ATTEMPTS } from "../../tasks/file-index-move.js";
import { isSafeId } from "../../workspace/paths.js";
import { searchIndexName } from "../../workspace/search-config.js";
import { createVectorStore } from "../vector-store.js";
import { createAnalysisPurge, type AnalysisPurge } from "../purge-analysis.js";
import { presentAt } from "../../lib/present.js";

/**
 * Stamped on every `dbos.workflow_status` row this file writes, and read back by
 * `afterAll` to reclaim them. Deliberately not the rig's executor id, so the
 * launched engine's recovery pass never claims a seeded PENDING row.
 */
const SEEDED_EXECUTOR_ID = "purge-analysis-test";

/** Every table the purge must clear for an analysis, asserted by name. */
const ANALYSIS_KEYED_TABLES = [
    "cortex_analysis_state",
    "cortex_artifacts",
    "cortex_runs",
    "cortex_step_executions",
    "cortex_plans",
    "cortex_report_versions",
    "cortex_report_session_state",
    "cortex_analysis_threads",
    "cortex_working_memory",
    "cortex_memory_embeddings",
    "cortex_memory_links",
    "cortex_memory_entries",
    "cortex_memory_writes",
    "cortex_asks",
    "cortex_ask_grants",
    "cortex_tool_outputs",
    "cortex_edit_intents",
    "cortex_applied_memory_edits",
    "cortex_authoring_results",
    "cortex_paused_work",
    "cortex_sandbox_leases",
    "cortex_file_index",
    "cortex_file_index_projects",
] as const;

/** Tables whose `analysis_id` names the maker of a row that something else owns. The purge keeps their rows. */
const KEPT_TABLES = ["cortex_downloads"] as const;

const NOTHING_LEFT: Record<string, number> = {
    cortex_analysis_state: 0,
    cortex_artifacts: 0,
    cortex_runs: 0,
    cortex_step_executions: 0,
    cortex_plans: 0,
    cortex_report_versions: 0,
    cortex_report_session_state: 0,
    cortex_analysis_threads: 0,
    cortex_working_memory: 0,
    cortex_memory_embeddings: 0,
    cortex_memory_links: 0,
    cortex_memory_entries: 0,
    cortex_memory_writes: 0,
    cortex_asks: 0,
    cortex_ask_grants: 0,
    cortex_tool_outputs: 0,
    cortex_edit_intents: 0,
    cortex_applied_memory_edits: 0,
    cortex_authoring_results: 0,
    cortex_paused_work: 0,
    cortex_sandbox_leases: 0,
    cortex_file_index: 0,
    cortex_file_index_projects: 0,
};

/** The counts after the purge of a seeded analysis: the row of its lease stays, released, for the sweep. */
const PURGED: Record<string, number> = { ...NOTHING_LEFT, cortex_sandbox_leases: 1 };

/** What `seedAnalysis` writes, so a survival assertion can name the same numbers. */
const FULLY_SEEDED: Record<string, number> = {
    cortex_analysis_state: 1,
    cortex_artifacts: 2,
    cortex_runs: 2,
    cortex_step_executions: 2,
    cortex_plans: 1,
    cortex_report_versions: 2,
    cortex_report_session_state: 2,
    cortex_analysis_threads: 2,
    cortex_working_memory: 1,
    cortex_memory_embeddings: 1,
    cortex_memory_links: 1,
    cortex_memory_entries: 1,
    cortex_memory_writes: 1,
    cortex_asks: 1,
    cortex_ask_grants: 1,
    cortex_tool_outputs: 2,
    cortex_edit_intents: 1,
    cortex_applied_memory_edits: 1,
    cortex_authoring_results: 1,
    cortex_paused_work: 1,
    cortex_sandbox_leases: 1,
    cortex_file_index: 2,
    cortex_file_index_projects: 1,
};

const SEEDED_MESSAGES = 4;

type SeededAnalysis = {
    readonly analysisId: string;
    readonly threadIds: readonly string[];
    /** The `cortex_runs.run_id` values, which are the parent workflow ids directly. */
    readonly runIds: readonly string[];
    /** Every workflow the analysis is traceable to: both runs, the child step, the data profile, the lease method. */
    readonly workflowIds: readonly string[];
};

describe("createAnalysisPurge", () => {
    let rig: DbosTestRig;
    let purger: WorkflowPurger;
    let purge: AnalysisPurge;
    let ledger: DbosLedgerSeeder;
    // A fresh nonce per run keeps the data-profile id namespace clear of rows a
    // previous run of this file left in the shared `dbos` schema.
    const run = randomUUID().slice(0, 8);

    beforeAll(async () => {
        rig = await setupDbosForTests("purge_analysis");
        purger = createDbosWorkflowPurger({ pool: rig.pool });
        purge = createAnalysisPurge({ pool: rig.pool, workflows: purger });
        // Every dependent table is seeded, so the post-purge zero asserted for each
        // stands for a row that was actually there rather than an empty table.
        ledger = createDbosLedgerSeeder({ pool: rig.pool, executorId: SEEDED_EXECUTOR_ID });
    });

    afterAll(async () => {
        // Before the pool goes: every status row this file seeded, and every dependent row seeded beside it.
        await ledger.reclaim();
        await rig.drop();
    });

    /**
     * A populated analysis: a row in every analysis-keyed table, two threads (one
     * archived) with messages, and the workflow footprint a profiled analysis with
     * two runs leaves — one run carrying a child step workflow.
     */
    async function seedAnalysis(analysisId: string, opts?: { readonly vectorIndex?: boolean }): Promise<SeededAnalysis> {
        const now = new Date().toISOString();
        await rig.pool.query({
            text: `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at)
                   VALUES ($1, 'active', $2, $2)`,
            values: [analysisId, now],
        });
        await rig.pool.query({
            text: `INSERT INTO cortex_working_memory (analysis_id, data) VALUES ($1, '{"goal":"g"}'::jsonb)`,
            values: [analysisId],
        });
        await rig.pool.query({
            text: `WITH entry AS (
                       INSERT INTO cortex_memory_entries (id, analysis_id, type, text, confidence, origin, author_kind, author_id)
                       VALUES ($2, $1, 'finding', 'A finding', 'high', 'synthesis', 'agent', 'agent-1')
                       RETURNING id, analysis_id
                   ), link AS (
                       INSERT INTO cortex_memory_links (analysis_id, source_id, relation, target)
                       SELECT analysis_id, id, 'from_run', $3 FROM entry
                   ), embedding AS (
                       INSERT INTO cortex_memory_embeddings (entry_id, analysis_id, embedding)
                       SELECT id, analysis_id, '[1,0,0]'::vector FROM entry
                   )
                   INSERT INTO cortex_memory_writes (call_key, analysis_id, entry_ids)
                   SELECT $2, analysis_id, ARRAY[id] FROM entry`,
            values: [analysisId, `memory-${analysisId}`, `run-${analysisId}`],
        });
        await rig.pool.query({
            text: `INSERT INTO cortex_plans (plan_id, analysis_id, plan, created_at)
                   VALUES ($1, $2, '{"steps":[]}'::jsonb, $3)`,
            values: [`plan-${analysisId}`, analysisId, now],
        });
        await rig.pool.query({
            text: `INSERT INTO cortex_asks (id, analysis_id, user_id, title, command, grant_key, status, created_at)
                   VALUES ($1, $2, 'user-1', 'run it', 'Rscript go.R', 'Rscript go.R', 'resolved', $3)`,
            values: [`ask-${analysisId}`, analysisId, now],
        });
        await rig.pool.query({
            text: `INSERT INTO cortex_ask_grants (analysis_id, user_id, grant_key, created_at) VALUES ($1, 'user-1', 'Rscript go.R', $2)`,
            values: [analysisId, now],
        });

        const threadIds = [`thread-a-${analysisId}`, `thread-b-${analysisId}`];
        for (const [index, threadId] of threadIds.entries()) {
            await rig.pool.query({
                text: `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, deleted_at, user_id)
                       VALUES ($1, $2, 'a thread', $3, 'u-1')`,
                // The second thread is archived — a tombstoned thread is still the
                // analysis's, and the purge takes it and its messages too.
                values: [threadId, analysisId, index === 1 ? new Date() : null],
            });
            for (const seq of [1, 2]) {
                await rig.pool.query({
                    text: `INSERT INTO messages (thread_id, seq, message_envelope, tokens)
                           VALUES ($1, $2, '{"kind":"ai-sdk-model-message"}'::jsonb, 3)`,
                    values: [threadId, seq],
                });
            }
        }

        // A kept text of a chat turn names its thread, and a kept text of a run names none.
        for (const [index, threadId] of [threadIds[0], null].entries()) {
            await rig.pool.query({
                text: `INSERT INTO cortex_tool_outputs (analysis_id, ref, tool_name, tool_call_id, thread_id, content, total_length)
                       VALUES ($1, $2, 'read_file', $3, $4, 'text', 4)`,
                values: [analysisId, `to_${index}`, `toolu_${index}`, threadId],
            });
        }

        await rig.pool.query({
            text: `INSERT INTO cortex_edit_intents (step_key, analysis_id, path, hash_before, hash_after, result, call_record)
                   VALUES ($1, $2, '/a/runs/r1/s1/scripts/run.R', 'sha256:before', 'sha256:after', '{}'::jsonb, '[]'::jsonb)`,
            values: [`wf-${analysisId}:3`, analysisId],
        });

        await rig.pool.query({
            text: "INSERT INTO cortex_applied_memory_edits (call_key, analysis_id) VALUES ($1, $2)",
            values: [`wf-${analysisId}:4`, analysisId],
        });

        await rig.pool.query({
            text: `INSERT INTO cortex_authoring_results (thread_id, call_key, analysis_id, result)
                   VALUES ($1, $2, $3, '{}'::jsonb)`,
            values: [threadIds[0], `wf-${analysisId}:5`, analysisId],
        });

        await rig.pool.query({
            text: `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at)
                   VALUES ($1, $2, 'run', $3, 'paused', '{"kind":"outage"}'::jsonb, 0, $4, NOW())`,
            values: [`wf-${analysisId}:pause`, `run-${analysisId}`, analysisId, `pause:${analysisId}`],
        });

        // One recorded report version sits on each thread. The second reuses the
        // first as its parent. A thread holds at most one version. A version
        // outlives its thread, and only the analysis purge removes it from the store.
        const reportVersionIds = [`rv-1-${analysisId}`, `rv-2-${analysisId}`];
        for (const [index, versionId] of reportVersionIds.entries()) {
            await rig.pool.query({
                text: `INSERT INTO cortex_report_versions
                         (version_id, analysis_id, thread_id, parent_version_id, document, snapshot)
                       VALUES ($1, $2, $3, $4, '{}'::jsonb, '{}'::jsonb)`,
                values: [versionId, analysisId, threadIds[index], index === 0 ? null : reportVersionIds[0]],
            });
        }

        // One live report session-state row sits on each thread. The row holds the
        // pinned snapshot, and the document lands later. A purge of the analysis takes
        // the row through the analysis_id cascade, and the explicit purge delete ahead
        // of it removes the row on a schema whose table predates the key.
        for (const threadId of threadIds) {
            await rig.pool.query({
                text: `INSERT INTO cortex_report_session_state (thread_id, analysis_id, snapshot)
                       VALUES ($1, $2, '{"artifacts":{}}'::jsonb)`,
                values: [threadId, analysisId],
            });
        }

        const runIds = [rig.nextWorkflowId(`run-1-${analysisId}-`), rig.nextWorkflowId(`run-2-${analysisId}-`)];
        for (const [index, runId] of runIds.entries()) {
            await rig.pool.query({
                text: `INSERT INTO cortex_runs (run_id, analysis_id, thread_id, workflow_name, status, started_at)
                       VALUES ($1, $2, $3, 'executeAnalysis', 'completed', $4)`,
                values: [runId, analysisId, threadIds[0], now],
            });
            await rig.pool.query({
                text: `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status)
                       VALUES ($1, $2, $3, 0, 'rna-seq', 'completed')`,
                values: [runId, `step-${index}`, analysisId],
            });
            await rig.pool.query({
                text: `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, source_run, created_at)
                       VALUES ($1, $2, 'h', 1, 'output', $3, $4)`,
                values: [analysisId, `runs/${index}/output/out.csv`, runId, now],
            });
            await ledger.seedWorkflow(runId);
        }

        // A child step workflow of the first run — reachable only as a descendant.
        const childWorkflowId = `${String(runIds[0])}-step-0`;
        await ledger.seedWorkflow(childWorkflowId, runIds[0]);

        // The data-profile attempt, reachable only through its id namespace.
        const dataProfileWorkflowId = `dataprofile:${analysisId}:${run}`;
        await ledger.seedWorkflow(dataProfileWorkflowId);

        // A method of the lease of the child step, reachable only through its id namespace: a method is no
        // descendant of its consumer. The lease has a live machine.
        const leaseId = `${analysisId}:${childWorkflowId}`;
        const methodWorkflowId = `sandboxlease:${leaseId}:start:${run}`;
        await ledger.seedWorkflow(methodWorkflowId);
        await rig.pool.query({
            text: `INSERT INTO cortex_sandbox_leases (lease_id, lease_key, analysis_id, owner_workflow_id, work_kind, work_id, requested, granted, state, sandbox_id, machine, last_used_at)
                   VALUES ($1, $2, $3, $2, 'run', $4, '{"cpu":1,"memoryGb":2}', '{"cpu":1,"memoryGb":2}', 'granted', 'sbx-1', '{"sandboxId":"sbx-1"}', now() - interval '1 hour')`,
            values: [leaseId, childWorkflowId, analysisId, runIds[0]],
        });

        // The file index refuses a row of an id that is not safe, thus such an analysis has no index row.
        if (isSafeId(analysisId)) {
            await rig.pool.query({
                text: `WITH record AS (INSERT INTO cortex_file_index_projects (analysis_id, project_id) VALUES ($1, 'p'))
                   INSERT INTO cortex_file_index (analysis_id, type, entry, embedding)
                   VALUES ($1, 'output', 'runs/0/output/out.csv', '[1,0,0]'), ($1, 'input-group', 'group/g', '[0,1,0]')`,
                values: [analysisId],
            });
        }

        if (opts?.vectorIndex !== false) {
            const store = createVectorStore(rig.pool);
            (await store.createIndex({ indexName: searchIndexName(analysisId), dimension: 3, metric: "cosine" }))._unsafeUnwrap();
        }

        return { analysisId, threadIds, runIds, workflowIds: [...runIds, childWorkflowId, dataProfileWorkflowId, methodWorkflowId] };
    }

    async function countsByAnalysis(analysisId: string): Promise<Record<string, number>> {
        const counts: Record<string, number> = {};
        for (const table of ANALYSIS_KEYED_TABLES) {
            const { rows } = await rig.pool.query<{ n: number }>({
                // A table name cannot be a bind parameter; every value here comes from
                // the literal tuple above, so nothing caller-shaped reaches the SQL.
                text: `SELECT COUNT(*)::int AS n FROM ${table} WHERE analysis_id = $1`,
                values: [analysisId],
            });
            counts[table] = rows[0]?.n ?? 0;
        }
        return counts;
    }

    async function countMessages(threadIds: readonly string[]): Promise<number> {
        const { rows } = await rig.pool.query<{ n: number }>({
            text: `SELECT COUNT(*)::int AS n FROM messages WHERE thread_id = ANY($1)`,
            values: [[...threadIds]],
        });
        return rows[0]?.n ?? 0;
    }

    async function workflowStatuses(workflowIds: readonly string[]): Promise<string[]> {
        const { rows } = await rig.pool.query<{ status: string }>({
            text: `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = ANY($1) ORDER BY workflow_uuid`,
            values: [[...workflowIds]],
        });
        return rows.map((row) => row.status);
    }

    async function vectorTableExists(analysisId: string): Promise<boolean> {
        const { rows } = await rig.pool.query<{ present: boolean }>({
            text: "SELECT to_regclass($1::text) IS NOT NULL AS present",
            values: [searchIndexName(analysisId)],
        });
        return rows[0]?.present ?? false;
    }

    it("leaves no analysis-keyed row, no vector table, and no workflow footprint", async () => {
        const doomed = await seedAnalysis(`purge-full-${run}`);
        const preferenceId = `preference-${run}`;
        await rig.pool.query({
            text: `WITH preference AS (
                       INSERT INTO cortex_user_memory (id, org_id, user_id, text, source, author_kind, author_id, author_chat_id)
                       VALUES ($1, 'org-1', 'u-1', 'Show units', 'stated', 'person', 'u-1', $2)
                       RETURNING id, org_id, user_id
                   )
                   INSERT INTO cortex_memory_writes (call_key, org_id, user_id, entry_ids)
                   SELECT id, org_id, user_id, ARRAY[id] FROM preference`,
            values: [preferenceId, doomed.threadIds[0]],
        });
        // The attempt of a retry run has no analysis id: the foreign key of its run removes it.
        await rig.pool.query({
            text: `INSERT INTO cortex_retry_attempts (attempt_id, run_id, source_run_id, org_id, project_id)
                   VALUES (gen_random_uuid(), $1, $2, 'org-1', 'p-1')`,
            values: [doomed.runIds[1], doomed.runIds[0]],
        });
        const countAttempts = async (): Promise<number> =>
            (
                await rig.pool.query<{ n: number }>({
                    text: "SELECT count(*)::int AS n FROM cortex_retry_attempts WHERE run_id = ANY($1::text[])",
                    values: [doomed.runIds],
                })
            ).rows[0]?.n ?? -1;
        expect(await countAttempts()).toBe(1);

        expect(await countsByAnalysis(doomed.analysisId)).toEqual(FULLY_SEEDED);
        expect(await countMessages(doomed.threadIds)).toBe(SEEDED_MESSAGES);
        expect(await vectorTableExists(doomed.analysisId)).toBe(true);
        expect(await ledger.countStatusRows(doomed.workflowIds)).toBe(5);
        expect(await ledger.countDependentRows(doomed.workflowIds)).toEqual(ledger.dependentRows(5));

        const outcome = (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();
        expect(outcome).toEqual({ threads: 2, messages: SEEDED_MESSAGES, workflows: 5, vectorIndexDropped: true });

        expect(await countsByAnalysis(doomed.analysisId)).toEqual(PURGED);
        const { rows: leases } = await rig.pool.query({
            text: `SELECT state, machine, last_used_at > now() - interval '1 minute' AS marked_now FROM cortex_sandbox_leases WHERE analysis_id = $1`,
            values: [doomed.analysisId],
        });
        expect(leases).toEqual([{ state: "released", machine: null, marked_now: true }]);
        expect(await countAttempts()).toBe(0);
        const { rows: preferences } = await rig.pool.query({
            text: `SELECT p.id, p.text, w.entry_ids FROM cortex_user_memory p
                   JOIN cortex_memory_writes w ON w.call_key = p.id AND w.org_id = p.org_id AND w.user_id = p.user_id
                   WHERE p.id = $1`,
            values: [preferenceId],
        });
        expect(preferences).toEqual([{ id: preferenceId, text: "Show units", entry_ids: [preferenceId] }]);
        expect(await countMessages(doomed.threadIds)).toBe(0);
        expect(await vectorTableExists(doomed.analysisId)).toBe(false);
        // The status rows go, and every dependent row that cascades off them goes with
        // them — that is where the analysis's bulk actually lived.
        expect(await ledger.countStatusRows(doomed.workflowIds)).toBe(0);
        expect(await ledger.countDependentRows(doomed.workflowIds)).toEqual(ledger.dependentRows(0));
    });

    it("covers exactly the analysis-keyed tables the live schema declares", async () => {
        const { rows } = await rig.pool.query<{ table_name: string }>(
            // `current_schema()` resolves the rig's per-test schema: the pool sets
            // `search_path` to it ahead of `public`, so the probe reads the same schema
            // the tables were created in.
            `SELECT table_name FROM information_schema.columns
             WHERE column_name = 'analysis_id' AND table_schema = current_schema()
             ORDER BY table_name`,
        );
        expect(rows.map((row) => row.table_name)).toEqual([...ANALYSIS_KEYED_TABLES, ...KEPT_TABLES].sort());

        // Each covered table is actually seeded, so the all-zero assertion the full
        // purge makes for it is a reclamation rather than an empty table.
        for (const table of ANALYSIS_KEYED_TABLES) {
            expect(FULLY_SEEDED[table]).toBeGreaterThan(0);
        }
    });

    it("covers exactly the dbos tables that cascade off a workflow status row", async () => {
        const { rows } = await rig.pool.query<{ table_name: string }>(
            // The engine owns this schema and adds to it across versions. A table it
            // puts behind an `ON DELETE CASCADE` key is bytes a purge starts reclaiming
            // the moment the key exists, so the set is read back from the live
            // constraints: an unlisted one fails here until it is seeded and asserted
            // like the rest.
            `SELECT c.conrelid::regclass::text AS table_name
               FROM pg_constraint c
              WHERE c.contype = 'f'
                AND c.confrelid = 'dbos.workflow_status'::regclass
                AND c.confdeltype = 'c'`,
        );
        expect(rows.map((row) => row.table_name).sort()).toEqual(WORKFLOW_CASCADE_TABLES.map((table) => `dbos.${table}`).sort());
    });

    it("leaves a second analysis, an orphaned message, the shared corpus, and scheduled workflows untouched", async () => {
        const doomed = await seedAnalysis(`purge-neighbour-${run}`);
        const bystander = await seedAnalysis(`purge-survivor-${run}`);

        // The regulatory corpus is shared: no analysis owns a chunk of it.
        await rig.pool.query({
            text: `INSERT INTO cortex_regulatory_chunks (source, doc_id, doc_title, doc_url, chunk_index, chunk_text)
                   VALUES ('FDA-CDER', $1, 'A guidance', 'https://example.invalid/g', 0, 'text')`,
            values: [`doc-${run}`],
        });
        // A message whose thread row is gone carries no analysis attribution, so no
        // purge can reach it — the spec's "unreachable by construction" exclusion.
        const orphanThreadId = `purge-orphan-thread-${run}`;
        await rig.pool.query({
            text: `INSERT INTO messages (thread_id, seq, message_envelope, tokens)
                   VALUES ($1, 1, '{"kind":"ai-sdk-model-message"}'::jsonb, 3)`,
            values: [orphanThreadId],
        });
        // A scheduled operational workflow belongs to no analysis: nothing maps it to
        // one, and no purge can or should reach it.
        const scheduled = rig.nextWorkflowId("purge-scheduled-");
        await ledger.seedWorkflow(scheduled);

        (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();

        expect(await countsByAnalysis(bystander.analysisId)).toEqual(FULLY_SEEDED);
        expect(await countMessages(bystander.threadIds)).toBe(SEEDED_MESSAGES);
        expect(await vectorTableExists(bystander.analysisId)).toBe(true);
        expect(await ledger.countStatusRows(bystander.workflowIds)).toBe(5);
        expect(await ledger.countDependentRows(bystander.workflowIds)).toEqual(ledger.dependentRows(5));

        const { rows: survivors } = await rig.pool.query<{ chunks: number; orphans: number }>({
            text: `SELECT (SELECT COUNT(*)::int FROM cortex_regulatory_chunks WHERE doc_id = $1) AS chunks,
                          (SELECT COUNT(*)::int FROM messages WHERE thread_id = $2) AS orphans`,
            values: [`doc-${run}`, orphanThreadId],
        });
        expect(survivors[0]).toEqual({ chunks: 1, orphans: 1 });

        expect(await ledger.countStatusRows([scheduled])).toBe(1);
        expect(await ledger.countDependentRows([scheduled])).toEqual(ledger.dependentRows(1));
    });

    it("removes each kept tool output of the analysis, and keeps the one of a second analysis under the same reference", async () => {
        const doomed = await seedAnalysis(`purge-kept-${run}`, { vectorIndex: false });
        const bystander = await seedAnalysis(`purge-kept-other-${run}`, { vectorIndex: false });

        (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();

        const { rows } = await rig.pool.query<{ analysis_id: string; ref: string }>({
            text: `SELECT analysis_id, ref FROM cortex_tool_outputs WHERE analysis_id = ANY($1) ORDER BY analysis_id, ref`,
            values: [[doomed.analysisId, bystander.analysisId]],
        });
        expect(rows).toEqual([
            { analysis_id: bystander.analysisId, ref: "to_0" },
            { analysis_id: bystander.analysisId, ref: "to_1" },
        ]);
    });

    it("reclaims a data-profile workflow from its id namespace", async () => {
        // No runs at all: the only route to this workflow is the
        // `dataprofile:{analysisId}:` namespace, so nothing in `cortex_runs` can be
        // standing in for the reclamation.
        const analysisId = `purge-profiled-${run}`;
        const now = new Date().toISOString();
        await rig.pool.query({
            text: `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', $2, $2)`,
            values: [analysisId, now],
        });
        const profileWorkflowId = `dataprofile:${analysisId}:${run}`;
        await ledger.seedWorkflow(profileWorkflowId);

        const outcome = (await purge.purgeAnalysis(analysisId))._unsafeUnwrap();
        expect(outcome.workflows).toBe(1);

        expect(await ledger.countStatusRows([profileWorkflowId])).toBe(0);
        expect(await ledger.countDependentRows([profileWorkflowId])).toEqual(ledger.dependentRows(0));
    });

    it("reclaims a method of a lease from its id namespace", async () => {
        // A method of a lease is detached from its consumer, thus no run and no descendant
        // walk reaches it: the `sandboxlease:{analysisId}:` namespace is the only route.
        const analysisId = `purge-leased-${run}`;
        const now = new Date().toISOString();
        await rig.pool.query({
            text: `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', $2, $2)`,
            values: [analysisId, now],
        });
        const methodWorkflowId = `sandboxlease:${analysisId}:step-wf-${run}:release:${run}`;
        await ledger.seedWorkflow(methodWorkflowId);

        const outcome = (await purge.purgeAnalysis(analysisId))._unsafeUnwrap();
        expect(outcome.workflows).toBe(1);

        expect(await ledger.countStatusRows([methodWorkflowId])).toBe(0);
        expect(await ledger.countDependentRows([methodWorkflowId])).toEqual(ledger.dependentRows(0));
    });

    it("reclaims the workflows that move the old index of the analysis, and leaves those of an analysis whose id differs by one character", async () => {
        // The move of an old table is detached from each run and each profile: its id namespace is the only route.
        // `_` is a wildcard of `LIKE`, thus the neighbour differs from the analysis at the place of a `_`.
        const analysisId = `purge_mv_${run}`;
        const neighbourId = `purgeXmv_${run}`;
        const moves = (id: string): string[] => Array.from({ length: FILE_INDEX_MOVE_ATTEMPTS }, (_, index) => fileIndexMoveWorkflowId(id, index + 1));
        for (const id of [...moves(analysisId), ...moves(neighbourId)]) await ledger.seedWorkflow(id);
        await rig.pool.query(
            `WITH record AS (INSERT INTO cortex_file_index_projects (analysis_id, project_id) VALUES ($1, 'p'))
             INSERT INTO cortex_file_index (analysis_id, type, entry, embedding) VALUES ($1, 'output', 'a.csv', '[1,0,0]')`,
            [analysisId],
        );

        const outcome = (await purge.purgeAnalysis(analysisId))._unsafeUnwrap();

        expect(outcome.workflows).toBe(FILE_INDEX_MOVE_ATTEMPTS);
        expect(await ledger.countStatusRows(moves(analysisId))).toBe(0);
        expect(await ledger.countDependentRows(moves(analysisId))).toEqual(ledger.dependentRows(0));
        expect(await ledger.countStatusRows(moves(neighbourId))).toBe(FILE_INDEX_MOVE_ATTEMPTS);
    });

    it("leaves no thread row and no message for an analysis whose threads form a hierarchy", async () => {
        // A thread may name another as its parent, and the column that records it
        // references the same table with ON DELETE CASCADE — so removing any thread
        // row silently takes its whole subtree, including rows the statement's own
        // predicate never named. That is what fixes the order here: the messages go
        // first, joined through the thread rows, because a thread delete running
        // ahead of them would let the cascade drop a descendant whose transcript is
        // still on disk. `messages` carries no foreign key and the join through
        // `cortex_analysis_threads` is the only route to it, so those rows would
        // belong to no analysis and no later purge of any scope could reach them.
        // The tree is three deep because a cascade reaches a grandchild too, and a
        // single generation would pass whatever the order.
        const analysisId = `purge-hierarchy-${run}`;
        // Built through the store rather than with the literal SQL the fixture above
        // uses, because the parent and its anchor are exactly what the store
        // validates: a hierarchy it accepted is a shape a purge really meets on disk,
        // where a hand-written one could be a shape nothing can produce.
        const threads = createThreadStore(rig.pool);
        const root = `hierarchy-root-${run}`;
        const child = `hierarchy-child-${run}`;
        const grandchild = `hierarchy-grandchild-${run}`;
        const threadIds = [root, child, grandchild];

        (await threads.createThread({ userId: "u-1", threadId: root, analysisId, title: "The conversation" }))._unsafeUnwrap();
        (
            await threads.createThread({
                userId: "u-1",
                threadId: child,
                analysisId,
                title: "A report session",
                type: "report",
                parentThreadId: root,
                parentSeq: 2,
            })
        )._unsafeUnwrap();
        (
            await threads.createThread({
                userId: "u-1",
                threadId: grandchild,
                analysisId,
                title: "Spawned from the report",
                type: "report",
                parentThreadId: child,
                parentSeq: 1,
            })
        )._unsafeUnwrap();

        // Every level holds a transcript, the deepest one included: `messages` carries
        // no key back to the thread rows, so a reclamation that lost track of the
        // grandchild would leave its rows with nothing naming them.
        const transcripts: readonly (readonly [string, number])[] = [
            [root, 1],
            [root, 2],
            [child, 1],
            [grandchild, 1],
        ];
        for (const [threadId, seq] of transcripts) {
            await rig.pool.query({
                text: `INSERT INTO messages (thread_id, seq, message_envelope, tokens)
                       VALUES ($1, $2, '{"kind":"ai-sdk-model-message"}'::jsonb, 3)`,
                values: [threadId, seq],
            });
        }

        // The key is read out of the live schema rather than assumed, because the
        // cascade hanging off it is the whole hazard. Without the key the rows below
        // are three unconstrained inserts, no thread delete can reach past the row it
        // names, and the ordering this test holds stops mattering — leaving it green
        // for a reason that has nothing to do with what it is here to hold.
        const { rows: selfKeys } = await rig.pool.query<{ n: number }>(
            `SELECT COUNT(*)::int AS n FROM pg_constraint
             WHERE contype = 'f'
               AND conrelid = 'cortex_analysis_threads'::regclass
               AND confrelid = 'cortex_analysis_threads'::regclass`,
        );
        expect(selfKeys[0]?.n).toBe(1);

        // Read back before the purge, so the tree cannot quietly be three unrelated
        // rows and let the assertions below pass without any key having been tested.
        const { rows: links } = await rig.pool.query<{ thread_id: string; parent_thread_id: string | null }>({
            text: `SELECT thread_id, parent_thread_id FROM cortex_analysis_threads WHERE analysis_id = $1 ORDER BY thread_id`,
            values: [analysisId],
        });
        expect(links).toEqual([
            { thread_id: child, parent_thread_id: root },
            { thread_id: grandchild, parent_thread_id: child },
            { thread_id: root, parent_thread_id: null },
        ]);
        expect(await countsByAnalysis(analysisId)).toEqual({ ...NOTHING_LEFT, cortex_analysis_threads: 3 });
        expect(await countMessages(threadIds)).toBe(transcripts.length);

        // The message tally is what holds the order. Reverse the two deletes and the
        // cascade takes every thread row first, so the messages delete joins through
        // an empty table and reclaims nothing — this reads 0 rather than one per
        // transcript, while every other assertion here still passes.
        const outcome = (await purge.purgeAnalysis(analysisId))._unsafeUnwrap();
        expect(outcome).toEqual({ threads: 3, messages: transcripts.length, workflows: 0, vectorIndexDropped: false });

        expect(await countsByAnalysis(analysisId)).toEqual(NOTHING_LEFT);
        expect(await countMessages(threadIds)).toBe(0);
    });

    it("removes the recorded message ids of the threads of the analysis, and keeps those of a second analysis and of a thread with no row", async () => {
        const doomed = await seedAnalysis(`purge-ids-${run}`, { vectorIndex: false });
        const bystander = await seedAnalysis(`purge-ids-survivor-${run}`, { vectorIndex: false });
        const orphanThreadId = `purge-ids-orphan-${run}`;
        const threadIds = [...doomed.threadIds, ...bystander.threadIds, orphanThreadId];
        for (const threadId of threadIds) {
            await rig.pool.query({
                text: `INSERT INTO cortex_message_ids (thread_id, message_id, seq) VALUES ($1, $2, 1), ($1, $3, 2)`,
                values: [threadId, `user-${threadId}`, `assistant-${threadId}`],
            });
        }
        const recordedCount = async (ids: readonly string[]): Promise<number> => {
            const { rows } = await rig.pool.query<{ n: number }>({
                text: `SELECT COUNT(*)::int AS n FROM cortex_message_ids WHERE thread_id = ANY($1)`,
                values: [[...ids]],
            });
            return rows[0]?.n ?? 0;
        };

        (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();

        expect(await recordedCount(doomed.threadIds)).toBe(0);
        expect(await recordedCount(bystander.threadIds)).toBe(4);
        expect(await recordedCount([orphanThreadId])).toBe(2);
    });

    it("removes the turn records of a conversation thread and of its child thread", async () => {
        const doomed = await seedAnalysis(`purge-turns-${run}`, { vectorIndex: false });
        const child = `turns-child-${run}`;
        (
            await createThreadStore(rig.pool).createThread({
                userId: "u-1",
                threadId: child,
                analysisId: doomed.analysisId,
                title: "A report session",
                type: "report",
                parentThreadId: doomed.threadIds[0],
                parentSeq: 2,
            })
        )._unsafeUnwrap();
        const threadIds = [presentAt(doomed.threadIds, 0), child];
        for (const threadId of threadIds) {
            await rig.pool.query({
                text: `INSERT INTO cortex_thread_turns (thread_id, start_seq, status, closed_at) VALUES ($1, 1, 'done', NOW())`,
                values: [threadId],
            });
        }

        (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();

        const { rows } = await rig.pool.query<{ n: number }>({
            text: `SELECT COUNT(*)::int AS n FROM cortex_thread_turns WHERE thread_id = ANY($1)`,
            values: [threadIds],
        });
        expect(rows[0]?.n).toBe(0);
    });

    it("removes the inbox, the wake records, the run subscriptions, the dead letters, and the background calls of each thread", async () => {
        const doomed = await seedAnalysis(`purge-inbox-${run}`, { vectorIndex: false });
        const bystander = await seedAnalysis(`purge-inbox-survivor-${run}`, { vectorIndex: false });
        const seed = async (threadId: string): Promise<void> => {
            await rig.pool.query({
                text: `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, payload) VALUES ($1 || ':i', $1, 'call.done', 'call', true, 1, '{}')`,
                values: [threadId],
            });
            await rig.pool.query({ text: "INSERT INTO cortex_inbox_item_ids (item_id, thread_id) VALUES ($1 || ':i', $1)", values: [threadId] });
            await rig.pool.query({ text: "INSERT INTO cortex_thread_wakes (thread_id, turn_id) VALUES ($1, 'notify')", values: [threadId] });
            await rig.pool.query({ text: "INSERT INTO cortex_run_subscriptions (run_id, thread_id, mode) VALUES ('run', $1, 'wake')", values: [threadId] });
            await rig.pool.query({
                text: "INSERT INTO cortex_agent_dead_letters (thread_id, handle, kind, reason, payload) VALUES ($1, 'planner', 'agent.answer', 'already_answered', '{}')",
                values: [threadId],
            });
            await rig.pool.query({
                text: `INSERT INTO cortex_background_calls (call_id, short_id, thread_id, turn_id, tool_call_id, tool, class, state, executor_id, incarnation, lease_expires_at)
                       VALUES ($1 || ':c', 'c-1', $1, 'turn', 'tc', 'lookup', 'memory', 'done', 'host', 'inc', NOW())`,
                values: [threadId],
            });
            await rig.pool.query({
                text: "INSERT INTO cortex_call_parts (call_id, seq, frame, durable) VALUES ($1 || ':c', 0, '{}', true)",
                values: [threadId],
            });
        };
        const counts = async (threadIds: readonly string[]): Promise<number[]> => {
            const out: number[] = [];
            for (const sql of [
                "SELECT COUNT(*)::int AS n FROM cortex_inbox_items WHERE thread_id = ANY($1)",
                "SELECT COUNT(*)::int AS n FROM cortex_inbox_item_ids WHERE thread_id = ANY($1)",
                "SELECT COUNT(*)::int AS n FROM cortex_thread_wakes WHERE thread_id = ANY($1)",
                "SELECT COUNT(*)::int AS n FROM cortex_run_subscriptions WHERE thread_id = ANY($1)",
                "SELECT COUNT(*)::int AS n FROM cortex_agent_dead_letters WHERE thread_id = ANY($1)",
                "SELECT COUNT(*)::int AS n FROM cortex_background_calls WHERE thread_id = ANY($1)",
                "SELECT COUNT(*)::int AS n FROM cortex_call_parts WHERE call_id IN (SELECT call_id FROM cortex_background_calls WHERE thread_id = ANY($1)) OR call_id = ANY(SELECT t || ':c' FROM unnest($1::text[]) AS t)",
            ]) {
                const { rows } = await rig.pool.query<{ n: number }>({ text: sql, values: [threadIds] });
                out.push(rows[0]?.n ?? 0);
            }
            return out;
        };
        for (const threadId of [...doomed.threadIds, ...bystander.threadIds]) await seed(threadId);

        (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();

        expect(await counts(doomed.threadIds)).toEqual([0, 0, 0, 0, 0, 0, 0]);
        const kept = bystander.threadIds.length;
        expect(await counts(bystander.threadIds)).toEqual([kept, kept, kept, kept, kept, kept, kept]);
    });

    it("removes the analysis's plans on a schema that has no cascade to fall back on", async () => {
        // A schema of its own, with the plans-to-state foreign key removed, so the
        // plan row is reachable only by the purge's own statement. This is the shape
        // of a database whose `cortex_plans` predates the key: the table exists, so
        // the state DDL adds no constraint to it, and nothing cascades.
        const isolated = await withSchema("purge_analysis_no_cascade");
        try {
            const cascadesToState = async (): Promise<number> => {
                const { rows } = await isolated.pool.query<{ n: number }>(
                    `SELECT COUNT(*)::int AS n FROM pg_constraint
                     WHERE contype = 'f'
                       AND conrelid = 'cortex_plans'::regclass
                       AND confrelid = 'cortex_analysis_state'::regclass`,
                );
                return rows[0]?.n ?? 0;
            };
            expect(await cascadesToState()).toBe(1);
            // Named by Postgres's default for an inline column key. A rename would make
            // this throw rather than quietly leave the cascade in place and let the
            // assertions below pass for the wrong reason.
            await isolated.pool.query("ALTER TABLE cortex_plans DROP CONSTRAINT cortex_plans_analysis_id_fkey");
            expect(await cascadesToState()).toBe(0);

            const analysisId = `purge-nocascade-${run}`;
            const now = new Date().toISOString();
            await isolated.pool.query({
                text: `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES ($1, 'active', $2, $2)`,
                values: [analysisId, now],
            });
            await isolated.pool.query({
                text: `INSERT INTO cortex_plans (plan_id, analysis_id, plan, created_at) VALUES ($1, $2, '{"steps":[]}'::jsonb, $3)`,
                values: [`plan-${analysisId}`, analysisId, now],
            });

            const isolatedPurge = createAnalysisPurge({
                pool: isolated.pool,
                workflows: createDbosWorkflowPurger({ pool: isolated.pool }),
            });
            (await isolatedPurge.purgeAnalysis(analysisId))._unsafeUnwrap();

            const { rows } = await isolated.pool.query<{ plans: number; state: number }>({
                text: `SELECT (SELECT COUNT(*)::int FROM cortex_plans WHERE analysis_id = $1) AS plans,
                              (SELECT COUNT(*)::int FROM cortex_analysis_state WHERE analysis_id = $1) AS state`,
                values: [analysisId],
            });
            expect(rows[0]).toEqual({ plans: 0, state: 0 });
        } finally {
            await isolated.drop();
        }
    });

    it("succeeds reporting nothing for an analysis with no rows anywhere", async () => {
        const outcome = (await purge.purgeAnalysis(`purge-unknown-${run}`))._unsafeUnwrap();
        expect(outcome).toEqual({ threads: 0, messages: 0, workflows: 0, vectorIndexDropped: false });
    });

    it("keeps the last use of a lease that is released already", async () => {
        const doomed = await seedAnalysis(`purge-released-${run}`);
        await rig.pool.query({
            text: `UPDATE cortex_sandbox_leases SET state = 'released', machine = NULL, last_used_at = '2026-01-01T00:00:00Z' WHERE analysis_id = $1`,
            values: [doomed.analysisId],
        });

        (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();

        const { rows } = await rig.pool.query({
            text: `SELECT last_used_at = '2026-01-01T00:00:00Z' AS kept FROM cortex_sandbox_leases WHERE analysis_id = $1`,
            values: [doomed.analysisId],
        });
        expect(rows).toEqual([{ kept: true }]);
    });

    it("succeeds reporting nothing on a second purge of the same analysis", async () => {
        const doomed = await seedAnalysis(`purge-twice-${run}`);

        const first = (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();
        expect(first.threads).toBe(2);

        const second = (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();
        expect(second).toEqual({ threads: 0, messages: 0, workflows: 0, vectorIndexDropped: false });
    });

    it("reports no vector index dropped when the analysis never had one", async () => {
        const doomed = await seedAnalysis(`purge-noindex-${run}`, { vectorIndex: false });
        expect(await vectorTableExists(doomed.analysisId)).toBe(false);

        const outcome = (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();
        expect(outcome).toEqual({ threads: 2, messages: SEEDED_MESSAGES, workflows: 5, vectorIndexDropped: false });
        expect(await countsByAnalysis(doomed.analysisId)).toEqual(PURGED);
    });

    it("returns an error and deletes nothing when a workflow cannot be cancelled", async () => {
        const doomed = await seedAnalysis(`purge-nocancel-${run}`);

        // Only cancellation is stubbed; deletion still reaches the real ledger, so a
        // purge that pressed on regardless would show up as missing rows below.
        const cancelRefused: WorkflowPurger = {
            findByIdPrefix: (prefix) => purger.findByIdPrefix(prefix),
            cancel: () => errAsync({ type: "mutation_failed", op: "stub.cancel", cause: new Error("cancel refused") }),
            deleteWorkflows: (ids, includeDescendants) => purger.deleteWorkflows(ids, includeDescendants),
        };
        const refusing = createAnalysisPurge({ pool: rig.pool, workflows: cancelRefused });

        const failure = (await refusing.purgeAnalysis(doomed.analysisId))._unsafeUnwrapErr();
        expect(failure.op).toBe("stub.cancel");

        expect(await countsByAnalysis(doomed.analysisId)).toEqual(FULLY_SEEDED);
        expect(await countMessages(doomed.threadIds)).toBe(SEEDED_MESSAGES);
        expect(await vectorTableExists(doomed.analysisId)).toBe(true);
        expect(await ledger.countStatusRows(doomed.workflowIds)).toBe(5);
    });

    it("returns an error and destroys nothing for an analysis id outside the purgeable shape", async () => {
        // An uppercase letter and a dot both survive `searchIndexName`, which only
        // swaps hyphens for underscores, so neither may reach the interpolated DDL. No
        // vector table is seeded because none can be: the vector store refuses the same
        // name on the write side.
        const analysisId = `Purge.Unsafe-${run}`;
        const doomed = await seedAnalysis(analysisId, { vectorIndex: false });

        const failure = (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrapErr();
        expect(failure.op).toBe("purgeAnalysis.analysisId");

        // The refusal lands ahead of every destructive stage, so an id whose shape can
        // never conform cannot leave the analysis reclaimed-but-unreportable: its rows
        // are all still here, and a retry answers the same way at no cost.
        expect(await countsByAnalysis(doomed.analysisId)).toEqual(FULLY_SEEDED);
        expect(await countMessages(doomed.threadIds)).toBe(SEEDED_MESSAGES);
        expect(await ledger.countStatusRows(doomed.workflowIds)).toBe(5);
        expect(await ledger.countDependentRows(doomed.workflowIds)).toEqual(ledger.dependentRows(5));
        // Untouched by the cancel stage too, which never ran.
        expect(await workflowStatuses(doomed.workflowIds)).toEqual(["PENDING", "PENDING", "PENDING", "PENDING", "PENDING"]);
    });

    it("returns an error and destroys nothing for an analysis id carrying the workflow-namespace delimiter", async () => {
        // Profile workflows are found by the prefix `dataprofile:{analysisId}:`,
        // matched with `starts_with` and no delimiter check. An id holding a `:` is
        // ambiguous in that namespace: `dataprofile:a:` is equally a prefix of every
        // workflow id of an analysis named `a:x`, and each id the prefix returns is
        // cancelled and then deleted with its descendants — another analysis's ledger
        // rows and everything cascading off them. The id shape is what refuses it, so
        // the check cannot be narrowed to the derived table name without re-opening
        // this.
        const analysisId = `purge-colon-${run}:child`;
        const doomed = await seedAnalysis(analysisId, { vectorIndex: false });

        const failure = (await purge.purgeAnalysis(analysisId))._unsafeUnwrapErr();
        expect(failure.op).toBe("purgeAnalysis.analysisId");

        expect(await countsByAnalysis(analysisId)).toEqual({ ...FULLY_SEEDED, cortex_file_index: 0, cortex_file_index_projects: 0 });
        expect(await countMessages(doomed.threadIds)).toBe(SEEDED_MESSAGES);
        expect(await ledger.countStatusRows(doomed.workflowIds)).toBe(5);
        expect(await ledger.countDependentRows(doomed.workflowIds)).toEqual(ledger.dependentRows(5));
        expect(await workflowStatuses(doomed.workflowIds)).toEqual(["PENDING", "PENDING", "PENDING", "PENDING", "PENDING"]);
    });

    it("returns an error for an empty analysis id, which derives a table belonging to no analysis", async () => {
        // The empty id derives the bare table prefix — a legal identifier that would
        // pass any check made of the derived name alone, while `dataprofile::` is a
        // prefix of every data-profile workflow in the ledger.
        expect(searchIndexName("")).toBe("search_");

        const failure = (await purge.purgeAnalysis(""))._unsafeUnwrapErr();
        expect(failure.op).toBe("purgeAnalysis.analysisId");
    });

    it("returns an error for an analysis id whose derived table name outgrows the identifier limit", async () => {
        // Postgres keeps only the first 63 bytes of an identifier, so two ids sharing a
        // long enough prefix derive one table — and a purge of either would drop the
        // other analysis's index.
        const analysisId = "a".repeat(60);
        const twin = `${analysisId}b`;
        expect(searchIndexName(analysisId).slice(0, 63)).toBe(searchIndexName(twin).slice(0, 63));

        const failure = (await purge.purgeAnalysis(analysisId))._unsafeUnwrapErr();
        expect(failure.op).toBe("purgeAnalysis.vectorIndexName");
    });

    it("returns an error and rolls the whole cortex stage back when one of its deletes fails", async () => {
        const doomed = await seedAnalysis(`purge-rollback-${run}`);

        // The asks delete sits in the middle of the shared transaction: the messages,
        // the thread rows, the artifacts, the step executions, the runs, and the working
        // memory have all already been deleted on the same client when this raises —
        // the partway state the transaction exists to undo.
        await rig.pool.query(
            `CREATE FUNCTION purge_asks_boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated asks delete failure'; END; $$ LANGUAGE plpgsql`,
        );
        await rig.pool.query("CREATE TRIGGER purge_asks_boom_trg BEFORE DELETE ON cortex_asks FOR EACH ROW EXECUTE FUNCTION purge_asks_boom()");
        try {
            // The failing statement names which delete broke, so the rows below are the
            // rollback's work and not deletes that never got their turn.
            const failure = (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrapErr();
            expect(failure.op).toBe("purgeAnalysis.asks");

            expect(await countsByAnalysis(doomed.analysisId)).toEqual(FULLY_SEEDED);
            expect(await countMessages(doomed.threadIds)).toBe(SEEDED_MESSAGES);
            // The drop is the stage after the transaction, so it never ran either.
            expect(await vectorTableExists(doomed.analysisId)).toBe(true);
        } finally {
            // The rig's pool is shared by every test in this file, so the trigger cannot
            // be left standing on the schema's `cortex_asks`.
            await rig.pool.query("DROP TRIGGER purge_asks_boom_trg ON cortex_asks");
            await rig.pool.query("DROP FUNCTION purge_asks_boom()");
        }
    });

    it("returns an error and keeps the workflow id mapping when the workflow delete fails", async () => {
        const doomed = await seedAnalysis(`purge-nodelete-${run}`);

        // Only deletion is stubbed; cancellation still reaches the real ledger, so the
        // failure lands exactly at the stage whose placement this pins.
        const deleteRefused: WorkflowPurger = {
            findByIdPrefix: (prefix) => purger.findByIdPrefix(prefix),
            cancel: (ids) => purger.cancel(ids),
            deleteWorkflows: () => errAsync({ type: "mutation_failed", op: "stub.deleteWorkflows", cause: new Error("delete refused") }),
        };
        const refusing = createAnalysisPurge({ pool: rig.pool, workflows: deleteRefused });

        const failure = (await refusing.purgeAnalysis(doomed.analysisId))._unsafeUnwrapErr();
        expect(failure.op).toBe("stub.deleteWorkflows");

        // `cortex_runs.run_id` IS the parent workflow id, and together with the
        // `dataprofile:{analysisId}:` namespace it is the only mapping from an analysis
        // to its workflows. It survives the failed stage, so the ledger rows this
        // attempt left behind are still reachable.
        const { rows } = await rig.pool.query<{ run_id: string }>({
            text: `SELECT run_id FROM cortex_runs WHERE analysis_id = $1`,
            values: [doomed.analysisId],
        });
        expect(rows.map((row) => row.run_id).sort()).toEqual([...doomed.runIds].sort());
        expect(await countsByAnalysis(doomed.analysisId)).toEqual(FULLY_SEEDED);
        expect(await ledger.countStatusRows(doomed.workflowIds)).toBe(5);

        // What the surviving mapping is for: a retry over a working seam still finds
        // all five workflows and reclaims the whole footprint.
        const retried = (await purge.purgeAnalysis(doomed.analysisId))._unsafeUnwrap();
        expect(retried).toEqual({ threads: 2, messages: SEEDED_MESSAGES, workflows: 5, vectorIndexDropped: true });
        expect(await ledger.countStatusRows(doomed.workflowIds)).toBe(0);
        expect(await ledger.countDependentRows(doomed.workflowIds)).toEqual(ledger.dependentRows(0));
    });
});
