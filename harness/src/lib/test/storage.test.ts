/**
 * Tests for the application pool's bounded connection acquisition (see the
 * postgres-storage-backend spec).
 *
 * Two halves of one guarantee: `createPool` carries a finite acquisition bound,
 * and a saturated pool honouring such a bound rejects rather than waiting for a
 * client that may never come back. The saturation half runs against a real
 * Postgres with a deliberately tiny bound — the shipped 30s value is sized for
 * production burst, not for a test's patience.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from "bun:test";
import { setImmediate as macrotask } from "node:timers/promises";
import { okAsync } from "neverthrow";
import pg, { type Pool } from "pg";

import { getTestPool } from "../../__tests__/setup/postgres.js";
import { APP_POOL_ACQUIRE_TIMEOUT_MS, APP_POOL_KEEPALIVE_DELAY_MS, APP_POOL_QUERY_TIMEOUT_MS } from "../../runtime/pools.js";
import { withTransaction } from "../db-result.js";
import { createPool } from "../storage.js";
import { errorMessageOf } from "../thrown.js";
import { startSilentPostgres, type SilentPostgres } from "./silent-server.js";

/** Stand-in for the shipped bound, small enough that the test finishes fast. */
const TEST_ACQUIRE_TIMEOUT_MS = 1_000;

function poolOn(server: SilentPostgres): Pool {
    return createPool({ host: "127.0.0.1", port: String(server.port), database: "d", user: "u", password: "p", sslMode: "disable" });
}

describe("createPool", () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it("bounds connection acquisition", async () => {
        const pool = createPool({
            host: "127.0.0.1",
            port: "5432",
            database: "cortex",
            user: "cortex",
            password: "cortex",
            sslMode: "disable",
        });

        try {
            expect(pool.options.connectionTimeoutMillis).toBe(APP_POOL_ACQUIRE_TIMEOUT_MS);
        } finally {
            await pool.end();
        }
    });

    it("finds a lost peer with keepalive", async () => {
        const pool = createPool({ host: "127.0.0.1", port: "5432", database: "cortex", user: "cortex", password: "cortex", sslMode: "disable" });

        try {
            expect(pool.options).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: APP_POOL_KEEPALIVE_DELAY_MS });
        } finally {
            await pool.end();
        }
    });

    it("fails a statement that gets no answer, and gives its connection up", async () => {
        const server = await startSilentPostgres();
        const pool = poolOn(server);
        try {
            (await pool.connect()).release();
            jest.useFakeTimers();
            let outcome = "waits";
            const settled = pool.query("SELECT 1").then(
                () => (outcome = "answered"),
                (cause: unknown) => (outcome = errorMessageOf(cause) ?? "no message"),
            );
            await server.statement;

            jest.advanceTimersByTime(APP_POOL_QUERY_TIMEOUT_MS - 1);
            await macrotask();
            expect(outcome).toBe("waits");
            jest.advanceTimersByTime(1);
            await settled;
            expect(outcome).toBe("Query read timeout");
            expect(pool.totalCount).toBe(0);
        } finally {
            await server.close();
            await pool.end();
        }
    });

    it("fails the transaction of a lost connection, and the process goes on", async () => {
        const server = await startSilentPostgres();
        const pool = poolOn(server);
        try {
            const result = withTransaction(pool, "lost", () => okAsync(undefined));
            await server.statement;
            server.drop();

            expect((await result)._unsafeUnwrapErr().op).toBe("lost:begin");
            expect(pool.totalCount).toBe(0);
        } finally {
            await server.close();
            await pool.end();
        }
    });

    it("drops an idle connection that is lost, and the process goes on", async () => {
        const server = await startSilentPostgres();
        const pool = poolOn(server);
        try {
            (await pool.connect()).release();
            const removed = Promise.withResolvers<undefined>();
            pool.on("remove", () => removed.resolve(undefined));
            server.drop();
            await removed.promise;

            expect(pool.totalCount).toBe(0);
        } finally {
            await server.close();
            await pool.end();
        }
    });
});

describe("app pool acquisition under saturation", () => {
    let pool: Pool;

    beforeAll(async () => {
        const base = await getTestPool();
        const { host, port, user, password, database, connectionString } = base.options;
        pool = new pg.Pool({
            host,
            port,
            user,
            password,
            database,
            connectionString,
            max: 1,
            connectionTimeoutMillis: TEST_ACQUIRE_TIMEOUT_MS,
        });
    });

    afterAll(async () => {
        await pool.end();
    });

    it(
        "rejects a further acquisition instead of waiting for the held client",
        async () => {
            const held = await pool.connect();
            try {
                expect(pool.totalCount).toBe(1);
                await expect(pool.connect()).rejects.toThrow("timeout");
            } finally {
                held.release();
            }

            // The bound is a failure mode, not a broken pool: once the client is
            // back, the next acquisition succeeds.
            const after = await pool.connect();
            after.release();
        },
        TEST_ACQUIRE_TIMEOUT_MS * 15,
    );
});
