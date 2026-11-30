/**
 * The items of the inbox of a thread. A user message and a notification are both items. A put with the id of an
 * earlier put makes no row. A put with the coalesce key of an untaken item adds to the count of that item. A take marks
 * each new item of the thread as taken by a turn at one step. A second take with the same key gives the same items and
 * each item that arrived since. The record of the durable step of the take gives a replay the same items.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";

export const ItemPayloadSchema = z.record(z.string(), z.json());
export type ItemPayload = z.infer<typeof ItemPayloadSchema>;

export type InboxItemInput = {
    /** The dedupe key. A second put of the same id changes nothing. */
    readonly id: string;
    readonly threadId: string;
    readonly kind: string;
    /** Who wrote the item, for example `user` or `call:<callId>`. */
    readonly source: string;
    /** A wake item starts a turn on a free thread. Another item waits for the next turn. */
    readonly wake: boolean;
    /** A smaller number comes first in a take. */
    readonly priority: number;
    readonly coalesceKey?: string;
    readonly payload: ItemPayload;
    /** A reference to a large output that stays out of the item. */
    readonly payloadRef?: string;
};

export type InboxItem = InboxItemInput & {
    /** The order of arrival in the thread. */
    readonly seq: number;
    /** The number of puts that merged into this item. */
    readonly count: number;
};

export type PutOutcome = "new" | "merged" | "duplicate";

const ItemRowSchema = z.object({
    item_id: z.string(),
    thread_id: z.string(),
    seq: z.coerce.number(),
    kind: z.string(),
    source: z.string(),
    wake: z.boolean(),
    priority: z.number(),
    coalesce_key: z.string().nullable(),
    payload: ItemPayloadSchema,
    payload_ref: z.string().nullable(),
    count: z.number(),
});

const ITEM_COLUMNS = "item_id, thread_id, seq, kind, source, wake, priority, coalesce_key, payload, payload_ref, count";

function itemOf(row: unknown): InboxItem {
    const parsed = ItemRowSchema.parse(row);
    return {
        id: parsed.item_id,
        threadId: parsed.thread_id,
        seq: parsed.seq,
        kind: parsed.kind,
        source: parsed.source,
        wake: parsed.wake,
        priority: parsed.priority,
        coalesceKey: parsed.coalesce_key ?? undefined,
        payload: parsed.payload,
        payloadRef: parsed.payload_ref ?? undefined,
        count: parsed.count,
    };
}

/** The order of a take: the priority, then the arrival. */
export function byTakeOrder(a: InboxItem, b: InboxItem): number {
    return a.priority - b.priority || a.seq - b.seq;
}

/** Put one item inside the transaction of the caller, for example with the end of a background call. */
export function putItemWith(client: TransactionQuerier, item: InboxItemInput): ResultAsync<PutOutcome, DbError> {
    return tryMutation("inbox.put", async (): Promise<PutOutcome> => {
        const fresh = await client.query("INSERT INTO cortex_inbox_item_ids (item_id, thread_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
            item.id,
            item.threadId,
        ]);
        if ((fresh.rowCount ?? 0) === 0) return "duplicate";
        const values = [
            item.id,
            item.threadId,
            item.kind,
            item.source,
            item.wake,
            item.priority,
            item.coalesceKey ?? null,
            JSON.stringify(item.payload),
            item.payloadRef ?? null,
        ];
        if (item.coalesceKey === undefined) {
            await client.query(
                `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, coalesce_key, payload, payload_ref)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
                values,
            );
            return "new";
        }
        // The merged item keeps the latest payload, and it wakes when any of its puts wakes.
        const { rows } = await client.query<{ inserted: boolean }>(
            `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, coalesce_key, payload, payload_ref)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
             ON CONFLICT (thread_id, coalesce_key) WHERE state = 'new' AND coalesce_key IS NOT NULL
             DO UPDATE SET count = cortex_inbox_items.count + 1, payload = EXCLUDED.payload, payload_ref = EXCLUDED.payload_ref,
                 wake = cortex_inbox_items.wake OR EXCLUDED.wake, priority = LEAST(cortex_inbox_items.priority, EXCLUDED.priority)
             RETURNING (xmax = 0) AS inserted`,
            values,
        );
        return rows[0]?.inserted === true ? "new" : "merged";
    });
}

/** Put one item in its own transaction. */
export function putItem(pool: Connectable, item: InboxItemInput): ResultAsync<PutOutcome, DbError> {
    return withTransaction(pool, "inbox.put", (client) => putItemWith(client, item));
}

/**
 * Give the notifications that a canceled turn took and never stored back to the inbox, as items that wake nothing.
 * A message of a person stays taken, thus a stopped message does not start again. The next turn of a person takes them.
 * The canceled turn held the thread, thus its rows are at or after the start of the latest turn record, and the read
 * stays inside one turn.
 */
export function returnUnstoredItems(pool: Querier, turnId: string): ResultAsync<void, DbError> {
    return tryMutation("inbox.returnUnstored", () =>
        pool.query(
            `UPDATE cortex_inbox_items items SET state = 'new', wake = false, taken_by_turn = NULL, taken_at_step = NULL, taken_at = NULL
              WHERE items.taken_by_turn = $1 AND items.state = 'taken' AND items.kind <> 'user.message'
                AND NOT EXISTS (SELECT 1 FROM messages m
                                 WHERE m.thread_id = items.thread_id
                                   AND m.seq >= COALESCE((SELECT max(t.start_seq) FROM cortex_thread_turns t WHERE t.thread_id = items.thread_id), 0)
                                   AND m.message_envelope -> 'message' -> 'providerOptions' -> 'cortex' -> 'inboxItem' ->> 'id' = items.item_id)`,
            [turnId],
        ),
    ).map(() => undefined);
}

/** The turn and the step of a take. The same key gives the same items again. */
export type TakeKey = { readonly turnId: string; readonly step: string };

/**
 * Take each new item of the thread for the turn at one step, in the order of the priority, then of the arrival. A take
 * with the key of an earlier take also gives the items of that take.
 */
export function takeItems(pool: Querier, threadId: string, key: TakeKey): ResultAsync<InboxItem[], DbError> {
    return tryMutation("inbox.take", async () => {
        const { rows } = await pool.query(
            `UPDATE cortex_inbox_items SET state = 'taken', taken_by_turn = $2, taken_at_step = $3, taken_at = clock_timestamp()
              WHERE thread_id = $1 AND (state = 'new' OR (state = 'taken' AND taken_by_turn = $2 AND taken_at_step = $3))
              RETURNING ${ITEM_COLUMNS}`,
            [threadId, key.turnId, key.step],
        );
        return rows.map(itemOf).sort(byTakeOrder);
    });
}

/** Withdraw an item that is still `new`, for example the message of an open that failed after its put. */
export function withdrawItem(pool: Querier, itemId: string): ResultAsync<void, DbError> {
    return tryMutation("inbox.withdraw", () =>
        pool.query("UPDATE cortex_inbox_items SET state = 'withdrawn' WHERE item_id = $1 AND state = 'new'", [itemId]),
    ).map(() => undefined);
}
