import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg, { type Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { tryMutation, tryQuery, withTransaction } from "../db-result.js";
import { presentFirst } from "../present.js";
import { createReadPool, type ReadPool } from "../storage.js";

const LIMIT_MS = 200;

describe("createReadPool", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    const narrowPools: Pool[] = [];

    beforeAll(async () => {
        const ctx = await withSchema("read_pool");
        pool = ctx.pool;
        drop = ctx.drop;
        await pool.query("CREATE TABLE rp_items (id text PRIMARY KEY)");
    });

    afterEach(async () => {
        await Promise.all(narrowPools.splice(0).map((narrow) => narrow.end()));
    });

    afterAll(async () => {
        await drop();
    });

    function onePool(): Pool {
        const { host, port, user, password, database, connectionString, options } = pool.options;
        const narrow = new pg.Pool({ host, port, user, password, database, connectionString, options, max: 1 });
        narrowPools.push(narrow);
        return narrow;
    }

    async function backendPid(querier: ReadPool): Promise<number> {
        const { rows } = await querier.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        return presentFirst(rows, "the backend pid").pid;
    }

    async function activity(pid: number): Promise<{ state: string; query: string } | undefined> {
        const { rows } = await pool.query<{ state: string; query: string }>("SELECT state, query FROM pg_stat_activity WHERE pid = $1", [pid]);
        return rows[0];
    }

    async function statementTimeout(querier: Pool): Promise<string> {
        const { rows } = await querier.query<{ statement_timeout: string }>("SHOW statement_timeout");
        return presentFirst(rows, "the statement timeout").statement_timeout;
    }

    it("stops a slow read after the limit, with a failure that names the read", async () => {
        const reads = createReadPool(pool, LIMIT_MS);
        const started = performance.now();

        const result = await tryQuery("rp.slowRead", () => reads.query("SELECT pg_sleep(5)"));

        expect(performance.now() - started).toBeLessThan(2_000);
        expect(result._unsafeUnwrapErr()).toMatchObject({
            type: "query_failed",
            op: "rp.slowRead",
            cause: { code: "57014", message: "canceling statement due to statement timeout" },
        });
    });

    it("runs a statement with its arguments", async () => {
        const reads = createReadPool(pool, LIMIT_MS);

        const { rows } = await reads.query<{ sum: number }>("SELECT $1::int + $2::int AS sum", [2, 3]);

        expect(rows).toEqual([{ sum: 5 }]);
        expect((await reads.query({ text: "SELECT $1::int + $2::int AS sum", values: [4, 5] })).rows).toEqual([{ sum: 9 }]);
    });

    it("gives the connection back with no limit and no open transaction, after a failed read and after a good one", async () => {
        const narrow = onePool();
        const reads = createReadPool(narrow, LIMIT_MS);
        const pid = await backendPid(narrow);
        const before = await statementTimeout(narrow);

        const slow = await tryQuery("rp.slowRead", () => reads.query("SELECT pg_sleep(5)"));
        expect(slow._unsafeUnwrapErr().cause).toMatchObject({ code: "57014" });

        expect((await activity(pid))?.state).toBe("idle");
        await narrow.query("SELECT pg_sleep(0.4)");
        expect(await statementTimeout(narrow)).toBe(before);

        await reads.query("SELECT 1");

        expect((await activity(pid))?.state).toBe("idle");
        expect(await statementTimeout(narrow)).toBe(before);
        expect(await backendPid(narrow)).toBe(pid);
    });

    it("refuses a write", async () => {
        const reads = createReadPool(pool, LIMIT_MS);

        const result = await tryMutation("rp.write", () => reads.query("INSERT INTO rp_items (id) VALUES ($1)", ["by-query"]));

        expect(result._unsafeUnwrapErr().cause).toMatchObject({ code: "25006" });
        expect((await pool.query("SELECT id FROM rp_items")).rows).toEqual([]);
    });

    it("refuses a transaction of the caller", async () => {
        const reads = createReadPool(pool, LIMIT_MS);

        const result = await withTransaction(reads, "rp.tx", (client) =>
            tryMutation("rp.tx.insert", () => client.query("INSERT INTO rp_items (id) VALUES ('by-tx')")),
        );

        expect(result._unsafeUnwrapErr()).toMatchObject({
            op: "rp.tx",
            cause: { message: "The handle of createReadPool only reads. It opens no transaction." },
        });
        expect((await pool.query("SELECT id FROM rp_items")).rows).toEqual([]);
    });

    it("runs parallel reads on their own connections", async () => {
        const reads = createReadPool(pool, LIMIT_MS);

        const pids = await Promise.all([backendPid(reads), backendPid(reads)]);

        expect(new Set(pids).size).toBe(2);
    });

    it("removes a connection that dies in a read, and the next read works", async () => {
        const narrow = onePool();
        const reads = createReadPool(narrow, 30_000);
        const pid = await backendPid(reads);

        const read = tryQuery("rp.killed", () => reads.query("SELECT pg_sleep(5)"));
        // The terminate must come while the read runs, not before its statement arrives.
        for (;;) {
            const seen = await activity(pid);
            if (seen?.state === "active" && seen.query.includes("pg_sleep")) break;
            await sleep(10);
        }
        await pool.query("SELECT pg_terminate_backend($1)", [pid]);

        expect((await read)._unsafeUnwrapErr()).toMatchObject({ type: "connection_failed", op: "rp.killed", cause: { code: "57P01" } });
        expect(narrow.totalCount).toBe(0);
        expect(await backendPid(reads)).not.toBe(pid);
    });

    it.each([1, 2 ** 31 - 1])("accepts the limit %p, the end of the range", (limit) => {
        expect(() => createReadPool(pool, limit)).not.toThrow();
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])("refuses the limit %p at the construction", (limit) => {
        expect(() => createReadPool(pool, limit)).toThrow(RangeError);
    });
});
