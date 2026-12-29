import { setTimeout as sleep } from "node:timers/promises";

import type { Pool, PoolClient } from "pg";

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
