/**
 * Signals across processes: a message to a running turn, a stop of a background call, or a wake. A signal is a row of
 * `cortex_signals`. The send inserts the row and calls `pg_notify` in one statement, thus Postgres sends the NOTIFY at
 * the commit of the row, and no listener reads a payload before its row exists.
 *
 * A NOTIFY is only a wake-up. Each process has one listener connection on the channel, and the listener reads the
 * rows of its subscriptions after their cursors. It reads again after a reconnect and on a fallback timer, thus a
 * NOTIFY that a reconnect or a pooler lost costs a delay, not the signal.
 */

import { setTimeout as sleep } from "node:timers/promises";

import type { ResultAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

import { createNoopLogger } from "../lib/console-logger.js";
import { tryMutation, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";

export const SIGNAL_CHANNEL = "cortex_signals";

export type Signal = { readonly seq: number; readonly target: string; readonly kind: string; readonly payload: z.infer<ReturnType<typeof z.json>> };

/**
 * Send one signal, inside the transaction of the caller when it has one. The NOTIFY goes out at the commit. A read
 * finds a row that commits out of order only within the lookback after its insert, thus a transaction of the caller
 * must commit within that lookback. Send after the commit of a long transaction.
 */
export function sendSignal(
    client: TransactionQuerier,
    signal: { readonly target: string; readonly kind: string; readonly payload?: unknown },
): ResultAsync<number, DbError> {
    return tryMutation("signals.send", async () => {
        const { rows } = await client.query<{ seq: string }>(
            `WITH s AS (INSERT INTO cortex_signals (target, kind, payload) VALUES ($1, $2, $3::jsonb) RETURNING seq)
             SELECT s.seq, pg_notify('${SIGNAL_CHANNEL}', $1) FROM s`,
            [signal.target, signal.kind, JSON.stringify(signal.payload ?? null)],
        );
        return Number(rows[0]?.seq);
    });
}

export type SignalListener = {
    /** Give each signal of the target from now on to the handler, one time each, in the order of the rows. */
    subscribe(target: string, handler: (signal: Signal) => void): Promise<() => void>;
    close(): Promise<void>;
};

export type SignalListenerOptions = {
    /** The interval of the fallback read. Absent: 1 s. */
    readonly fallbackMs?: number;
    /** The wait before a new listener connection after a failure. Absent: 1 s, the same as DBOS. */
    readonly reconnectMs?: number;
    /** The age of a row that the listener removes. Absent: 1 hour. */
    readonly retentionMs?: number;
    readonly logger?: Logger;
};

/**
 * Two senders to one target can commit in the other order of their `seq`. A read after the later `seq` then skips
 * the earlier one. Thus each read also reads the rows of this window again, and the seen set drops a repeat.
 */
const LOOKBACK_SECONDS = 5;
/** A delivered row is older than this, thus no lookback read can find it again. */
const SEEN_KEEP_MS = 30_000;
/** The removal of old rows runs at most one time in this interval, in batches of a fixed size. */
const PRUNE_INTERVAL_MS = 60_000;
const PRUNE_BATCH = 1_000;

type Subscription = {
    /** The last row before the subscription. Rows at or before it are not for this subscription. */
    readonly floor: number;
    cursor: number;
    readonly seen: Map<number, number>;
    readonly handler: (signal: Signal) => void;
};

const SignalRowSchema = z.object({ seq: z.coerce.number(), target: z.string(), kind: z.string(), payload: z.json() });
const MaxRowSchema = z.object({ seq: z.coerce.number().nullable() });

export function createSignalListener(pool: Pool, options: SignalListenerOptions = {}): SignalListener {
    const logger = (options.logger ?? createNoopLogger()).named("harness.signals");
    const fallbackMs = options.fallbackMs ?? 1_000;
    const reconnectMs = options.reconnectMs ?? 1_000;
    const retentionMs = options.retentionMs ?? 3_600_000;
    const subscriptions = new Map<string, Subscription>();
    const stop = new AbortController();
    const stopped = (): boolean => stop.signal.aborted;
    let client: PoolClient | undefined;
    let lastPrune = 0;

    let reading: Promise<void> | undefined;
    let pending = new Set<string>();

    const readOnce = async (targets: readonly string[]): Promise<void> => {
        const subs = targets.flatMap((target) => {
            const sub = subscriptions.get(target);
            return sub === undefined ? [] : [{ target, sub }];
        });
        if (subs.length === 0) return;
        const { rows } = await pool.query(
            `SELECT s.seq, s.target, s.kind, s.payload FROM cortex_signals s
               JOIN unnest($1::text[], $2::bigint[], $3::bigint[]) AS c(target, floor, cursor) ON s.target = c.target
              WHERE s.seq > c.floor AND (s.seq > c.cursor OR s.created_at > clock_timestamp() - make_interval(secs => $4))
              ORDER BY s.seq`,
            [subs.map((s) => s.target), subs.map((s) => s.sub.floor), subs.map((s) => s.sub.cursor), LOOKBACK_SECONDS],
        );
        const now = Date.now();
        for (const row of rows) {
            const signal = SignalRowSchema.parse(row);
            const sub = subscriptions.get(signal.target);
            if (sub === undefined || sub.seen.has(signal.seq)) continue;
            sub.seen.set(signal.seq, now);
            sub.cursor = Math.max(sub.cursor, signal.seq);
            try {
                sub.handler(signal);
            } catch (err) {
                logger.warn("a signal handler threw", { target: signal.target, kind: signal.kind, ...logger.errorFields(err) });
            }
        }
        for (const { sub } of subs) {
            for (const [seq, at] of sub.seen) if (now - at > SEEN_KEEP_MS) sub.seen.delete(seq);
        }
    };

    /** One read at a time. A request during a read joins the next read. */
    const catchUp = (targets: readonly string[]): Promise<void> => {
        for (const target of targets) pending.add(target);
        if (reading !== undefined) return reading;
        reading = (async () => {
            while (pending.size > 0 && !stop.signal.aborted) {
                const batch = [...pending];
                pending = new Set();
                try {
                    await readOnce(batch);
                } catch (err) {
                    logger.warn("a read of the signals failed", logger.errorFields(err));
                }
            }
        })().finally(() => {
            reading = undefined;
        });
        return reading;
    };

    /** Destroy the connection that `client` holds. Only the caller that clears `client` releases, thus no connection goes back two times. */
    const drop = (connection: PoolClient): boolean => {
        if (client !== connection) return false;
        client = undefined;
        connection.release(true);
        return true;
    };
    const lost = (connection: PoolClient): boolean => client !== connection;

    const connect = async (): Promise<void> => {
        while (!stop.signal.aborted) {
            let next: PoolClient | undefined;
            try {
                next = await pool.connect();
                if (stopped()) {
                    next.release();
                    return;
                }
                const connection = next;
                client = connection;
                let listens = false;
                connection.on("notification", (message) => {
                    if (message.channel === SIGNAL_CHANNEL && message.payload !== undefined && subscriptions.has(message.payload)) {
                        void catchUp([message.payload]);
                    }
                });
                connection.on("error", (err) => {
                    logger.warn("the signal listener lost its connection", logger.errorFields(err));
                    // Before the end of the LISTEN, the loop below retries.
                    if (drop(connection) && listens && !stop.signal.aborted)
                        void sleep(reconnectMs, undefined, { signal: stop.signal }).then(connect, () => undefined);
                });
                await connection.query(`LISTEN ${SIGNAL_CHANNEL}`);
                if (lost(connection)) throw new Error("the connection was lost during the LISTEN");
                listens = true;
                // A signal that a send committed while no listener ran has no NOTIFY that reaches this connection.
                await catchUp([...subscriptions.keys()]);
                return;
            } catch (err) {
                if (next !== undefined) drop(next);
                if (stopped()) return;
                logger.warn("the signal listener could not connect", logger.errorFields(err));
                await sleep(reconnectMs, undefined, { signal: stop.signal }).catch(() => undefined);
            }
        }
    };

    const prune = async (): Promise<void> => {
        if (Date.now() - lastPrune < PRUNE_INTERVAL_MS) return;
        lastPrune = Date.now();
        await pool
            .query(
                `DELETE FROM cortex_signals WHERE seq IN (
                    SELECT seq FROM cortex_signals WHERE created_at < clock_timestamp() - make_interval(secs => $1) LIMIT $2)`,
                [retentionMs / 1000, PRUNE_BATCH],
            )
            .catch((err: unknown) => logger.warn("the removal of old signals failed", logger.errorFields(err)));
    };

    const fallback = async (): Promise<void> => {
        while (!stop.signal.aborted) {
            await sleep(fallbackMs, undefined, { signal: stop.signal }).catch(() => undefined);
            if (stopped()) return;
            await catchUp([...subscriptions.keys()]);
            await prune();
        }
    };

    const ready = connect();
    void fallback();

    return {
        async subscribe(target, handler) {
            await ready;
            const { rows } = await pool.query("SELECT max(seq) AS seq FROM cortex_signals WHERE target = $1", [target]);
            const floor = MaxRowSchema.parse(rows[0]).seq ?? 0;
            const sub: Subscription = { floor, cursor: floor, seen: new Map(), handler };
            subscriptions.set(target, sub);
            return () => {
                if (subscriptions.get(target) === sub) subscriptions.delete(target);
            };
        },
        async close() {
            stop.abort();
            // The connection still listens, thus the pool does not get it back. This also ends a LISTEN that gets no answer.
            if (client !== undefined) drop(client);
            await ready;
            await reading;
        },
    };
}
