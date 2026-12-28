/**
 * Application `pg.Pool` construction.
 *
 * One `pg.Pool` backs every Cortex query — Cortex tables, the
 * pgvector indexes, route handlers, and durable-workflow steps all share the
 * same pool so connection budgets stay predictable. The pool is built once at
 * the composition root and threaded as a constructor dep (see the harness-durable-runtime spec).
 */

import pg, { type Pool, type QueryConfig, type QueryResult, type QueryResultRow } from "pg";
import { APP_POOL_ACQUIRE_TIMEOUT_MS, APP_POOL_KEEPALIVE_DELAY_MS, APP_POOL_QUERY_TIMEOUT_MS, resolveAppPoolSize } from "../runtime/pools.js";
import type { Connectable, TransactionQuerier } from "./db-result.js";

/**
 * Narrow config slice the app pool reads — the six `DB_PG_*` connection
 * fields plus the optional pool-size override. Composition roots map their
 * validated `Env` onto this; the harness never reaches for an env loader.
 */
export type PoolConfig = {
    readonly host: string;
    readonly port: string;
    readonly database: string;
    readonly user: string;
    readonly password: string;
    readonly sslMode: "disable" | "require" | "verify-ca" | "verify-full";
    readonly poolMax?: string;
};

function poolOptions(config: PoolConfig): pg.PoolConfig {
    return {
        host: config.host,
        port: parseInt(config.port, 10),
        database: config.database,
        user: config.user,
        password: config.password,
        // Per-pod app pool; DBOS owns its system-DB connections separately
        // (see the postgres-storage-backend spec). The boot guard checks this fits `max_connections`.
        max: resolveAppPoolSize(config.poolMax),
        // Acquisition is bounded so a saturated pool fails a caller instead of
        // hanging it — see `APP_POOL_ACQUIRE_TIMEOUT_MS` for the invariant.
        connectionTimeoutMillis: APP_POOL_ACQUIRE_TIMEOUT_MS,
        keepAlive: true,
        keepAliveInitialDelayMillis: APP_POOL_KEEPALIVE_DELAY_MS,
        query_timeout: APP_POOL_QUERY_TIMEOUT_MS,
        // PostgreSQL compiles a statement by its estimated cost. With no statistics, for example directly after a mass
        // write, that estimate is high for each page of 1,000 rows, and the compile then takes longer than the statement.
        // The driver reads `PGOPTIONS` only when this field is absent. The last value of a setting wins.
        options: ["-c jit=off", process.env.PGOPTIONS ?? ""].join(" ").trim(),
        // `pg` accepts `ssl: false` to disable entirely, or an object with
        // `rejectUnauthorized` to tune TLS. We map sslmode to those forms.
        ssl:
            config.sslMode === "disable"
                ? false
                : config.sslMode === "verify-full" || config.sslMode === "verify-ca"
                  ? { rejectUnauthorized: true }
                  : { rejectUnauthorized: false },
    };
}

/**
 * PostgreSQL gives the values of a refused row in the `detail` of its error, and those of a statement in its `where` and
 * its `internalQuery`. A value can be data of a patient, and each log line, stack text, and stored workflow error can
 * take it. The driver assigns the fields one by one, thus a setter that keeps nothing drops them for each connection of
 * the process, also for the ones that DBOS opens.
 */
function dropTheRowOfEachError(): void {
    for (const field of ["detail", "where", "internalQuery"]) {
        Object.defineProperty(pg.DatabaseError.prototype, field, { configurable: true, get: () => undefined, set: () => undefined });
    }
}

const quiet = (): void => undefined;

/**
 * An `error` event with no listener ends the process. The statement of a lost connection fails by itself, and the pool
 * drops an idle one. pg-pool listens to a client only while it is idle, thus a client in use needs its own listener.
 * The event is `acquire` and not `connect`, because a host can open a session before the harness gets the pool.
 */
export function listenToSessions(pool: Pick<Pool, "on">): void {
    pool.on("error", quiet);
    pool.on("acquire", (client) => client.off("error", quiet).on("error", quiet));
}

/**
 * Construct the application `pg.Pool`. Called exactly once, at the process
 * composition root (`server.ts:main()`), and threaded as a constructor dep
 * from there. No module reaches for the pool ambiently (see the harness-durable-runtime spec).
 */
export function createPool(config: PoolConfig): Pool {
    dropTheRowOfEachError();
    const pool = new pg.Pool(poolOptions(config));
    listenToSessions(pool);
    return pool;
}

/** A handle for reads only: `query` has a time limit, and `connect` always rejects. */
export type ReadPool = TransactionQuerier & Connectable;

/** The largest value that `statement_timeout` accepts. */
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;

/**
 * The handle that a host gives to its reads: the database stops each statement after `statementTimeoutMs`. It takes its
 * connections from `pool`, whose own limit is longer, because the workflows and the writes use it.
 */
export function createReadPool(pool: Pool, statementTimeoutMs: number): ReadPool {
    if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1 || statementTimeoutMs > MAX_STATEMENT_TIMEOUT_MS) {
        throw new RangeError(`createReadPool: the limit must be an integer from 1 to ${MAX_STATEMENT_TIMEOUT_MS} ms, not ${statementTimeoutMs}`);
    }
    // `SET LOCAL` ends with the transaction, thus the limit cannot stay on the connection for its next user.
    const begin = `BEGIN READ ONLY; SET LOCAL statement_timeout = ${statementTimeoutMs}`;

    async function query<R extends QueryResultRow>(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<QueryResult<R>> {
        const client = await pool.connect();
        let destroy = false;
        // pg-pool takes its `error` listener off a client in use, and an `error` event with no listener stops the process.
        const lost = (): void => {
            destroy = true;
        };
        client.on("error", lost);
        try {
            await client.query(begin);
            const result = await client.query<R>(queryTextOrConfig, values);
            await client.query("COMMIT");
            return result;
        } catch (cause) {
            try {
                await client.query("ROLLBACK");
            } catch {
                // The connection can be in an open transaction, thus the next caller of the pool must not get it.
                destroy = true;
            }
            throw cause;
        } finally {
            client.removeListener("error", lost);
            client.release(destroy);
        }
    }

    return {
        query,
        connect: () => Promise.reject(new Error("The handle of createReadPool only reads. It opens no transaction.")),
    };
}
