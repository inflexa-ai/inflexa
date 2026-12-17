import { sql, type RawBuilder } from "kysely";
import type { Migration } from "kysely/migration";

import { RELEASE_END_REASON } from "./20261216120000_end_the_workflows_of_the_earlier_release.js";

// End retired source-profile workflows and incompatible source-scoped pauses/leases on upgrade from 0.57.x before
// renaming the tables and before DBOS launches. Scoped to the current schema; a fresh database or an already-renamed
// database has no `cortex_source_profiles` table and skips this step.
async function drainLegacySourceProfiles(db: Parameters<Migration["up"]>[0]): Promise<void> {
    const { rows } = await sql<{ legacy: boolean; workflows: string | null }>`
        SELECT EXISTS (
                   SELECT FROM pg_class c
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = current_schema() AND c.relname = 'cortex_source_profiles' AND c.relkind = 'r'
               ) AS legacy,
               to_regclass('dbos.workflow_status')::text AS workflows`.execute(db);
    const [found] = rows;
    if (found === undefined || !found.legacy) return;

    if (found.workflows !== null) {
        await sql`WITH RECURSIVE running AS (
                      SELECT workflow_uuid, parent_workflow_id, name FROM dbos.workflow_status
                      WHERE (status = 'PENDING' OR status = 'ENQUEUED' OR status = 'DELAYED')
                        AND name = ANY (ARRAY['source-profile', 'sandbox-lease', 'sandbox-step'])
                  ), chain AS (
                      SELECT workflow_uuid AS running_id, workflow_uuid AS ancestor_id, parent_workflow_id FROM running
                      UNION ALL
                      SELECT chain.running_id, parent.workflow_uuid, parent.parent_workflow_id
                      FROM chain JOIN dbos.workflow_status parent ON parent.workflow_uuid = chain.parent_workflow_id
                  )
                  UPDATE dbos.workflow_status
                  SET status = 'CANCELLED', updated_at = (extract(epoch FROM clock_timestamp()) * 1000)::bigint
                  WHERE workflow_uuid IN (
                      SELECT running_id FROM chain
                      WHERE EXISTS (
                                SELECT FROM cortex_source_profiles sp
                                WHERE sp.workflow_id = chain.ancestor_id
                                   OR starts_with(chain.ancestor_id, 'source-profile:' || sp.source_id || ':')
                            )
                         OR EXISTS (SELECT FROM cortex_sandbox_leases l WHERE l.source_id IS NOT NULL AND (l.lease_workflow_id = chain.ancestor_id OR l.owner_workflow_id = chain.ancestor_id))
                         OR EXISTS (SELECT FROM cortex_paused_work p WHERE p.source_id IS NOT NULL AND p.workflow_id = chain.ancestor_id)
                  )`.execute(db);
    }

    await sql`UPDATE cortex_source_profiles
              SET status = 'failed', error = ${RELEASE_END_REASON}, completed_at = clock_timestamp(), requested = false
              WHERE status = 'running'`.execute(db);
    await sql`DELETE FROM cortex_paused_work WHERE source_id IS NOT NULL`.execute(db);
}

// The tables take ACCESS EXCLUSIVE locks until commit. The rename changes only the catalogs, and PostgreSQL renames
// the backing index with its primary key constraint.
function renameStatement(reverse: boolean): RawBuilder<unknown> {
    return sql`
        DO $$
        DECLARE
            backwards constant boolean := ${sql.raw(reverse ? "true" : "false")};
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
                old_name := CASE WHEN backwards THEN replace(table_rename.name, 'source', 'index_root') ELSE table_rename.name END;
                new_name := CASE WHEN backwards THEN table_rename.name ELSE replace(table_rename.name, 'source', 'index_root') END;
                IF old_name <> new_name AND EXISTS (
                    SELECT FROM pg_class WHERE relnamespace = schema_oid AND relname = old_name AND relkind = 'r'
                ) THEN
                    EXECUTE format('ALTER TABLE %I.%I RENAME TO %I', schema_name, old_name, new_name);
                END IF;
                table_name := new_name;
                SELECT oid INTO STRICT table_oid FROM pg_class
                    WHERE relnamespace = schema_oid AND relname = table_name AND relkind = 'r';

                old_name := CASE WHEN backwards THEN 'index_root_id' ELSE 'source_id' END;
                new_name := CASE WHEN backwards THEN 'source_id' ELSE 'index_root_id' END;
                IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = table_oid AND attname = old_name AND NOT attisdropped) THEN
                    EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN %I TO %I', schema_name, table_name, old_name, new_name);
                END IF;

                FOR object_rename IN
                    SELECT name, true AS is_constraint FROM unnest(table_rename.constraints) AS c(name)
                    UNION ALL
                    SELECT name, false AS is_constraint FROM unnest(table_rename.indexes) AS i(name)
                LOOP
                    old_name := CASE WHEN backwards THEN replace(object_rename.name, 'source', 'index_root') ELSE object_rename.name END;
                    new_name := CASE WHEN backwards THEN object_rename.name ELSE replace(object_rename.name, 'source', 'index_root') END;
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
        $$
    `;
}

export const renameSourcesToIndexRoots: Migration = {
    async up(db) {
        await drainLegacySourceProfiles(db);
        await renameStatement(false).execute(db);
    },
    async down(db) {
        await renameStatement(true).execute(db);
    },
};
