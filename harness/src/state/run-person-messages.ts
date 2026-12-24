/**
 * The messages of persons that reached the run agent of a run. An `agent.message` item of the thread of the run agent
 * carries the mark of its message in `payload.person`. The mark holds no text of the person.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryQuery, type DbError } from "../lib/db-result.js";
import { runAgentThreadIdOf } from "./agent-instances.js";
import type { Querier } from "./db.js";

export type RunPersonMessage = {
    readonly messageId: string;
    readonly userId: string;
    /** When the message arrived in the chat, as ISO 8601. */
    readonly at: string;
};

export const RUN_PERSON_MESSAGES_LIMIT = 500;

const RunPersonMessageSchema: z.ZodType<RunPersonMessage> = z.object({
    messageId: z.string(),
    userId: z.string(),
    at: z.iso.datetime(),
});

const TakenMessageRowSchema = z.object({ item_id: z.string(), created_at: z.date() });

/** The last message of a person that a turn of a chat took, or `undefined`. The index on the taken items serves it. */
export function lastPersonMessageOf(
    pool: Querier,
    chat: { readonly threadId: string; readonly turnId: string },
): ResultAsync<{ readonly messageId: string; readonly at: string } | undefined, DbError> {
    return tryQuery("runPersonMessages.lastOfTurn", async () => {
        const { rows } = await pool.query(
            `SELECT item_id, created_at FROM cortex_inbox_items
              WHERE taken_by_turn = $1 AND state = 'taken' AND thread_id = $2 AND kind = 'user.message'
              ORDER BY seq DESC LIMIT 1`,
            [chat.turnId, chat.threadId],
        );
        if (rows[0] === undefined) return undefined;
        const row = TakenMessageRowSchema.parse(rows[0]);
        return { messageId: row.item_id, at: row.created_at.toISOString() };
    });
}

/**
 * One entry for each message of a person that reached the run agent of a run, in the order of `at`, then of
 * `messageId`. It gives only the newest `RUN_PERSON_MESSAGES_LIMIT` messages of that order. The index on the events
 * of a thread serves it.
 */
export function personMessagesOf(pool: Querier, runId: string): ResultAsync<RunPersonMessage[], DbError> {
    return tryQuery("runPersonMessages.ofRun", async () => {
        // The order casts `at`, because the text order puts `10:00:00.5Z` before `10:00:00Z`.
        const { rows } = await pool.query<{ person: unknown }>(
            `SELECT person
               FROM (SELECT person
                       FROM (SELECT DISTINCT ON (payload->'person'->>'messageId') payload->'person' AS person
                               FROM cortex_inbox_items
                              WHERE thread_id = $1 AND kind = 'agent.message' AND payload ? 'person'
                              ORDER BY payload->'person'->>'messageId', seq) AS marks
                      ORDER BY (person->>'at')::timestamptz DESC, person->>'messageId' DESC
                      LIMIT $2) AS newest
              ORDER BY (person->>'at')::timestamptz, person->>'messageId'`,
            [runAgentThreadIdOf(runId), RUN_PERSON_MESSAGES_LIMIT],
        );
        return rows.map((row) => RunPersonMessageSchema.parse(row.person));
    });
}
