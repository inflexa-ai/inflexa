/**
 * Keep one data profile, the one of an index root: the columns of the profile of an analysis go from
 * `cortex_analysis_state`. A host stops each replica of the earlier release before a replica of this release starts, and
 * there is no way back.
 *
 * - Each profile workflow of this schema that did not end gets `CANCELLED` and the time of its end, before DBOS recovers
 *   it: the body of a profile changed, and a replay of its recorded steps does not match.
 *   A workflow id of a profile names its analysis or its index root, and that tie owns it.
 * - The rows of the pauses of the profiles go.
 * - A `running` index root becomes `pending`, thus a claim takes it. Its stored result stays.
 *
 * A second run finds no column of the profile of an analysis, and it changes nothing.
 *
 * Each lock lasts until the commit of the migrator: `ROW EXCLUSIVE` on each table whose rows change, and
 * `ACCESS EXCLUSIVE` on `cortex_analysis_state` for the drop, which reads and rewrites no row.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepOneDataProfile: Migration = {
    async up(db) {
        const { rows } = await sql<{ profile: boolean; workflows: string | null }>`
            SELECT EXISTS (SELECT FROM information_schema.columns
                           WHERE table_schema = current_schema() AND table_name = 'cortex_analysis_state'
                             AND column_name = 'data_profile_status') AS profile,
                   to_regclass('dbos.workflow_status')::text AS workflows`.execute(db);
        const [found] = rows;
        if (found === undefined || !found.profile) return;

        if (found.workflows !== null) {
            // Each status is its own equality, thus the scan reads the partial indexes of DBOS on the statuses that
            // still run, and not the whole history of the workflows.
            await sql`UPDATE dbos.workflow_status w
                      SET status = 'CANCELLED', updated_at = (extract(epoch FROM now()) * 1000)::bigint,
                          completed_at = (extract(epoch FROM now()) * 1000)::bigint
                      WHERE (w.status = 'PENDING' OR w.status = 'ENQUEUED' OR w.status = 'DELAYED' OR w.status = 'SUSPENDED')
                        AND w.name IN ('data-profile', 'index-root-profile')
                        AND (EXISTS (SELECT FROM cortex_analysis_state a WHERE starts_with(w.workflow_uuid, 'dataprofile:' || a.analysis_id || ':'))
                             OR EXISTS (SELECT FROM cortex_index_root_profiles i
                                        WHERE i.workflow_id = w.workflow_uuid
                                           OR starts_with(w.workflow_uuid, 'indexrootprofile:' || i.index_root_id || ':')))`.execute(db);
        }
        await sql`DELETE FROM cortex_paused_work WHERE work_kind = 'profile'`.execute(db);
        await sql`UPDATE cortex_index_root_profiles
                  SET status = 'pending', error = NULL, started_at = NULL, completed_at = NULL, workflow_id = NULL, requested = false
                  WHERE status = 'running'`.execute(db);
        await sql`ALTER TABLE cortex_analysis_state
                  DROP COLUMN IF EXISTS data_profile_status,
                  DROP COLUMN IF EXISTS data_profile_error,
                  DROP COLUMN IF EXISTS data_profile_started_at,
                  DROP COLUMN IF EXISTS data_profile_completed_at,
                  DROP COLUMN IF EXISTS data_profile_result,
                  DROP COLUMN IF EXISTS data_profile_workflow_id,
                  DROP COLUMN IF EXISTS data_profile_user_id,
                  DROP COLUMN IF EXISTS seed_input_count`.execute(db);
    },
};
