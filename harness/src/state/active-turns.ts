/**
 * The turn that runs on a thread. The open of a turn claims the thread, and the
 * end of the turn releases it. A claim whose turn no longer runs, for example
 * after a cancel, gives way to the next turn.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { signalThreads } from "../inbox/thread-events.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

const HolderRowSchema = z.object({ active_turn_id: z.string().nullable() });

/** The outcome of a claim: the thread is the turn's, another turn that still runs holds it, or no live thread exists. */
export type TurnClaim = { readonly kind: "claimed" } | { readonly kind: "held"; readonly turnId: string } | { readonly kind: "no_thread" };

/** Each attempt reads the holder one time. A holder that changes between two reads takes one more attempt. */
const CLAIM_ATTEMPTS = 3;

/**
 * Claim the thread for a turn, and record the person of the turn with the claim. `stillRuns` decides if the turn
 * that holds the thread runs. A holder that does not run gives way, and its person gives way with it. Each update
 * names the holder that it replaces, thus two opens cannot both take the thread.
 */
export function claimThreadForTurn(
    pool: Querier,
    threadId: string,
    turnId: string,
    userId: string | null,
    stillRuns: (turnId: string) => Promise<boolean>,
): ResultAsync<TurnClaim, DbError> {
    return tryQuery("activeTurns.claim", async (): Promise<TurnClaim> => {
        let holder: string | null = null;
        for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
            const { rows } = await pool.query("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1 AND deleted_at IS NULL", [threadId]);
            const row = rows[0];
            if (row === undefined) return { kind: "no_thread" };
            holder = HolderRowSchema.parse(row).active_turn_id;
            if (holder !== null && holder !== turnId && (await stillRuns(holder))) return { kind: "held", turnId: holder };
            const taken = await pool.query(
                `UPDATE cortex_analysis_threads SET active_turn_id = $2, active_turn_user_id = $4
                  WHERE thread_id = $1 AND active_turn_id IS NOT DISTINCT FROM $3`,
                [threadId, turnId, holder, userId],
            );
            if ((taken.rowCount ?? 0) > 0) return { kind: "claimed" };
        }
        return { kind: "held", turnId: holder ?? "" };
    });
}

/**
 * Close each turn record of the thread that is still `open`, as `aborted`. A turn that a cancel ended runs no more
 * code, thus the harness closes its record here. A record that is closed already does not change.
 */
export function closeOpenTurnRecords(pool: Connectable, threadId: string): ResultAsync<void, DbError> {
    return withTransaction(pool, "activeTurns.closeOpen", (client) =>
        tryMutation("activeTurns.closeOpen.records", () =>
            client.query("UPDATE cortex_thread_turns SET status = 'aborted', closed_at = NOW() WHERE thread_id = $1 AND status = 'open'", [threadId]),
        ).andThen((closed) => ((closed.rowCount ?? 0) > 0 ? signalThreads(client, [threadId], "turn") : okAsync(undefined))),
    );
}

const TurnOfThreadRowSchema = z.object({
    analysis_id: z.string(),
    thread_id: z.string(),
    active_turn_id: z.string(),
    active_turn_user_id: z.string().nullable(),
});

/**
 * The turn that holds each live thread of an analysis, or of each analysis when `analysisId` is absent, with the
 * person of the turn. A claim can outlive its turn, thus a caller checks that the turn runs.
 */
export function queryTurns(
    pool: Querier,
    analysisId?: string,
): ResultAsync<{ readonly analysisId: string; readonly threadId: string; readonly turnId: string; readonly userId: string | null }[], DbError> {
    return tryQuery("activeTurns.list", async () => {
        const { rows } = await pool.query(
            `SELECT analysis_id, thread_id, active_turn_id, active_turn_user_id FROM cortex_analysis_threads
              WHERE ($1::text IS NULL OR analysis_id = $1) AND active_turn_id IS NOT NULL AND deleted_at IS NULL
              ORDER BY thread_id`,
            [analysisId ?? null],
        );
        return rows.map((row) => {
            const parsed = TurnOfThreadRowSchema.parse(row);
            return { analysisId: parsed.analysis_id, threadId: parsed.thread_id, turnId: parsed.active_turn_id, userId: parsed.active_turn_user_id };
        });
    });
}

/** Release the thread, and clear the person of the turn, when the turn still holds it. A second release changes nothing. */
export function releaseThreadOfTurn(pool: Querier, threadId: string, turnId: string): ResultAsync<void, DbError> {
    return tryMutation("activeTurns.release", () =>
        pool.query("UPDATE cortex_analysis_threads SET active_turn_id = NULL, active_turn_user_id = NULL WHERE thread_id = $1 AND active_turn_id = $2", [
            threadId,
            turnId,
        ]),
    ).map(() => undefined);
}

/**
 * Record the project of the scope of a turn that a person opens. A turn that no person opens, for example a wake
 * turn, reads it to build its scope. A thread that holds the project already does not change.
 */
export function recordThreadProject(pool: Querier, threadId: string, projectId: string): ResultAsync<void, DbError> {
    return tryMutation("activeTurns.recordProject", () =>
        pool.query("UPDATE cortex_analysis_threads SET project_id = $2 WHERE thread_id = $1 AND project_id IS DISTINCT FROM $2", [threadId, projectId]),
    ).map(() => undefined);
}
