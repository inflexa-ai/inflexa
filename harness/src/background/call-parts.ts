/**
 * The channel of the parts of a promoted in-memory call. A part that the call emits after the promote cannot enter
 * the stream of its turn, thus it becomes one row, keyed by the call and a sequence. A part that the display keeps is
 * marked durable, and the display read of the thread puts it after the tool card of the call.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ChatFrame } from "../contracts/chat-events.js";
import { isKnownPartType, PART_REGISTRY } from "../contracts/part-registry.js";
import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";

/** A frame that the display of a conversation keeps: a part of the registry with the consumer `conversation` that is not transient. */
export function isKeptFrame(frame: ChatFrame): boolean {
    return isKnownPartType(frame.type) && PART_REGISTRY[frame.type].consumer === "conversation" && !PART_REGISTRY[frame.type].transient;
}

/** Put one part of a call. The sequence is the key, thus a second put of the same part changes nothing. */
export function putCallPart(pool: Querier, callId: string, seq: number, frame: ChatFrame): ResultAsync<void, DbError> {
    return tryMutation("background.putCallPart", () =>
        pool.query("INSERT INTO cortex_call_parts (call_id, seq, frame, durable) VALUES ($1, $2, $3::jsonb, $4) ON CONFLICT DO NOTHING", [
            callId,
            seq,
            JSON.stringify(frame),
            isKeptFrame(frame),
        ]),
    ).map(() => undefined);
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
