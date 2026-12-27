/**
 * Cortex state table initialization.
 *
 * The schema of the `cortex_*` tables is a list of versioned migrations
 * (`./migrations`), which the Kysely migrator applies. It records each applied
 * migration in `cortex_migration`, and it serializes concurrent runs with a
 * Postgres advisory lock. A run with no pending migration runs no DDL, thus it
 * takes no lock on a Cortex table.
 */

import { errorOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { Kysely, PostgresDialect, sql, type PostgresCursor, type PostgresPoolClient, type PostgresQueryResult } from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import type { Pool, QueryConfig, QueryResult } from "pg";

import type { Querier } from "./db.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { presentFirst } from "../lib/present.js";
import { type CortexStateOpts, cortexMigrations } from "./migrations/index.js";

/**
 * The longest time that a migration statement waits for a lock. An `ALTER TABLE`
 * that waits in the lock queue holds up each later query on its table, the
 * queries of the live replicas included. Thus a migration that meets a long
 * transaction fails at this bound, and the host runs it again.
 */
const MIGRATION_LOCK_TIMEOUT_MS = 5_000;

/**
 * Apply the pending migrations of the Cortex state tables. Safe to call on every
 * startup and across concurrent replicas.
 */
export async function initCortexState(pool: Querier & Pick<Pool, "connect" | "options">, injected?: Logger, opts: CortexStateOpts = {}): Promise<void> {
    const logger = (injected ?? createNoopLogger()).named("cortex-state");
    await applyMigrations(pool, cortexMigrations(logger, opts), logger);
}

/**
 * These migrations come from different branches. Kysely refuses a new migration that sorts before an applied one, thus a
 * database that ran only a later one of them could never start the next release.
 */
const OF_ONE_RELEASE = [
    "20261227120000_split_the_listing_and_the_outputs",
    "20261227200000_keep_the_line_about_an_analysis",
    "20261228090000_keep_a_user_grant_in_one_organization",
];

export async function applyMigrations(
    pool: Querier & Pick<Pool, "connect" | "options">,
    migrations: Readonly<Record<string, Migration>>,
    logger: Logger,
): Promise<void> {
    // Before the first statement, because the migrator makes its tables outside of the transaction of the migrations.
    const missing = OF_ONE_RELEASE.find((name) => !(name in migrations));
    if (missing !== undefined) throw new Error(`the release has no migration ${missing}, and it must have each of ${OF_ONE_RELEASE.join(", ")}`);
    const { rows } = await pool.query<{ schema: string }>("SELECT current_schema() AS schema");
    const db = new Kysely<unknown>({
        // `destroy` ends the pool of the dialect, and this pool belongs to the caller.
        dialect: new PostgresDialect({ pool: { connect: () => connectForMigrations(pool), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        const migrator = new Migrator({
            db,
            provider: { getMigrations: () => Promise.resolve(withLockTimeout(migrations)) },
            migrationTableName: "cortex_migration",
            migrationLockTableName: "cortex_migration_lock",
            // Without a schema, the migrator finds its tables in any schema, thus a
            // test schema would see the tables of the other test schemas.
            migrationTableSchema: presentFirst(rows, "the current schema row").schema,
        });
        const { error, results } = await migrator.migrateToLatest();
        for (const result of results ?? []) {
            if (result.status === "Success") logger.info("migration applied", { migration: result.migrationName });
        }
        if (error !== undefined) {
            throw errorOf(error) ?? new Error(`cortex state migration failed: ${textOf(error)}`);
        }
    } finally {
        await db.destroy();
    }
}

/** The longest delay of a timer. `pg` reads a `query_timeout` of 0 as "use the limit of the pool", thus 0 does not lift it. */
const LONGEST_QUERY_TIMEOUT_MS = 2_147_483_647;

/** A rollback and the unlock of the migrator are short, thus the limit of the pool applies to them. */
function isCleanup(text: string): boolean {
    return text.toLowerCase().startsWith("rollback") || text.includes("pg_advisory_unlock");
}

/**
 * A migration can run for longer than the pool lets a statement run, and so can the wait for the migration of another
 * replica. After a failed statement, the session can hold a transaction or the lock of the migrator, thus the pool
 * does not get it back.
 */
async function connectForMigrations(pool: Pick<Pool, "connect">): Promise<PostgresPoolClient> {
    const client = await pool.connect();
    let failed = false;
    function query<R>(text: string, values: ReadonlyArray<unknown>): Promise<PostgresQueryResult<R>>;
    function query<R>(cursor: PostgresCursor<R>): PostgresCursor<R>;
    function query(
        text: string | PostgresCursor<unknown>,
        values: ReadonlyArray<unknown> = [],
    ): Promise<Pick<QueryResult, "command" | "rowCount" | "rows">> | PostgresCursor<unknown> {
        if (typeof text !== "string") throw new Error("A migration opens no cursor.");
        const statement: QueryConfig & { query_timeout?: number } = { text, values: [...values] };
        if (!isCleanup(text)) statement.query_timeout = LONGEST_QUERY_TIMEOUT_MS;
        return client.query(statement).catch((cause: unknown) => {
            failed = true;
            throw cause;
        });
    }
    return { query, release: () => client.release(failed) };
}

/** The migrator runs the migrations in one transaction, thus the setting lasts until the commit. */
function withLockTimeout(migrations: Readonly<Record<string, Migration>>): Record<string, Migration> {
    const wrapped: Record<string, Migration> = {};
    for (const [name, migration] of Object.entries(migrations)) {
        wrapped[name] = {
            async up(db) {
                await sql`SELECT set_config('lock_timeout', ${`${MIGRATION_LOCK_TIMEOUT_MS}ms`}, true)`.execute(db);
                await migration.up(db);
            },
        };
    }
    return wrapped;
}
