/**
 * The items of the inbox of a thread. A user message and a notification are both items. A put with the id of an
 * earlier put makes no row. A put with the coalesce key of an untaken item adds to the count of that item. A take marks
 * each new item of the thread as taken by a turn at one step. A second take with the same key gives the same items and
 * each item that arrived since. The record of the durable step of the take gives a replay the same items.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { storedJson } from "../lib/stored-json.js";
import type { Querier } from "../state/db.js";
import { lockThreadEvents, NEXT_EVENT_SEQ, signalThreads } from "./thread-events.js";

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

export const ITEM_COLUMNS = "item_id, thread_id, seq, kind, source, wake, priority, coalesce_key, payload, payload_ref, count";

export function itemOf(row: unknown): InboxItem {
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
    return lockThreadEvents(client, [item.threadId])
        .andThen(() => insertItem(client, item))
        .andThen((outcome) => (outcome === "duplicate" ? okAsync(outcome) : signalThreads(client, [item.threadId], "item").map(() => outcome)));
}

function insertItem(client: TransactionQuerier, item: InboxItemInput): ResultAsync<PutOutcome, DbError> {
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
            storedJson(item.payload),
            item.payloadRef ?? null,
        ];
        if (item.coalesceKey === undefined) {
            // A withdraw that freed the id keeps its row, thus a put with that id puts the row back as new.
            await client.query(
                `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, coalesce_key, payload, payload_ref)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
                 ON CONFLICT (item_id) DO UPDATE SET thread_id = EXCLUDED.thread_id, kind = EXCLUDED.kind, source = EXCLUDED.source, wake = EXCLUDED.wake,
                     priority = EXCLUDED.priority, payload = EXCLUDED.payload, payload_ref = EXCLUDED.payload_ref, count = 1, state = 'new',
                     taken_by_turn = NULL, taken_at_step = NULL, taken_at = NULL, stored_at = NULL, returned_at = NULL, withdrawn_cause = NULL,
                     updated_seq = ${NEXT_EVENT_SEQ}
                 WHERE cortex_inbox_items.state = 'withdrawn'`,
                values,
            );
            return "new";
        }
        // The merged item keeps the latest payload, and it wakes when any of its puts wakes.
        const { rows } = await client.query<{ inserted: boolean }>(
            `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, coalesce_key, payload, payload_ref)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
             ON CONFLICT (thread_id, coalesce_key) WHERE state = 'new' AND coalesce_key IS NOT NULL
             DO UPDATE SET count = cortex_inbox_items.count + 1, payload = EXCLUDED.payload, payload_ref = EXCLUDED.payload_ref, updated_seq = ${NEXT_EVENT_SEQ},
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
 * Return each item that a canceled turn took and never stored to the inbox, as an item that wakes nothing. A stopped
 * message thus does not start again, and the next turn of a person takes it. The write of a round marks each item
 * that it stores, and it drops the message of an item that this return got first.
 */
export function returnUnstoredItems(pool: Connectable, threadId: string, turnId: string): ResultAsync<void, DbError> {
    return withTransaction(pool, "inbox.returnUnstored", (client) =>
        lockThreadEvents(client, [threadId])
            .andThen(() =>
                tryMutation("inbox.returnUnstored.items", () =>
                    client.query(
                        `UPDATE cortex_inbox_items SET state = 'new', wake = false, taken_by_turn = NULL, taken_at_step = NULL, taken_at = NULL,
                             returned_at = clock_timestamp(), updated_seq = ${NEXT_EVENT_SEQ}
                          WHERE thread_id = $1 AND taken_by_turn = $2 AND state = 'taken' AND stored_at IS NULL`,
                        [threadId, turnId],
                    ),
                ),
            )
            .andThen((result) => signalIfChanged(client, threadId, result.rowCount)),
    );
}

function signalIfChanged(client: TransactionQuerier, threadId: string, changed: number | null): ResultAsync<void, DbError> {
    return (changed ?? 0) > 0 ? signalThreads(client, [threadId], "item") : okAsync(undefined);
}

/** The turn and the step of a take. The same key gives the same items again. */
export type TakeKey = { readonly turnId: string; readonly step: string };

/**
 * Take each new item of the thread for the turn at one step, in the order of the priority, then of the arrival. A take
 * with the key of an earlier take also gives the items of that take.
 */
export function takeItems(pool: Connectable, threadId: string, key: TakeKey): ResultAsync<InboxItem[], DbError> {
    return withTransaction(pool, "inbox.take", (client) =>
        lockThreadEvents(client, [threadId])
            .andThen(() =>
                tryMutation("inbox.take.items", async () => {
                    // Each writer of an item of the thread holds the event lock, thus the count of new items stays true.
                    const fresh = await client.query("SELECT 1 FROM cortex_inbox_items WHERE thread_id = $1 AND state = 'new'", [threadId]);
                    // A second take with the same key changes no item that it took before, thus it gives no new event.
                    const { rows } = await client.query(
                        `UPDATE cortex_inbox_items SET state = 'taken', taken_by_turn = $2, taken_at_step = $3, taken_at = clock_timestamp(),
                             updated_seq = CASE WHEN state = 'new' THEN ${NEXT_EVENT_SEQ} ELSE updated_seq END
                          WHERE thread_id = $1 AND (state = 'new' OR (state = 'taken' AND taken_by_turn = $2 AND taken_at_step = $3))
                          RETURNING ${ITEM_COLUMNS}`,
                        [threadId, key.turnId, key.step],
                    );
                    return { rows, fresh: fresh.rowCount };
                }),
            )
            .andThen(({ rows, fresh }) => signalIfChanged(client, threadId, fresh).map(() => rows.map(itemOf).sort(byTakeOrder))),
    );
}

/**
 * Take one item of the thread by its id for the turn at one step, when it is new. A take with the key of an earlier
 * take gives the item again. The other items of the thread stay new.
 */
export function takeItem(pool: Connectable, threadId: string, itemId: string, key: TakeKey): ResultAsync<InboxItem | null, DbError> {
    return withTransaction(pool, "inbox.takeOne", (client) =>
        lockThreadEvents(client, [threadId])
            .andThen(() =>
                tryMutation("inbox.takeOne.item", async () => {
                    const { rows } = await client.query(
                        `UPDATE cortex_inbox_items SET state = 'taken', taken_by_turn = $3, taken_at_step = $4, taken_at = clock_timestamp(),
                             updated_seq = CASE WHEN state = 'new' THEN ${NEXT_EVENT_SEQ} ELSE updated_seq END
                          WHERE thread_id = $1 AND item_id = $2 AND (state = 'new' OR (state = 'taken' AND taken_by_turn = $3 AND taken_at_step = $4))
                          RETURNING ${ITEM_COLUMNS}`,
                        [threadId, itemId, key.turnId, key.step],
                    );
                    return rows[0] === undefined ? null : itemOf(rows[0]);
                }),
            )
            .andThen((item) => (item === null ? okAsync(null) : signalThreads(client, [threadId], "item").map(() => item))),
    );
}

/** Who withdrew an item: a stop of its turn, the host, a refusal of the start of its turn, or an open that failed. */
export type WithdrawCause = "stop" | "host" | "refused" | "failed_open";

/** Withdraw an item that is still `new`. True when the item was new and the withdraw changed it. */
export function withdrawItem(
    pool: Connectable,
    threadId: string,
    itemId: string,
    options: { readonly cause: WithdrawCause; readonly freeId?: boolean },
): ResultAsync<boolean, DbError> {
    return withTransaction(pool, "inbox.withdraw", (client) =>
        lockThreadEvents(client, [threadId])
            .andThen(() =>
                tryMutation("inbox.withdraw.item", () =>
                    client.query(
                        `UPDATE cortex_inbox_items SET state = 'withdrawn', withdrawn_cause = $3, updated_seq = ${NEXT_EVENT_SEQ}
                          WHERE thread_id = $1 AND item_id = $2 AND state = 'new'`,
                        [threadId, itemId, options.cause],
                    ),
                ),
            )
            .andThen((result) =>
                // A put with a free id puts the withdrawn item back as new.
                (options.freeId === true && (result.rowCount ?? 0) > 0
                    ? tryMutation("inbox.withdraw.freeId", () => client.query("DELETE FROM cortex_inbox_item_ids WHERE item_id = $1", [itemId])).map(
                          () => undefined,
                      )
                    : okAsync(undefined)
                )
                    .andThen(() => signalIfChanged(client, threadId, result.rowCount))
                    .map(() => (result.rowCount ?? 0) > 0),
            ),
    );
}

const ItemStateRowSchema = z.object({
    thread_id: z.string(),
    state: z.enum(["new", "taken", "withdrawn"]).nullable(),
    kind: z.string().nullable(),
    taken_by_turn: z.string().nullable(),
    text: z.string().nullable(),
    references: z.json().nullable(),
    withdrawn_cause: z.enum(["stop", "host", "refused", "failed_open"]).nullable(),
});

export type ItemState = {
    /** The thread of the put that used the id. */
    readonly threadId: string;
    readonly state: "new" | "taken" | "withdrawn";
    /** The kind of the item. Absent for the id of a merged notification. */
    readonly kind?: string;
    readonly takenByTurn?: string;
    /** The text of a message. Absent for a notification. */
    readonly text?: string;
    readonly references?: unknown;
    /** Who withdrew a withdrawn item. Absent for an item withdrawn before the cause existed. */
    readonly withdrawnCause?: WithdrawCause;
};

/** The state of the item of an id that a put used. `null` for an id that no put used. */
export function readItemState(pool: Querier, itemId: string): ResultAsync<ItemState | null, DbError> {
    return tryQuery("inbox.readItemState", async () => {
        const { rows } = await pool.query(
            `SELECT ids.thread_id, items.state, items.kind, items.taken_by_turn, items.payload->>'text' AS text,
                    items.payload->'references' AS references, items.withdrawn_cause
               FROM cortex_inbox_item_ids ids LEFT JOIN cortex_inbox_items items ON items.item_id = ids.item_id
              WHERE ids.item_id = $1`,
            [itemId],
        );
        if (rows[0] === undefined) return null;
        const row = ItemStateRowSchema.parse(rows[0]);
        // Only the id of a notification that merged into a coalesced item has no row of its own, and a message never merges.
        return {
            threadId: row.thread_id,
            state: row.state ?? "taken",
            kind: row.kind ?? undefined,
            takenByTurn: row.taken_by_turn ?? undefined,
            text: row.text ?? undefined,
            references: row.references ?? undefined,
            withdrawnCause: row.withdrawn_cause ?? undefined,
        };
    });
}

/** Whether the inbox of a thread holds a new item. The partial index on the new items serves it. */
export function hasNewItems(pool: Querier, threadId: string): ResultAsync<boolean, DbError> {
    return tryQuery("inbox.hasNewItems", async () => {
        const { rows } = await pool.query("SELECT 1 FROM cortex_inbox_items WHERE thread_id = $1 AND state = 'new' LIMIT 1", [threadId]);
        return rows.length > 0;
    });
}

/** The kind of the first new item of a thread in the order of a take, or `undefined`. The partial index on the new items serves it. */
export function firstItemKind(pool: Querier, threadId: string): ResultAsync<string | undefined, DbError> {
    return tryQuery("inbox.firstItemKind", async () => {
        const { rows } = await pool.query<{ kind: string }>(
            "SELECT kind FROM cortex_inbox_items WHERE thread_id = $1 AND state = 'new' ORDER BY priority, seq LIMIT 1",
            [threadId],
        );
        return rows[0]?.kind;
    });
}

/** The new items of a thread that wake it, in the order of a take, at most `limit`. The partial index on the new items serves it. */
export function readNewWakingItems(pool: Querier, threadId: string, limit: number): ResultAsync<InboxItem[], DbError> {
    return tryQuery("inbox.readNewWakingItems", async () => {
        const { rows } = await pool.query(
            `SELECT ${ITEM_COLUMNS} FROM cortex_inbox_items WHERE thread_id = $1 AND state = 'new' AND wake ORDER BY priority, seq LIMIT $2`,
            [threadId, limit],
        );
        return rows.map(itemOf);
    });
}
