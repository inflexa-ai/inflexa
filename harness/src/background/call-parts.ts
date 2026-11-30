/**
 * The channel of the parts of a promoted in-memory call. A part that the call emits after the promote cannot enter
 * the stream of its turn, thus it becomes one row, keyed by the call and a sequence. A part that the display keeps is
 * marked durable, and the display read of the thread puts it after the tool card of the call.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ChatFrame } from "../contracts/chat-events.js";
import { isKnownPartType, PART_REGISTRY } from "../contracts/part-registry.js";
import { checkChatPart } from "../contracts/chat-frame.js";
import { ChatEventSchema } from "../contracts/schemas/chat-events.js";
import { lockThreadEvents, signalThreads } from "../inbox/thread-events.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";

/** A frame that the display of a conversation keeps: a part of the registry with the consumer `conversation` that is not transient. */
export function isKeptFrame(frame: ChatFrame): boolean {
    return isKnownPartType(frame.type) && PART_REGISTRY[frame.type].consumer === "conversation" && !PART_REGISTRY[frame.type].transient;
}

/**
 * Put one part of a call of a thread, with the signal of the thread. The sequence is the key, thus a second put of the
 * same part changes nothing.
 */
export function putCallPart(pool: Connectable, threadId: string, callId: string, seq: number, frame: ChatFrame): ResultAsync<void, DbError> {
    return withTransaction(pool, "background.putCallPart", (client) =>
        lockThreadEvents(client, [threadId])
            .andThen(() =>
                tryMutation("background.putCallPart.row", () =>
                    client.query(
                        "INSERT INTO cortex_call_parts (call_id, seq, frame, durable, thread_id) VALUES ($1, $2, $3::jsonb, $4, $5) ON CONFLICT DO NOTHING",
                        [callId, seq, JSON.stringify(frame), isKeptFrame(frame), threadId],
                    ),
                ),
            )
            .andThen((result) => ((result.rowCount ?? 0) > 0 ? signalThreads(client, [threadId], "call") : okAsync(undefined))),
    );
}

const ThreadPartRowSchema = z.object({ call_id: z.string(), frame: z.looseObject({ type: z.string() }), updated_seq: z.coerce.number() });

/** The parts of the calls of a thread after a value of the event sequence, in its order, at most `limit` of them. */
export function callPartsOfThreadAfter(
    pool: Querier,
    threadId: string,
    afterSeq: number,
    limit: number,
): ResultAsync<{ readonly callId: string; readonly frame: ChatFrame | undefined; readonly seq: number }[], DbError> {
    return tryQuery("background.callPartsOfThread", async () => {
        const { rows } = await pool.query(
            "SELECT call_id, frame, updated_seq FROM cortex_call_parts WHERE thread_id = $1 AND updated_seq > $2 ORDER BY updated_seq LIMIT $3",
            [threadId, afterSeq, limit],
        );
        return rows.map((row) => {
            const parsed = ThreadPartRowSchema.parse(row);
            return { callId: parsed.call_id, frame: chatFrameOfPart(parsed.frame), seq: parsed.updated_seq };
        });
    });
}

/** The frame that one stored part of a call holds, checked as a frame from outside the process. */
export function chatFrameOfPart(stored: { readonly type: string }): ChatFrame | undefined {
    if (stored.type.startsWith("data-")) {
        const part = checkChatPart(stored);
        return part.ok ? part.frame : undefined;
    }
    const event = ChatEventSchema.safeParse(stored);
    return event.success ? event.data : undefined;
}

const PartRowSchema = z.object({ call_id: z.string(), seq: z.number(), frame: z.looseObject({ type: z.string() }) });

export type CallPart = { readonly callId: string; readonly seq: number; readonly frame: Readonly<Record<string, unknown>> & { readonly type: string } };

/** The parts of a call after a sequence, in order, at most `limit` of them. */
export function readCallParts(pool: Querier, callId: string, afterSeq: number, limit: number): ResultAsync<CallPart[], DbError> {
    return tryQuery("background.readCallParts", async () => {
        const { rows } = await pool.query("SELECT call_id, seq, frame FROM cortex_call_parts WHERE call_id = $1 AND seq > $2 ORDER BY seq LIMIT $3", [
            callId,
            afterSeq,
            limit,
        ]);
        return rows.map((row) => {
            const parsed = PartRowSchema.parse(row);
            return { callId: parsed.call_id, seq: parsed.seq, frame: parsed.frame };
        });
    });
}

/** The kept parts of one call that the display shows at most. A later part of a call that holds more is not shown. */
export const KEPT_CALL_PARTS_MAX = 200;

/** The kept parts of a set of calls, in the order of each call, at most {@link KEPT_CALL_PARTS_MAX} of each call. */
export function keptCallParts(pool: Querier, callIds: readonly string[]): ResultAsync<CallPart[], DbError> {
    return tryQuery("background.keptCallParts", async () => {
        if (callIds.length === 0) return [];
        const { rows } = await pool.query(
            `SELECT call_id, seq, frame FROM (
                 SELECT call_id, seq, frame, row_number() OVER (PARTITION BY call_id ORDER BY seq) AS n
                   FROM cortex_call_parts WHERE call_id = ANY($1::text[]) AND durable
             ) kept WHERE n <= $2 ORDER BY call_id, seq`,
            [callIds, KEPT_CALL_PARTS_MAX],
        );
        return rows.map((row) => {
            const parsed = PartRowSchema.parse(row);
            return { callId: parsed.call_id, seq: parsed.seq, frame: parsed.frame };
        });
    });
}
