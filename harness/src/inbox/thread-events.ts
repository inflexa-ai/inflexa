/**
 * The events of a thread that its reader follows: a change of state of an inbox item, a change of a background call, and
 * the start and the end of a turn. Each change of an item or a call takes a value of one sequence, and each change sends
 * the signal of its thread in its own transaction, thus Postgres sends the NOTIFY at the commit.
 *
 * A reader continues after the last sequence that it gave. Two writers of one thread could commit in the other order
 * of their values, and the reader would then skip the earlier one. Thus each writer takes the event lock of the thread
 * before it takes a value, and the values of a thread commit in their order.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import type { DbError, TransactionQuerier } from "../lib/db-result.js";
import { tryMutation } from "../lib/db-result.js";
import { sendSignal, SIGNAL_CHANNEL } from "./signals.js";

/** The next value of the event sequence, as an SQL expression. Use it only after {@link lockThreadEvents}. */
export const NEXT_EVENT_SEQ = "nextval('cortex_thread_event_seq')";

/** The first key of the event lock of a thread. The second key is the hash of the thread id. */
const EVENT_LOCK_SPACE = 7_310_215;

export type ThreadEventKind = "item" | "call" | "turn" | "pause" | "ask";

export function signalTargetOfThread(threadId: string): string {
    return `thread:${threadId}`;
}

/**
 * Take the event lock of each thread until the end of the transaction, in the order of the ids, thus two writers of
 * the same threads cannot wait for each other.
 */
export function lockThreadEvents(client: TransactionQuerier, threadIds: readonly string[]): ResultAsync<void, DbError> {
    return [...new Set(threadIds)]
        .sort()
        .reduce<ResultAsync<void, DbError>>(
            (chain, threadId) =>
                chain.andThen(() =>
                    tryMutation("threadEvents.lock", () => client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [EVENT_LOCK_SPACE, threadId])).map(
                        () => undefined,
                    ),
                ),
            okAsync(undefined),
        );
}

/**
 * One statement that runs a change and sends the signal of each thread that it changed, thus the signal commits with
 * the change. `change` is an INSERT, an UPDATE, or a DELETE with no RETURNING clause, of a table with a `thread_id`.
 * When the caller requests columns from the change, a left join also returns changed rows that have no thread to signal.
 */
export function withThreadSignalSql(change: string, kind: ThreadEventKind, returning?: string): string {
    const changedColumns = returning === undefined ? "thread_id" : `thread_id, ${returning}`;
    const notify = `pg_notify('${SIGNAL_CHANNEL}', sent.target)`;
    const result =
        returning === undefined
            ? `SELECT ${notify} FROM sent`
            : `SELECT changed.*, CASE WHEN sent.target IS NOT NULL THEN ${notify} END
                 FROM changed LEFT JOIN sent ON sent.target = 'thread:' || changed.thread_id`;
    return `WITH changed AS (${change} RETURNING ${changedColumns}),
       sent AS (INSERT INTO cortex_signals (target, kind, payload)
                SELECT DISTINCT 'thread:' || thread_id, '${kind}', 'null'::jsonb FROM changed WHERE thread_id IS NOT NULL RETURNING target)
  ${result}`;
}

/** Send the signal of each thread that changed, in the transaction of the change. */
export function signalThreads(client: TransactionQuerier, threadIds: readonly string[], kind: ThreadEventKind): ResultAsync<void, DbError> {
    return [...new Set(threadIds)].reduce<ResultAsync<void, DbError>>(
        (chain, threadId) => chain.andThen(() => sendSignal(client, { target: signalTargetOfThread(threadId), kind }).map(() => undefined)),
        okAsync(undefined),
    );
}
