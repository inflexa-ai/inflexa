-- End each workflow of the harness release that the database holds, before an earlier release starts.
--
-- Use this script for a rollback of the release that added the project boundary (#1048). The earlier release
-- cannot resume a workflow that this release stored, and it refuses a row of a source scope. The earlier release
-- also refuses to start when the database records a migration that it does not know.
--
-- Do these steps:
--
--   1. Stop each replica of this release.
--   2. Run this script against the database of the harness, with the schema of the state tables first in the
--      search_path (the default schema `public` for most hosts):
--
--        psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f end-the-workflows-of-the-release.sql
--
--   3. Start the earlier release.
--
-- The script runs in one transaction. A lock wait longer than 5 seconds stops it and changes nothing. Then do
-- step 2 again.
--
-- The script does the same as the migration `20261216120000_end_the_workflows_of_the_earlier_release`
-- (harness/src/state/migrations), and it adds the steps that a rollback needs:
--
--   - It sets to CANCELLED each PENDING, ENQUEUED, or DELAYED workflow whose name is a workflow of the harness.
--     It changes no workflow of another DBOS application.
--   - It ends the rows of the work the same as a stop: a running run fails, its running steps end as canceled,
--     a running analysis profile fails, a turn releases its thread, and the items of a turn go back to the inbox.
--   - It deletes each row of cortex_paused_work.
--   - It fails each running source profile, and it deletes each lease row of a source. The machine sweep of the
--     earlier release removes the machines of those leases, because their lease workflows are canceled.
--   - It deletes the record of each migration of this release and of each later release from cortex_migration.
--     The tables and the columns of those migrations stay. The earlier release does not read them, and a later
--     start of this release adds nothing twice.
--
-- The list of the names below must be equal to HARNESS_WORKFLOW_NAMES of the migration. A test of the harness
-- compares the two lists.

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
    IF to_regclass('dbos.workflow_status') IS NOT NULL THEN
        UPDATE dbos.workflow_status
        SET status = 'CANCELLED', updated_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
        WHERE (status = 'PENDING' OR status = 'ENQUEUED' OR status = 'DELAYED')
          AND name = ANY (ARRAY[
              'chat-turn',
              'data-profile',
              'executeAnalysis',
              'file-index-move',
              'run-agent-turn',
              'sandbox-lease',
              'sandbox-reconciler',
              'sandbox-step',
              'source-profile',
              'sub-agent.analogical-reasoner',
              'sub-agent.planner',
              'sub-agent.runner'
          ]);
    END IF;
END
$$;

WITH failed AS (
    UPDATE cortex_runs
    SET status = 'failed', error = 'The work stopped at an upgrade of the harness.',
        completed_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    WHERE status = 'running'
    RETURNING run_id, completed_at
)
UPDATE cortex_step_executions AS s
SET status = 'canceled', error = 'The work stopped at an upgrade of the harness.', completed_at = failed.completed_at,
    duration_ms = (extract(epoch FROM (failed.completed_at::timestamptz - s.started_at::timestamptz)) * 1000)::bigint
FROM failed
WHERE s.run_id = failed.run_id AND s.status = 'running';

UPDATE cortex_analysis_state
SET data_profile_status = 'failed', data_profile_error = 'Data profiling was stopped',
    data_profile_completed_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE data_profile_status = 'running';

UPDATE cortex_analysis_threads SET active_turn_id = NULL, active_turn_user_id = NULL, active_turn_claimed_at = NULL
WHERE active_turn_id IS NOT NULL;

UPDATE cortex_thread_turns SET status = 'aborted', closed_at = NOW() WHERE status = 'open';

UPDATE cortex_inbox_items
SET state = 'new', wake = false, taken_by_turn = NULL, taken_at_step = NULL, taken_at = NULL,
    returned_at = clock_timestamp(), updated_seq = nextval('cortex_thread_event_seq')
WHERE state = 'taken' AND stored_at IS NULL;

DELETE FROM cortex_paused_work;

UPDATE cortex_source_profiles
SET status = 'failed', error = 'The work stopped at an upgrade of the harness.', completed_at = clock_timestamp(), requested = false
WHERE status = 'running';

DELETE FROM cortex_sandbox_leases WHERE source_id IS NOT NULL;

DELETE FROM cortex_migration WHERE name >= '20261216120000';

COMMIT;
