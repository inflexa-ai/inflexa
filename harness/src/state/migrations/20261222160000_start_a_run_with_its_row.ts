/**
 * A launch commits the row of a run together with its workflow, thus no code repairs a run that has no live workflow. The
 * migration cancels each `running` run of this schema whose workflow does not exist or has ended, and the same statement
 * cancels the `running` steps of each such run. Such a workflow can have done a part of the work, thus the error names
 * the upgrade.
 *
 * A run that an upgrade ended is `canceled` and not `failed`: a retry of a `canceled` run keeps its completed steps, and
 * a retry of a `failed` run runs each step again. Thus the migration also sets `canceled` on each `failed` run whose
 * error is {@link RELEASE_END_REASON}, the rows of `20261216120000_end_the_workflows_of_the_earlier_release`, and changes
 * no other column of them. A run that failed for a different reason stays `failed`.
 *
 * Then the migration drops the table of the retry attempts, and the columns of the dispatch token and of the claim.
 *
 * The release of this migration has a downtime: the code of the earlier release writes the dropped columns.
 *
 * Each lock lasts until the commit of the migrator. The first update takes `ROW EXCLUSIVE` on `cortex_runs` and on
 * `cortex_step_executions`. It reads the running runs, and it joins their workflows and their steps to them. The planner
 * can read the table of the workflows and the table of the steps in full, one time each, thus the duration of the update
 * grows with their size. The second update takes `ROW EXCLUSIVE` on `cortex_runs`. No index serves its condition, thus it
 * reads `cortex_runs` in full, one time, and its duration grows with the count of the runs. The drops take
 * `ACCESS EXCLUSIVE` on `cortex_runs` and on `cortex_retry_attempts`. They change only the catalog, thus their duration
 * does not grow with the count of the runs.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

import { RELEASE_END_REASON } from "./20261216120000_end_the_workflows_of_the_earlier_release.js";

export const startARunWithItsRow: Migration = {
    async up(db) {
        const { rows } = await sql<{ workflows: string | null }>`SELECT to_regclass('dbos.workflow_status')::text AS workflows`.execute(db);
        // The test names the ends, and not the live statuses: a `SUSPENDED` workflow is parked, and it runs again.
        const unlessActive =
            rows[0]?.workflows == null
                ? sql``
                : sql`AND NOT EXISTS (SELECT FROM dbos.workflow_status w
                                      WHERE w.workflow_uuid = r.run_id
                                        AND w.status NOT IN ('SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'))`;
        await sql`WITH ended AS (
                      UPDATE cortex_runs AS r
                      SET status = 'canceled', completed_at = ${new Date().toISOString()}, error = ${RELEASE_END_REASON}
                      WHERE r.status = 'running' ${unlessActive}
                      RETURNING r.run_id, r.completed_at
                  )
                  UPDATE cortex_step_executions AS s
                  SET status = 'canceled', error = ${RELEASE_END_REASON}, completed_at = ended.completed_at,
                      duration_ms = (extract(epoch FROM (ended.completed_at::timestamptz - s.started_at::timestamptz)) * 1000)::bigint
                  FROM ended WHERE s.run_id = ended.run_id AND s.status = 'running'`.execute(db);
        await sql`UPDATE cortex_runs SET status = 'canceled' WHERE status = 'failed' AND error = ${RELEASE_END_REASON}`.execute(db);
        await sql`DROP TABLE IF EXISTS cortex_retry_attempts`.execute(db);
        await sql`ALTER TABLE cortex_runs
            DROP CONSTRAINT IF EXISTS cortex_runs_claimed_token_check,
            DROP COLUMN IF EXISTS dispatch_token,
            DROP COLUMN IF EXISTS claimed_token`.execute(db);
    },
};
