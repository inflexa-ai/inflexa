import { setTimeout as sleep } from "node:timers/promises";

import type { ResultAsync } from "neverthrow";
import { Pool, type PoolClient } from "pg";

import { tryQuery, type DbError, type TransactionQuerier } from "../../../lib/db-result.js";
import { presentAt } from "../../../lib/present.js";

/** A client in a transaction, with its backend, so that a test can see who waits for it. */
export async function begin(pool: Pool, statement = "BEGIN"): Promise<{ client: PoolClient; pid: number }> {
    const client = await pool.connect();
    await client.query(statement);
    const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    return { client, pid: rows[0]?.pid ?? 0 };
}

/** Resolve when `count` backends wait for the backend `pid`, directly or through each other. */
export async function blockedBehind(pool: Pool, pid: number, count: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    for (;;) {
        const { rows } = await pool.query<{ count: number }>(
            `WITH RECURSIVE chain(pid) AS (
                 SELECT $1::int
                 UNION
                 SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
             )
             SELECT count(*)::int - 1 AS count FROM chain`,
            [pid],
        );
        const waiting = rows[0]?.count ?? 0;
        if (waiting >= count) return;
        if (Date.now() > deadline) throw new Error(`${waiting} backends wait, not ${count}`);
        await sleep(10);
    }
}

/** Run `start` in the open transaction of `client`, and give an answer when one more backend waits for that transaction. */
export function holdUntilBlocked(pool: Pool, client: TransactionQuerier, start: () => void = () => {}): ResultAsync<void, DbError> {
    return tryQuery("test.blocked", async () => {
        const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        start();
        await blockedBehind(pool, presentAt(rows, 0).pid, 1);
    });
}

/** The level and the limits of the open transaction of `client`. */
export function limitsOf(client: TransactionQuerier): ResultAsync<unknown, DbError> {
    return tryQuery("test.limits", async () => {
        const { rows } = await client.query(
            `SELECT current_setting('transaction_isolation') AS level, current_setting('lock_timeout') AS lock,
                    current_setting('idle_in_transaction_session_timeout') AS idle`,
        );
        return rows[0];
    });
}

/** `pool` on a host whose sessions start each transaction at `REPEATABLE READ`. */
export function strictPool(pool: Pool): Pool {
    return Object.assign(new Pool(), {
        connect: async () => {
            const client = await pool.connect();
            await client.query("SET default_transaction_isolation = 'repeatable read'");
            return client;
        },
    });
}

/** `pool`, but a transaction that limits its lock waits to 10 s waits 100 ms. A wait with no limit fails after 2 s with another code. */
export function impatientPool(pool: Pool): Pool {
    return Object.assign(new Pool(), {
        connect: async () => {
            const client = await pool.connect();
            await client.query("SET statement_timeout = '2s'");
            const query: TransactionQuerier["query"] = (text, values) =>
                client.query(typeof text === "string" ? text.replace("lock_timeout = '10s'", "lock_timeout = '100ms'") : text, values);
            return { query, release: (destroy?: boolean) => client.release(destroy) };
        },
    });
}
