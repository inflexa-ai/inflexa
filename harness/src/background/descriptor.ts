/**
 * The background item of a thread: the view of a call row that a host draws. The end item of a call gives the detail
 * of an ended call and the turn that took the end. A call whose sub-agent ended before any promote never ran in the
 * background, thus it has no item.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { CALL_COLUMNS, callRowOf, DIRECT_END_REASON, type CallRow, type CallState } from "./call-rows.js";

export type BackgroundItemAction = "stop";

export type BackgroundItem = {
    readonly id: string;
    readonly shortId: string;
    readonly kind: "call" | "child";
    readonly state: CallState;
    /** The tool of the call. */
    readonly title: string;
    /** The summary or the error of an ended call. */
    readonly detail?: string;
    /** ISO 8601. */
    readonly startedAt: string;
    readonly deadlineAt?: string;
    readonly endedAt?: string;
    readonly toolCallId: string;
    readonly turnId: string;
    /** The turn that took the end item of the call. */
    readonly endedInTurnId?: string;
    readonly actions: readonly BackgroundItemAction[];
};

/** The facts of the end item of a call. */
export type CallEndFacts = { readonly detail?: string; readonly endedInTurnId?: string };

/** The items that `backgroundOf` gives at most, and the age of an ended item that it still gives. */
export const BACKGROUND_ITEMS_LIMIT = 50;
export const BACKGROUND_ENDED_WINDOW_HOURS = 24;

export function backgroundItemOf(row: CallRow, end: CallEndFacts = {}): BackgroundItem {
    return {
        id: row.callId,
        shortId: row.shortId,
        kind: row.class === "child" ? "child" : "call",
        state: row.state,
        title: row.tool,
        detail: end.detail,
        startedAt: row.startedAt.toISOString(),
        deadlineAt: row.deadlineAt?.toISOString(),
        endedAt: row.endedAt?.toISOString(),
        toolCallId: row.toolCallId,
        turnId: row.turnId,
        endedInTurnId: end.endedInTurnId,
        actions: row.state === "running" ? ["stop"] : [],
    };
}

/** The end item of each call: its id is the kind of the end and the call id, thus the read is one probe of the key. */
const END_ITEM_JOIN = `LEFT JOIN LATERAL (
        SELECT COALESCE(i.payload->>'summary', i.payload->>'error') AS end_detail, CASE WHEN i.state = 'taken' THEN i.taken_by_turn END AS ended_in_turn
          FROM cortex_inbox_items i
         WHERE i.item_id IN ('call.done:' || cortex_background_calls.call_id, 'call.failed:' || cortex_background_calls.call_id,
                             'call.canceled:' || cortex_background_calls.call_id, 'call.interrupted:' || cortex_background_calls.call_id)
         LIMIT 1
    ) ends ON true`;

const EndRowSchema = z.object({ end_detail: z.string().nullable(), ended_in_turn: z.string().nullable() });

function itemOfRow(row: unknown): { readonly item: BackgroundItem; readonly seq: number } {
    const call = callRowOf(row);
    const end = EndRowSchema.parse(row);
    return {
        item: backgroundItemOf(call, { detail: end.end_detail ?? undefined, endedInTurnId: end.ended_in_turn ?? undefined }),
        seq: call.updatedSeq,
    };
}

/**
 * The background items of a thread: each running call, then each call that ended in the window, the newest start
 * first, at most {@link BACKGROUND_ITEMS_LIMIT}. The partial index on the live calls and the index on the thread, the
 * state, and the end serve the two parts.
 */
export function backgroundOf(pool: Querier, threadId: string): ResultAsync<BackgroundItem[], DbError> {
    return tryQuery("background.backgroundOf", async () => {
        const { rows } = await pool.query(
            `(SELECT ${CALL_COLUMNS}, ends.*, 0 AS part FROM cortex_background_calls ${END_ITEM_JOIN}
               WHERE cortex_background_calls.thread_id = $1 AND cortex_background_calls.state = 'running'
               ORDER BY started_at DESC LIMIT $2)
             UNION ALL
             (SELECT ${CALL_COLUMNS}, ends.*, 1 AS part FROM cortex_background_calls ${END_ITEM_JOIN}
               WHERE cortex_background_calls.thread_id = $1 AND cortex_background_calls.state IN ('done', 'failed', 'canceled', 'interrupted')
                 AND ended_at > clock_timestamp() - make_interval(hours => $3) AND ended_reason IS DISTINCT FROM $4
               ORDER BY started_at DESC LIMIT $2)
             ORDER BY part, started_at DESC LIMIT $2`,
            [threadId, BACKGROUND_ITEMS_LIMIT, BACKGROUND_ENDED_WINDOW_HOURS, DIRECT_END_REASON],
        );
        return rows.map((row) => itemOfRow(row).item);
    });
}

/** The changes of the calls of a thread after a value of the event sequence, in the order of the sequence, at most `limit`. */
export function backgroundChangesAfter(
    pool: Querier,
    threadId: string,
    afterSeq: number,
    limit: number,
): ResultAsync<{ readonly item: BackgroundItem; readonly seq: number }[], DbError> {
    return tryQuery("background.changesAfter", async () => {
        const { rows } = await pool.query(
            `SELECT ${CALL_COLUMNS}, ends.* FROM cortex_background_calls ${END_ITEM_JOIN}
              WHERE cortex_background_calls.thread_id = $1 AND cortex_background_calls.updated_seq > $2 AND ended_reason IS DISTINCT FROM $4
              ORDER BY cortex_background_calls.updated_seq LIMIT $3`,
            [threadId, afterSeq, limit, DIRECT_END_REASON],
        );
        return rows.map(itemOfRow);
    });
}
