/** Order two writes of one row on two connections: the first one holds the row lock, and the second one waits on it. */

import { setTimeout as sleep } from "node:timers/promises";

import type { Pool, PoolClient } from "pg";

import type { Connectable, TransactionQuerier } from "../../lib/db-result.js";

/**
 * A pool for an operation that opens its own transaction, whose one connection is the open transaction of `holder`. It
 * drops the BEGIN and the COMMIT of the operation, thus its writes and its row locks last until the holder commits.
 */
export function inTransactionOf(holder: PoolClient): Connectable {
    const query: TransactionQuerier["query"] = async (text, values) => {
        if (text === "BEGIN" || text === "COMMIT") return { rows: [], rowCount: null };
        return await holder.query(text, values);
    };
    return { connect: () => Promise.resolve({ query, release: () => undefined }) };
}

/**
 * Run `hold` on a connection whose transaction stays open, start `race` on the pool, and commit when `race` waits on
 * the lock of the holder. A wait that never starts fails the case, thus a pass proves the order of the two writes.
 */
export async function holdThenRace<T>(pool: Pool, hold: (client: PoolClient) => Promise<void>, race: () => PromiseLike<T>): Promise<T> {
    const holder = await pool.connect();
    try {
        await holder.query("BEGIN");
        const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await hold(holder);
        let early: { value: T } | undefined;
        const pending = Promise.resolve(race()).then((value) => {
            early = { value };
            return value;
        });
        await waitUntilBlockedBy(pool, rows[0]?.pid, () => early);
        await holder.query("COMMIT");
        return await pending;
    } finally {
        // A failed wait leaves the transaction open, and the pool must not get it back.
        await holder.query("ROLLBACK");
        holder.release();
    }
}

/**
 * The concurrent case must know that the second write reached the row lock before the holder commits. A
 * `pg_blocking_pids` read is that signal, thus a slow machine cannot turn the case into a pass that never waited.
 */
export async function waitUntilBlockedBy(pool: Pool, holderPid: number | undefined, answered: () => unknown = () => undefined): Promise<void> {
    if (holderPid === undefined) throw new Error("the holder connection has no backend pid");
    for (let attempt = 0; attempt < 500; attempt += 1) {
        const { rows } = await pool.query<{ waiting: number }>({
            text: "SELECT COUNT(*)::int AS waiting FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))",
            values: [holderPid],
        });
        if ((rows[0]?.waiting ?? 0) > 0) return;
        const early = answered();
        if (early !== undefined) throw new Error(`the statement answered with no wait on the run lock: ${JSON.stringify(early)}`);
        await sleep(10);
    }
    throw new Error("the statement never blocked on the run lock");
}
