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
import { createRequire } from "node:module";
import { setImmediate as macrotask } from "node:timers/promises";
import { inspect } from "node:util";
import { okAsync } from "neverthrow";
import pg, { type Pool } from "pg";

import { getTestPool } from "../../__tests__/setup/postgres.js";
import { APP_POOL_ACQUIRE_TIMEOUT_MS, APP_POOL_KEEPALIVE_DELAY_MS, APP_POOL_QUERY_TIMEOUT_MS } from "../../runtime/pools.js";
import { withTransaction } from "../db-result.js";
import { createPool, listenToSessions } from "../storage.js";
import { errorMessageOf } from "../thrown.js";
import { startSilentPostgres, type SilentPostgres } from "./silent-server.js";

/** Stand-in for the shipped bound, small enough that the test finishes fast. */
const TEST_ACQUIRE_TIMEOUT_MS = 1_000;

function poolOn(server: SilentPostgres): Pool {
    return createPool({ host: "127.0.0.1", port: String(server.port), database: "d", user: "u", password: "p", sslMode: "disable" });
}

/** Each statement makes the server put a value of the row into another field of its error. */
const REFUSED = {
    detail: { statement: "INSERT INTO regions VALUES ('Tumor of Jane Doe')", kept: { code: "23514", constraint: "no_new_region" } },
    where: { statement: "SELECT pg_temp.run($q$SELECT 1 / 0, 'Tumor of Jane Doe'$q$)", kept: { code: "22012" } },
    internalQuery: { statement: "SELECT pg_temp.run($q$SELEC 'Tumor of Jane Doe'$q$)", kept: { code: "42601" } },
};

describe("createPool", () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    for (const [field, { statement, kept }] of Object.entries(REFUSED)) {
        it(`keeps the ${field} of a refused row out of each error, also on a client that is not of the pool`, async () => {
            await createPool({ host: "127.0.0.1", port: "5432", database: "d", user: "u", password: "p", sslMode: "disable" }).end();
            const client = new pg.Client((await getTestPool()).options);
            await client.connect();
            try {
                await client.query(`CREATE TEMP TABLE regions (name TEXT CONSTRAINT no_new_region CHECK (name IS NULL));
                    CREATE FUNCTION pg_temp.run(statement TEXT) RETURNS void LANGUAGE plpgsql AS $$ BEGIN EXECUTE statement; END $$`);
                const error: unknown = await client.query(statement).catch((cause: unknown) => cause);
                expect(error).toBeInstanceOf(pg.DatabaseError);
                expect(error).toMatchObject(kept);
                expect(inspect(new Error("outer", { cause: error }), { depth: 10, showHidden: true })).not.toContain("Jane Doe");
                expect(JSON.stringify(error)).not.toContain("Jane Doe");
            } finally {
                await client.end();
            }
        });
    }

    it("shares the driver with DBOS, thus the errors of its connections have no row too", () => {
        const here = createRequire(import.meta.url);
        const ofDbos: unknown = createRequire(here.resolve("@dbos-inc/dbos-sdk"))("pg");
        expect(ofDbos).toHaveProperty("DatabaseError", pg.DatabaseError);
    });

    /** The settings of a connection of a pool on the test database. */
    async function settings(...names: readonly string[]): Promise<string[]> {
        const { host, port, database = "", user = "", password } = new pg.Client((await getTestPool()).options);
        const pool = createPool({ host, port: String(port), database, user, password: String(password), sslMode: "disable" });
        try {
            const { rows } = await pool.query<{ value: string }>(
                "SELECT current_setting(name) AS value FROM unnest($1::text[]) WITH ORDINALITY AS n(name, at) ORDER BY at",
                [names],
            );
            return rows.map(({ value }) => value);
        } finally {
            await pool.end();
        }
    }

    it("compiles no statement, on each connection", async () => {
        expect(await settings("jit")).toEqual(["off"]);
    });

    it("keeps the options that the environment gives the driver, and they win", async () => {
        const before = process.env.PGOPTIONS;
        try {
            process.env.PGOPTIONS = "-c work_mem=7MB";
            expect(await settings("work_mem", "jit")).toEqual(["7MB", "off"]);
            process.env.PGOPTIONS = "-c jit=on";
            expect(await settings("jit")).toEqual(["on"]);
        } finally {
            if (before === undefined) delete process.env.PGOPTIONS;
            else process.env.PGOPTIONS = before;
        }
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

    it("has one listener on a session in use, after each use and after a second call", async () => {
        const server = await startSilentPostgres();
        const pool = poolOn(server);
        listenToSessions(pool);
        try {
            for (let use = 0; use < 3; use++) {
                const session = await pool.connect();
                const listeners = session.listenerCount("error");
                session.release();
                expect(listeners).toBe(1);
            }
            expect(pool.totalCount).toBe(1);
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
