/**
 * End each workflow of the earlier release, once, before `DBOS.launch()`. The stored session of this release names
 * the project of an analysis, and a workflow that the earlier release stored has no project. Thus no such workflow
 * resumes, and no reader meets its rows: a host stops each replica of the earlier release before a replica of this
 * release starts.
 *
 * The migration sets to `CANCELLED` each `PENDING`, `ENQUEUED`, or `DELAYED` row of `dbos.workflow_status` whose name
 * is in {@link HARNESS_WORKFLOW_NAMES} or in {@link RETIRED_HARNESS_WORKFLOW_NAMES}, and that one of two ties selects,
 * and no other row. A host can run another DBOS application on the same database, and one `dbos` schema serves the
 * state tables of each harness schema of that database.
 *
 * - The state schema of the migration owns the row. The name does not tell the schemas apart, thus a row is owned when
 *   its id, or the id of one of its ancestors, is named by a row of a `cortex_*` table of this schema: a run, the child
 *   workflow of a step, a lease, the profile of an analysis, the open turn of a thread, or a pause. Each of those is a
 *   probe by key of a small or an indexed set, thus the statement reads no table of steps in full.
 * - The chain of the row, the row or an ancestor, has a name in {@link SCHEDULED_WORKFLOW_NAMES}. A scheduled
 *   workflow belongs to no schema and its scheduler starts it again, thus the cancel of its pending row loses no
 *   work, in any schema. The cancel also stops a row of a retired name from failing each recovery until the limit.
 *
 * The migrations run before the assembly registers the workflows, thus the names are a constant, and a test keeps the
 * constant equal to the names that `assembleCoreRuntime` registers.
 * An absent `dbos.workflow_status` (a first boot) holds nothing to end. Then the migration ends the rows of the work the
 * same as a stop: a running run fails and its running steps end as canceled, a running analysis profile fails, a turn
 * releases the claim of its thread and its open record, and the items that a turn took and did not store go back to
 * the inbox. It deletes each row of `cortex_paused_work`. The lease reconciler then removes the machines of the leases
 * of the ended work.
 *
 * A schema that holds no thread, no analysis, no run, and no pause ran no work of an earlier release. Thus the migration
 * ends nothing there.
 *
 * `scripts/end-the-workflows-of-the-release.sql` ends the work of this release for a rollback by hand.
 */

import { sql, type RawBuilder } from "kysely";
import type { Migration } from "kysely/migration";

/**
 * The name of each workflow that `assembleCoreRuntime` registers. A method of the durable object `sandboxlease`
 * (`release`, `start`, `tick`) has its bare name, and its row names the object.
 */
export const HARNESS_WORKFLOW_NAMES: readonly string[] = [
    "chat-turn",
    "data-profile",
    "executeAnalysis",
    "file-index-move",
    "index-root-profile",
    "release",
    "run-agent-turn",
    "sandbox-reconciler",
    "sandbox-step",
    "start",
    "sub-agent.analogical-reasoner",
    "sub-agent.planner",
    "sub-agent.runner",
    "tick",
];

/**
 * The name of each workflow that a `harness-v*` release registered with `DBOS.registerWorkflow` and that this release
 * does not register. At each launch DBOS recovers a pending row, and the row of a name that no code registers fails
 * each attempt until the recovery limit of the row. A host can run another DBOS application on the same database, thus
 * the list names only workflows of the harness.
 */
const RETIRED_HARNESS_WORKFLOW_NAMES: readonly string[] = [
    "derive-table-exec",
    "ephemeral",
    "executeTargetAssessment",
    "extract-values",
    "sandbox-lease",
    "sandbox-reaper",
    "source-profile",
    "sandbox-watchdog-parent",
    "sandbox-watchdog-shard",
    "sub-agent.literature-reviewer",
];

/**
 * The name of each scheduled workflow of the harness, the live one and the retired ones. A scheduler starts such a
 * workflow again at its next tick, and no `cortex_*` row names it, thus it belongs to no state schema. A cancel of its
 * pending row in any schema loses no work, and a row of a retired name fails each recovery until the recovery limit.
 * The shard of a watchdog is not here: its parent, a watchdog, holds it in the chain.
 */
export const SCHEDULED_WORKFLOW_NAMES: readonly string[] = ["sandbox-reaper", "sandbox-reconciler", "sandbox-watchdog-parent"];

/** The error of a run and of a step that the end of the release stopped. */
export const RELEASE_END_REASON = "The work stopped at an upgrade of the harness.";

/** The error of a stopped data profile, the same text as `DATA_PROFILE_STOPPED` of a stop. */
const PROFILE_STOPPED = "Data profiling was stopped";

/** The time text of the rows of this table family: the ISO shape of `Date.toISOString()`, from the database clock. */
const NOW_ISO = sql.raw(`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

/**
 * Set to `CANCELLED` each `PENDING`, `ENQUEUED`, or `DELAYED` workflow whose name is in `names`, and whose chain, the
 * workflow or an ancestor, holds an id that a `cortex_*` row of the state schema of the migration names, or a link that
 * `alsoOwned` selects. `alsoOwned` is a condition on one link of the chain (`chain.ancestor_id`, `chain.ancestor_name`).
 */
export async function cancelWorkflowsOfThisSchema(db: Parameters<Migration["up"]>[0], names: readonly string[], alsoOwned: RawBuilder<unknown>): Promise<void> {
    // Each status is its own equality, thus the scan reads the partial indexes of DBOS on the statuses that
    // still run, and not the whole history of the workflows. The chain walks from each such workflow up its
    // parents by key.
    await sql`WITH RECURSIVE running AS (
                  SELECT workflow_uuid, parent_workflow_id, name FROM dbos.workflow_status
                  WHERE (status = 'PENDING' OR status = 'ENQUEUED' OR status = 'DELAYED') AND name = ANY(${names}::text[])
              ), chain AS (
                  SELECT workflow_uuid AS running_id, workflow_uuid AS ancestor_id, parent_workflow_id, name AS ancestor_name FROM running
                  UNION ALL
                  SELECT chain.running_id, parent.workflow_uuid, parent.parent_workflow_id, parent.name
                  FROM chain JOIN dbos.workflow_status parent ON parent.workflow_uuid = chain.parent_workflow_id
              )
              UPDATE dbos.workflow_status
              SET status = 'CANCELLED', updated_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
              WHERE workflow_uuid IN (
                  SELECT running_id FROM chain
                  WHERE ${alsoOwned}
                     OR EXISTS (SELECT FROM cortex_runs r WHERE r.run_id = chain.ancestor_id)
                     OR EXISTS (SELECT FROM cortex_step_executions s WHERE s.child_workflow_id = chain.ancestor_id)
                     OR EXISTS (SELECT FROM cortex_sandbox_leases l WHERE l.lease_workflow_id = chain.ancestor_id OR l.owner_workflow_id = chain.ancestor_id)
                     OR EXISTS (SELECT FROM cortex_paused_work p WHERE p.workflow_id = chain.ancestor_id)
                     OR chain.ancestor_id IN (SELECT data_profile_workflow_id FROM cortex_analysis_state WHERE data_profile_workflow_id IS NOT NULL)
                     OR chain.ancestor_id IN (SELECT active_turn_id FROM cortex_analysis_threads WHERE active_turn_id IS NOT NULL)
                     OR chain.ancestor_id IN (SELECT turn_id FROM cortex_thread_turns WHERE status = 'open' AND turn_id IS NOT NULL))`.execute(db);
}

export const endTheWorkflowsOfTheEarlierRelease: Migration = {
    async up(db) {
        const { rows } = await sql<{ workflows: string | null; work: boolean }>`
            SELECT to_regclass('dbos.workflow_status')::text AS workflows,
                   EXISTS (SELECT FROM cortex_analysis_threads) OR EXISTS (SELECT FROM cortex_analysis_state)
                   OR EXISTS (SELECT FROM cortex_runs) OR EXISTS (SELECT FROM cortex_paused_work) AS work`.execute(db);
        const [found] = rows;
        if (found === undefined || !found.work) return;

        if (found.workflows !== null) {
            const names = [...HARNESS_WORKFLOW_NAMES, ...RETIRED_HARNESS_WORKFLOW_NAMES];
            await cancelWorkflowsOfThisSchema(db, names, sql`chain.ancestor_name = ANY(${SCHEDULED_WORKFLOW_NAMES}::text[])`);
        }
        await sql`WITH failed AS (
                      UPDATE cortex_runs SET status = 'failed', error = ${RELEASE_END_REASON}, completed_at = ${NOW_ISO}
                      WHERE status = 'running'
                      RETURNING run_id, completed_at
                  )
                  UPDATE cortex_step_executions AS s
                  SET status = 'canceled', error = ${RELEASE_END_REASON}, completed_at = failed.completed_at,
                      duration_ms = (extract(epoch FROM (failed.completed_at::timestamptz - s.started_at::timestamptz)) * 1000)::bigint
                  FROM failed WHERE s.run_id = failed.run_id AND s.status = 'running'`.execute(db);
        await sql`UPDATE cortex_analysis_state
                  SET data_profile_status = 'failed', data_profile_error = ${PROFILE_STOPPED}, data_profile_completed_at = ${NOW_ISO}
                  WHERE data_profile_status = 'running'`.execute(db);
        await sql`UPDATE cortex_analysis_threads SET active_turn_id = NULL, active_turn_user_id = NULL, active_turn_claimed_at = NULL
                  WHERE active_turn_id IS NOT NULL`.execute(db);
        await sql`UPDATE cortex_thread_turns SET status = 'aborted', closed_at = NOW() WHERE status = 'open'`.execute(db);
        await sql`WITH returned AS (
    SELECT item_id, thread_id, coalesce_key, seq, count, priority
    FROM cortex_inbox_items
    WHERE state = 'taken' AND stored_at IS NULL
), candidates AS (
    SELECT item_id, thread_id, coalesce_key, seq, count, priority, false AS queued
    FROM returned WHERE coalesce_key IS NOT NULL
    UNION ALL
    SELECT item.item_id, item.thread_id, item.coalesce_key, item.seq, item.count, item.priority, true AS queued
    FROM cortex_inbox_items AS item
    JOIN (SELECT DISTINCT thread_id, coalesce_key FROM returned WHERE coalesce_key IS NOT NULL) AS keys
        USING (thread_id, coalesce_key)
    WHERE item.state = 'new' AND item.coalesce_key IS NOT NULL
), merged AS (
    SELECT DISTINCT ON (thread_id, coalesce_key) thread_id, coalesce_key,
        coalesce(max(item_id) FILTER (WHERE queued) OVER by_key, item_id) AS survivor_id,
        item_id AS latest_id,
        least(sum(count) OVER by_key, 2147483647)::integer AS count,
        min(priority) OVER by_key AS priority
    FROM candidates
    WINDOW by_key AS (PARTITION BY thread_id, coalesce_key)
    -- Legacy rows have no payload-write sequence. Takes and returns advance updated_seq without changing payload.
    ORDER BY thread_id, coalesce_key, seq DESC, item_id
), removed AS (
    DELETE FROM cortex_inbox_items AS item
    USING merged
    WHERE item.thread_id = merged.thread_id AND item.coalesce_key = merged.coalesce_key
      AND item.state = 'taken' AND item.stored_at IS NULL AND item.coalesce_key IS NOT NULL
      AND item.item_id <> merged.survivor_id
), restored AS (
    SELECT survivor_id, latest_id, count, priority FROM merged
    UNION ALL
    SELECT item_id, item_id, count, priority FROM returned WHERE coalesce_key IS NULL
)
UPDATE cortex_inbox_items AS item
SET state = 'new', wake = item.state = 'new' AND item.wake,
    count = restored.count, priority = restored.priority, payload = latest.payload, payload_ref = latest.payload_ref,
    taken_by_turn = NULL, taken_at_step = NULL, taken_at = NULL,
    returned_at = CASE WHEN item.state = 'new' THEN item.returned_at ELSE clock_timestamp() END,
    updated_seq = nextval('cortex_thread_event_seq')
FROM restored
JOIN cortex_inbox_items AS latest ON latest.item_id = restored.latest_id
WHERE item.item_id = restored.survivor_id;`.execute(db);
        await sql`DELETE FROM cortex_paused_work`.execute(db);
    },
};
