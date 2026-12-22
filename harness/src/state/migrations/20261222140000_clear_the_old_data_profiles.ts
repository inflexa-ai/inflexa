/**
 * Clear each stored data profile: its result has a shape that no reader of this release takes, and the next trigger of
 * the host runs a new profile. A host stops each replica of the earlier release before a replica of this release starts.
 *
 * The migration first ends each profile workflow that still runs, because the body of a profile changed and a replay
 * of its recorded steps does not match. That statement reads the workflow ids of the rows, thus it comes before the
 * statements that clear them. A workflow id of a profile also names its analysis or its index root, and that tie owns a
 * workflow that no row names yet: an analysis records the id after the body starts.
 *
 * - An analysis whose profile is `completed` or `running` becomes `pending`, thus `tryStartDataProfile` claims it. With
 *   no seeded file it has no profile, the same as `clearDataProfile` leaves it. A `failed` row stays `failed`.
 * - An index root whose profile is `completed` or `running` becomes `pending`, thus it needs a profile and a claim takes
 *   it. The row keeps `index_generation`, thus a later replace of its index rows writes them.
 * - The rows that a profile wrote into the file index go, and the type check admits `output-group` in place of `input-kind`.
 *
 * Each lock lasts until the commit of the migrator: `ROW EXCLUSIVE` on each table whose rows change, and
 * `ACCESS EXCLUSIVE` on `cortex_file_index` for the new check, which reads each row of that table.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

import { cancelWorkflowsOfThisSchema } from "./20261216120000_end_the_workflows_of_the_earlier_release.js";

const PROFILE_WORKFLOW_NAMES: readonly string[] = ["data-profile", "index-root-profile"];

export const clearTheOldDataProfiles: Migration = {
    async up(db) {
        const { rows } = await sql<{ workflows: string | null }>`SELECT to_regclass('dbos.workflow_status')::text AS workflows`.execute(db);
        if (rows[0]?.workflows != null) {
            await cancelWorkflowsOfThisSchema(
                db,
                PROFILE_WORKFLOW_NAMES,
                sql`EXISTS (SELECT FROM cortex_analysis_state a WHERE starts_with(chain.ancestor_id, 'dataprofile:' || a.analysis_id || ':'))
                    OR EXISTS (SELECT FROM cortex_index_root_profiles i
                               WHERE i.workflow_id = chain.ancestor_id OR starts_with(chain.ancestor_id, 'indexrootprofile:' || i.index_root_id || ':'))`,
            );
        }
        await sql`DELETE FROM cortex_paused_work WHERE work_kind = 'profile'`.execute(db);

        await sql`UPDATE cortex_analysis_state
                  SET data_profile_status = CASE WHEN seed_input_count > 0 THEN 'pending' END,
                      seed_input_count = CASE WHEN seed_input_count > 0 THEN seed_input_count END,
                      data_profile_error = NULL, data_profile_started_at = NULL, data_profile_completed_at = NULL,
                      data_profile_result = NULL, data_profile_workflow_id = NULL, data_profile_user_id = NULL
                  WHERE data_profile_status IN ('completed', 'running')`.execute(db);
        await sql`UPDATE cortex_analysis_state SET data_profile_result = NULL WHERE data_profile_result IS NOT NULL`.execute(db);

        await sql`UPDATE cortex_index_root_profiles
                  SET status = 'pending', error = NULL, started_at = NULL, completed_at = NULL, result = NULL,
                      workflow_id = NULL, requested = false, ended_by = NULL, end_requested = NULL
                  WHERE status IN ('completed', 'running')`.execute(db);
        await sql`UPDATE cortex_index_root_profiles SET result = NULL WHERE result IS NOT NULL`.execute(db);

        await sql`DELETE FROM cortex_file_index WHERE type IN ('input', 'input-group', 'input-dimension', 'input-kind')`.execute(db);
        await sql`ALTER TABLE cortex_file_index
                  DROP CONSTRAINT IF EXISTS cortex_file_index_type_check,
                  ADD CONSTRAINT cortex_file_index_type_check
                      CHECK (type IN ('output', 'output-group', 'summary', 'synthesis', 'input', 'input-group', 'input-dimension'))`.execute(db);
    },
};
