/**
 * `cortex_launch_intents` operations. A launch of a run stores its intent before it starts the workflow and deletes it
 * after, thus an intent that stays names a launch that a stop of its executor interrupted.
 *
 * An intent is current when it holds the dispatch token of its run. The dispatch token is new for each dispatch, thus it
 * also names the executor that wrote the intent.
 */

import type { ResultAsync } from "neverthrow";

import { stripNulCharacters } from "../input-sanitization.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";

/** One dispatch of one run. */
export type LaunchDispatch = { readonly runId: string; readonly dispatchToken: string };

/**
 * Store the intent of a dispatch, and report whether it did. The run must be `running` under the token of the dispatch,
 * and the test runs under the lock of the run row. Thus an older dispatch never replaces the intent of a newer one, and a
 * run that `reconcileOrphanedRuns` failed takes no intent.
 *
 * A run that is claimed under the same token takes the intent: the boot claimed it for this dispatch, and a refusal
 * would tell the launch to revoke the session of the workflow that the boot starts.
 */
export function storeLaunchIntent(q: Querier, args: LaunchDispatch & { readonly executorId: string; readonly input: unknown }): ResultAsync<boolean, DbError> {
    return tryMutation("launchIntents.store", async () => {
        const result = await q.query(
            `INSERT INTO cortex_launch_intents (run_id, dispatch_token, executor_id, input)
             SELECT r.run_id, r.dispatch_token, $3::text, $4::json
             FROM cortex_runs r
             WHERE r.run_id = $1 AND r.status = 'running' AND r.dispatch_token = $2::uuid
             FOR NO KEY UPDATE OF r
             ON CONFLICT (run_id) DO UPDATE
             SET dispatch_token = EXCLUDED.dispatch_token, executor_id = EXCLUDED.executor_id,
                 input = EXCLUDED.input, created_at = EXCLUDED.created_at`,
            [args.runId, args.dispatchToken, args.executorId, JSON.stringify(args.input)],
        );
        return (result.rowCount ?? 0) > 0;
    });
}

/** The intents that an executor wrote, oldest first. The inputs stay in the table, because one input can be large. */
export function listLaunchIntents(q: Querier, executorId: string): ResultAsync<LaunchDispatch[], DbError> {
    return tryQuery("launchIntents.list", async () => {
        const { rows } = await q.query<{ run_id: string; dispatch_token: string }>(
            "SELECT run_id, dispatch_token FROM cortex_launch_intents WHERE executor_id = $1 ORDER BY created_at, run_id",
            [executorId],
        );
        return rows.map((row) => ({ runId: row.run_id, dispatchToken: row.dispatch_token }));
    });
}

/**
 * Claim the run of an intent for the workflow that the caller starts, and give the workflow input. `null` means that the
 * caller must start nothing: the run ended, a newer dispatch holds it, its workflow exists, or this executor has no such
 * intent. After the claim, each other dispatch refuses the run, and so does the orphan repair while no workflow exists. A
 * second claim with the same token holds again, and so does the claim of the workflow itself.
 */
export function claimLaunchIntent(
    pool: Connectable,
    args: LaunchDispatch & { readonly executorId: string },
): ResultAsync<Record<string, unknown> | null, DbError> {
    return underRunLock(pool, "launchIntents.claim", args.runId, async (client) => {
        // The check constraint of `claimed_token` holds it NULL or equal to the dispatch token, thus no other claim is here.
        const { rows } = await client.query<{ input: Record<string, unknown> }>(
            `UPDATE cortex_runs r SET claimed_token = i.dispatch_token
             FROM cortex_launch_intents i
             WHERE r.run_id = $1 AND r.status = 'running' AND r.dispatch_token = $2::uuid
               AND i.run_id = r.run_id AND i.dispatch_token = r.dispatch_token AND i.executor_id = $3
               AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = r.run_id)
             RETURNING i.input`,
            [args.runId, args.dispatchToken, args.executorId],
        );
        return rows[0]?.input ?? null;
    });
}

/**
 * Fail a `running` run that {@link claimLaunchIntent} claimed under this token and whose workflow does not exist, and
 * report whether it did. The claim goes too, because a claimed run reads as started, and its retry attempt could then
 * never reopen it. A workflow that starts after this write finds the run `failed`, or under the newer token of a reopen,
 * at its own claim and does no work.
 */
export function failClaimedLaunch(pool: Connectable, args: LaunchDispatch & { readonly reason: string }): ResultAsync<boolean, DbError> {
    const now = new Date().toISOString();
    return underRunLock(pool, "launchIntents.failClaimed", args.runId, async (client) => {
        const result = await client.query(
            `UPDATE cortex_runs r SET status = 'failed', completed_at = $3, error = $4, claimed_token = NULL
             WHERE r.run_id = $1 AND r.status = 'running' AND r.claimed_token = $2::uuid
               AND NOT EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = r.run_id)`,
            [args.runId, args.dispatchToken, now, stripNulCharacters(args.reason)],
        );
        return (result.rowCount ?? 0) > 0;
    });
}

/**
 * Delete the intent of a dispatch when no boot needs it, and report whether it did: the workflow of the run exists, the
 * run ended, or a newer dispatch holds the run. Any other intent stays, because a claimed run with no workflow and no
 * intent would be `running` with no owner. Each of the three facts is permanent for one token, thus the statement takes
 * no lock on the run.
 */
export function deleteLaunchIntent(q: Querier, args: LaunchDispatch): ResultAsync<boolean, DbError> {
    return tryMutation("launchIntents.delete", async () => {
        const result = await q.query(
            `DELETE FROM cortex_launch_intents i USING cortex_runs r
             WHERE i.run_id = $1 AND i.dispatch_token = $2::uuid AND r.run_id = i.run_id
               AND (r.status <> 'running' OR r.dispatch_token IS DISTINCT FROM i.dispatch_token
                    OR EXISTS (SELECT 1 FROM dbos.workflow_status ws WHERE ws.workflow_uuid = r.run_id))`,
            [args.runId, args.dispatchToken],
        );
        return (result.rowCount ?? 0) > 0;
    });
}

/**
 * Lock the run row, then run `decide` as its own statement. A statement that waits for a row lock keeps its view of the
 * other tables from before the wait. The view of `decide` starts after the lock, thus it holds each workflow row and each
 * intent that committed during the wait.
 */
function underRunLock<T>(pool: Connectable, op: string, runId: string, decide: (client: TransactionQuerier) => Promise<T>): ResultAsync<T, DbError> {
    return withTransaction(pool, op, (client) =>
        tryMutation(op, async () => {
            await client.query("SELECT 1 FROM cortex_runs WHERE run_id = $1 FOR NO KEY UPDATE", [runId]);
            return decide(client);
        }),
    );
}
