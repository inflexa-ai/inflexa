/**
 * End each workflow of the earlier release, once, before `DBOS.launch()`. The stored session of this release names
 * the project of an analysis, and a workflow that the earlier release stored has no project. Thus no such workflow
 * resumes, and no reader meets its rows: a host stops each replica of the earlier release before a replica of this
 * release starts.
 *
 * The migration sets to `CANCELLED` each `PENDING`, `ENQUEUED`, or `DELAYED` row of `dbos.workflow_status` whose name
 * is in {@link HARNESS_WORKFLOW_NAMES}, and no other row, because a host can run another DBOS application on the same
 * database. The migrations run before the assembly registers the workflows, thus the names are a constant, and a test
 * keeps the constant equal to the names that `assembleCoreRuntime` registers. An absent `dbos.workflow_status` (a first
 * boot) holds nothing to end. Then the migration ends the rows of the work the same as a stop: a running run fails and
 * its running steps end as canceled, a running analysis profile fails, a turn releases the claim of its thread and its
 * open record, and the items that a turn took and did not store go back to the inbox. It deletes each row of
 * `cortex_paused_work`. The lease reconciler then removes the machines of the leases of the ended work.
 *
 * One `dbos` schema can serve the state tables of more than one schema, for example of each schema of a test. A schema
 * that holds no thread, no analysis, no run, and no pause ran no work of an earlier release. Thus the migration ends
 * nothing there, and it leaves the workflows of the other schemas alone.
 *
 * `scripts/end-the-workflows-of-the-release.sql` holds the same statements for a rollback by hand.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

/** The name of each workflow that `assembleCoreRuntime` registers. */
export const HARNESS_WORKFLOW_NAMES: readonly string[] = [
    "chat-turn",
    "data-profile",
    "executeAnalysis",
    "file-index-move",
    "run-agent-turn",
    "sandbox-lease",
    "sandbox-reconciler",
    "sandbox-step",
    "source-profile",
    "sub-agent.analogical-reasoner",
    "sub-agent.planner",
    "sub-agent.runner",
];

/** The error of a run and of a step that the end of the release stopped. */
export const RELEASE_END_REASON = "The work stopped at an upgrade of the harness.";

/** The error of a stopped data profile, the same text as `DATA_PROFILE_STOPPED` of a stop. */
const PROFILE_STOPPED = "Data profiling was stopped";

/** The time text of the rows of this table family: the ISO shape of `Date.toISOString()`, from the database clock. */
const NOW_ISO = sql.raw(`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

export const endTheWorkflowsOfTheEarlierRelease: Migration = {
    async up(db) {
        const { rows } = await sql<{ workflows: string | null; work: boolean }>`
            SELECT to_regclass('dbos.workflow_status')::text AS workflows,
                   EXISTS (SELECT FROM cortex_analysis_threads) OR EXISTS (SELECT FROM cortex_analysis_state)
                   OR EXISTS (SELECT FROM cortex_runs) OR EXISTS (SELECT FROM cortex_paused_work) AS work`.execute(db);
        const [found] = rows;
        if (found === undefined || !found.work) return;

        if (found.workflows !== null) {
            // Each status is its own equality, thus the scan reads the partial indexes of DBOS on the statuses that
            // still run, and not the whole history of the workflows.
            await sql`UPDATE dbos.workflow_status
                      SET status = 'CANCELLED', updated_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
                      WHERE (status = 'PENDING' OR status = 'ENQUEUED' OR status = 'DELAYED') AND name = ANY(${HARNESS_WORKFLOW_NAMES}::text[])`.execute(db);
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
        await sql`UPDATE cortex_inbox_items
                  SET state = 'new', wake = false, taken_by_turn = NULL, taken_at_step = NULL, taken_at = NULL,
                      returned_at = clock_timestamp(), updated_seq = nextval('cortex_thread_event_seq')
                  WHERE state = 'taken' AND stored_at IS NULL`.execute(db);
        await sql`DELETE FROM cortex_paused_work`.execute(db);
    },
};
