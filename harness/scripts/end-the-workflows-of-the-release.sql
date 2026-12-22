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
-- (harness/src/state/migrations), but it ends a running run as canceled, and not as failed. It also adds the steps
-- that a rollback needs:
--
--   - It sets to CANCELLED each PENDING, ENQUEUED, or DELAYED workflow whose name is a workflow of the harness, and
--     that the schema of the state tables owns: a row of a cortex_* table names its id, or the id of one of its
--     ancestors, or its id is the id of a move of the index of an analysis of this schema. It also sets to CANCELLED
--     each such row whose id, or the id of one of its ancestors, has the name of a scheduled workflow
--     (sandbox-reconciler): a scheduled workflow belongs to no schema, and its scheduler starts it again. It
--     changes no other workflow of another DBOS application and no other workflow of another schema of the same
--     database. The migration also cancels the names of the earlier releases (RETIRED_HARNESS_WORKFLOW_NAMES) and
--     the scheduled names of those releases (SCHEDULED_WORKFLOW_NAMES). The script does not, because this release
--     starts no such workflow.
--   - It ends the rows of the work the same as a stop: a running run and its running steps end as canceled,
--     a running analysis profile fails, a turn releases its thread, and the items of a turn go back to the inbox.
--   - It sets to CANCELLED each PENDING, ENQUEUED, or DELAYED method of the object sandboxlease whose object id is
--     the id of a lease row of the schema.
--   - It deletes each row of cortex_paused_work.
--   - It fails each running source profile.
--   - It deletes each lease row, and it gives cortex_sandbox_leases the columns that the earlier release writes.
--   - It deletes the record of each migration of this release and of each later release from cortex_migration.
--     The tables and the columns of those migrations stay. The earlier release does not read them, and a later
--     start of this release adds nothing twice.
--
-- CAUTION: The earlier release does not remove a live sandbox machine of this release, because no workflow has the
-- id that is in the label of the machine. Remove those containers or Jobs by hand.
--
-- CAUTION: The rollback loses the search index of each analysis whose old search table this release moved. The
-- workflow file-index-move copies the rows of the table search_<analysisId> into cortex_file_index, deletes the rows
-- that it copied from the old table, and then drops the old table. The earlier release reads only the old tables, and
-- this script does not copy the rows back. Thus a search of the earlier release finds no file that it indexed before
-- the upgrade in such an analysis, and fewer files in an analysis whose move did not end. Only the files that the
-- earlier release writes after the rollback get rows again. An analysis that this release made has no old table
-- either. This query lists each analysis that has rows in cortex_file_index and no old table, thus no search index
-- that the earlier release reads:
--
--   SELECT DISTINCT analysis_id FROM cortex_file_index
--   WHERE analysis_id IS NOT NULL AND to_regclass(format('%I', 'search_' || replace(analysis_id, '-', '_'))) IS NULL;
--
-- The first list of names below must be equal to HARNESS_WORKFLOW_NAMES of the migration, and the second list must
-- be the live names of SCHEDULED_WORKFLOW_NAMES. A test of the harness compares the lists.

BEGIN;

SET LOCAL lock_timeout = '5s';

-- The statements below read the lease table with the columns of the earlier release.
DO $$
BEGIN
    IF EXISTS (SELECT FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'cortex_sandbox_leases' AND column_name = 'lease_id') THEN
        ALTER TABLE cortex_sandbox_leases RENAME COLUMN lease_id TO lease_workflow_id;
    END IF;
END
$$;

DO $$
BEGIN
    IF to_regclass('dbos.workflow_status') IS NOT NULL THEN
        WITH RECURSIVE running AS (
            SELECT workflow_uuid, parent_workflow_id, name FROM dbos.workflow_status
            WHERE (status = 'PENDING' OR status = 'ENQUEUED' OR status = 'DELAYED')
              AND name = ANY (ARRAY[
                  'chat-turn',
                  'data-profile',
                  'executeAnalysis',
                  'file-index-move',
                  'index-root-profile',
                  'release',
                  'run-agent-turn',
                  'sandbox-reconciler',
                  'sandbox-step',
                  'start',
                  'sub-agent.analogical-reasoner',
                  'sub-agent.planner',
                  'sub-agent.runner',
                  'tick'
              ])
        ), chain AS (
            SELECT workflow_uuid AS running_id, workflow_uuid AS ancestor_id, parent_workflow_id, name AS ancestor_name FROM running
            UNION ALL
            SELECT chain.running_id, parent.workflow_uuid, parent.parent_workflow_id, parent.name
            FROM chain JOIN dbos.workflow_status parent ON parent.workflow_uuid = chain.parent_workflow_id
        )
        UPDATE dbos.workflow_status AS w
        SET status = 'CANCELLED', deduplication_id = NULL, updated_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
        WHERE w.workflow_uuid IN (
                SELECT running_id FROM chain
                WHERE chain.ancestor_name = ANY (ARRAY['sandbox-reconciler'])
                   OR EXISTS (SELECT FROM cortex_runs r WHERE r.run_id = chain.ancestor_id)
                   OR EXISTS (SELECT FROM cortex_step_executions s WHERE s.child_workflow_id = chain.ancestor_id)
                   OR EXISTS (SELECT FROM cortex_sandbox_leases l WHERE l.lease_workflow_id = chain.ancestor_id OR l.owner_workflow_id = chain.ancestor_id)
                   OR EXISTS (SELECT FROM cortex_paused_work p WHERE p.workflow_id = chain.ancestor_id)
                   OR EXISTS (SELECT FROM cortex_index_root_profiles sp WHERE sp.workflow_id = chain.ancestor_id)
                   OR chain.ancestor_id IN (SELECT data_profile_workflow_id FROM cortex_analysis_state WHERE data_profile_workflow_id IS NOT NULL)
                   OR chain.ancestor_id IN (SELECT active_turn_id FROM cortex_analysis_threads WHERE active_turn_id IS NOT NULL)
                   OR chain.ancestor_id IN (SELECT turn_id FROM cortex_thread_turns WHERE status = 'open' AND turn_id IS NOT NULL))
           OR (w.name = 'file-index-move' AND (w.status = 'PENDING' OR w.status = 'ENQUEUED' OR w.status = 'DELAYED')
               AND EXISTS (SELECT FROM cortex_file_index_projects p WHERE starts_with(w.workflow_uuid, 'file-index-move:' || p.analysis_id || ':')))
           OR (w.object_name = 'sandboxlease' AND (w.status = 'PENDING' OR w.status = 'ENQUEUED' OR w.status = 'DELAYED')
               AND EXISTS (SELECT FROM cortex_sandbox_leases l WHERE l.lease_workflow_id = w.object_id));
    END IF;
END
$$;

WITH ended AS (
    UPDATE cortex_runs
    SET status = 'canceled', error = 'The work stopped at an upgrade of the harness.',
        completed_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    WHERE status = 'running'
    RETURNING run_id, completed_at
)
UPDATE cortex_step_executions AS s
SET status = 'canceled', error = 'The work stopped at an upgrade of the harness.', completed_at = ended.completed_at,
    duration_ms = (extract(epoch FROM (ended.completed_at::timestamptz - s.started_at::timestamptz)) * 1000)::bigint
FROM ended
WHERE s.run_id = ended.run_id AND s.status = 'running';

UPDATE cortex_analysis_state
SET data_profile_status = 'failed', data_profile_error = 'Data profiling was stopped',
    data_profile_completed_at = to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE data_profile_status = 'running';

UPDATE cortex_analysis_threads SET active_turn_id = NULL, active_turn_user_id = NULL, active_turn_claimed_at = NULL
WHERE active_turn_id IS NOT NULL;

UPDATE cortex_thread_turns SET status = 'aborted', closed_at = NOW() WHERE status = 'open';

WITH returned AS (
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
WHERE item.item_id = restored.survivor_id;

DELETE FROM cortex_paused_work;

UPDATE cortex_index_root_profiles
SET status = 'failed', error = 'The work stopped at an upgrade of the harness.', completed_at = clock_timestamp(), requested = false
WHERE status = 'running';

-- The earlier release reads no lease of this release, and each workflow that held one is canceled.
DELETE FROM cortex_sandbox_leases;

ALTER TABLE cortex_sandbox_leases
    DROP CONSTRAINT IF EXISTS cortex_sandbox_leases_state_check,
    DROP CONSTRAINT IF EXISTS cortex_sandbox_leases_grant_check,
    DROP CONSTRAINT IF EXISTS cortex_sandbox_leases_machine_check,
    DROP COLUMN IF EXISTS sandbox_id,
    ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL,
    ADD COLUMN IF NOT EXISTS machine_generation INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS release_reason TEXT,
    ADD COLUMN IF NOT EXISTS granted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS exec_salt TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    ALTER COLUMN last_used_at DROP NOT NULL,
    ALTER COLUMN last_used_at DROP DEFAULT;

DO $$
DECLARE
    schema_name constant text := current_schema();
    schema_oid oid;
    table_rename record;
    object_rename record;
    table_name text;
    table_oid oid;
    old_name text;
    new_name text;
BEGIN
    SELECT oid INTO STRICT schema_oid FROM pg_namespace WHERE nspname = schema_name;
    FOR table_rename IN
        SELECT * FROM (VALUES
            ('cortex_source_profiles', ARRAY[
                'cortex_source_profiles_pkey',
                'cortex_source_profiles_source_id_check',
                'cortex_source_profiles_status_check',
                'cortex_source_profiles_running_check',
                'cortex_source_profiles_completed_check',
                'cortex_source_profiles_end_check',
                'cortex_source_profiles_source_id_not_null',
                'cortex_source_profiles_status_not_null',
                'cortex_source_profiles_requested_not_null',
                'cortex_source_profiles_index_generation_not_null'
            ], ARRAY['idx_cortex_source_profiles_running']),
            ('cortex_source_files', ARRAY[
                'cortex_source_files_pkey',
                'cortex_source_files_source_id_check',
                'cortex_source_files_path_check',
                'cortex_source_files_size_check',
                'cortex_source_files_sha256_check',
                'cortex_source_files_staged_check',
                'cortex_source_files_source_id_not_null',
                'cortex_source_files_path_not_null',
                'cortex_source_files_version_tag_not_null',
                'cortex_source_files_size_bytes_not_null'
            ], ARRAY[]::text[]),
            ('cortex_sandbox_leases', ARRAY['cortex_sandbox_leases_source_id_check'], ARRAY['idx_cortex_sandbox_leases_source']),
            ('cortex_paused_work', ARRAY['cortex_paused_work_source_id_check'], ARRAY['idx_cortex_paused_work_source']),
            ('cortex_file_index', ARRAY[
                'cortex_file_index_source_id_check',
                'cortex_file_index_source_id_fkey',
                'cortex_file_index_source_owner_kind_check'
            ], ARRAY['cortex_file_index_source_key'])
        ) AS tables(name, constraints, indexes)
    LOOP
        old_name := replace(table_rename.name, 'source', 'index_root');
        new_name := table_rename.name;
        IF old_name <> new_name AND EXISTS (
            SELECT FROM pg_class WHERE relnamespace = schema_oid AND relname = old_name AND relkind = 'r'
        ) THEN
            EXECUTE format('ALTER TABLE %I.%I RENAME TO %I', schema_name, old_name, new_name);
        END IF;
        table_name := new_name;
        SELECT oid INTO STRICT table_oid FROM pg_class
            WHERE relnamespace = schema_oid AND relname = table_name AND relkind = 'r';

        IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = table_oid AND attname = 'index_root_id' AND NOT attisdropped) THEN
            EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN %I TO %I', schema_name, table_name, 'index_root_id', 'source_id');
        END IF;

        FOR object_rename IN
            SELECT name, true AS is_constraint FROM unnest(table_rename.constraints) AS c(name)
            UNION ALL
            SELECT name, false AS is_constraint FROM unnest(table_rename.indexes) AS i(name)
        LOOP
            old_name := replace(object_rename.name, 'source', 'index_root');
            new_name := object_rename.name;
            IF object_rename.is_constraint AND EXISTS (
                SELECT FROM pg_constraint WHERE conrelid = table_oid AND conname = old_name
            ) THEN
                EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I', schema_name, table_name, old_name, new_name);
            ELSIF NOT object_rename.is_constraint AND EXISTS (
                SELECT FROM pg_indexes WHERE schemaname = schema_name AND tablename = table_name AND indexname = old_name
            ) THEN
                EXECUTE format('ALTER INDEX %I.%I RENAME TO %I', schema_name, old_name, new_name);
            END IF;
        END LOOP;
    END LOOP;
END
$$;

DELETE FROM cortex_migration WHERE name >= '20261216120000';

COMMIT;
