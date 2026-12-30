/**
 * Postgres test helper — hands out the databases of the tests on one
 * `pgvector/pgvector:pg18` server (see `test-databases.ts`).
 *
 * Two ways to point tests at a Postgres:
 *
 *  1. Override: `CORTEX_TEST_PG_URL` is a libpq-style connection string and
 *     no container is started — the helper just connects. This is how the
 *     full suite runs: `bun run test:full` (scripts/test-full.sh) starts ONE
 *     container, exports `CORTEX_TEST_PG_URL`, and removes it on exit; CI does
 *     the same with a `services:` container. It is also how you point tests at
 *     an already-running dedicated Postgres for tight iteration. That database
 *     must be one that no host uses: the first `getTestPool()` refuses a database
 *     that holds a relation in `public`, or in the default schema of the role,
 *     that no extension owns (see `require-dedicated-database.ts`).
 *
 *  2. Fallback: with no `CORTEX_TEST_PG_URL`, a testcontainers-managed
 *     container is launched on the first `getTestPool()` call. Cold start
 *     is ~3s. A child process removes it when this process ends (see
 *     `test-container.ts`). The `ryuk` sidecar is only the second way: when
 *     Docker answers it too late, it stops without a removal. The container
 *     lives in this module's state, so the fallback starts one container for
 *     each Bun module registry that runs a database test file: one for a
 *     default `bun test`; one for each database test file under `--isolate`
 *     or `--parallel`; one for each worker that runs a database test file
 *     under `--parallel --no-isolate`. The fallback refuses to start anything
 *     unless a reaper is actually up — see `require-reaper.ts`.
 *
 * Why the runner owns the container in `test:full`: its exit trap removes the
 * container, so it needs no ryuk. A real OS-process env var
 * (`CORTEX_TEST_PG_URL`, exported before `bun test`) is inherited by every
 * module registry, so it keeps one container under `--isolate` and
 * `--parallel`. It also matches CI, which sets `CORTEX_TEST_PG_URL` to one
 * service container.
 *
 * Each test should call `withSchema(testName)` to get a `{ pool, drop }`
 * pair and `afterEach(drop)` to tear it down. A test of code that writes a row
 * and a workflow in one transaction uses `setupDbosForTests`, or
 * `withSchemaBesideEngine` next to it.
 */

import { randomUUID } from "node:crypto";

import { Pool } from "pg";

import { readSchemaCopy } from "./schema-copy.js";
import { assertDatabaseIsDedicated, databaseLabel } from "./require-dedicated-database.js";
import { MIGRATED_SCHEMA, openTestDatabases, type TestDatabase, type TestDatabases } from "./test-databases.js";

let _databases: Promise<TestDatabases> | undefined;

async function serverPool(): Promise<Pool> {
    const override = process.env.CORTEX_TEST_PG_URL;
    if (!override) {
        // A run with a server loads no container library, which costs more than most of the test files.
        const { startPostgresContainer } = await import("./postgres-container.js");
        return startPostgresContainer();
    }
    const pool = new Pool({ connectionString: override });
    try {
        await assertDatabaseIsDedicated(pool);
    } catch (err) {
        await pool.end().catch(() => {
            /* the refusal is the error to report */
        });
        throw err;
    }
    return pool;
}

/** Only the first file of a run fills the template, thus only that file loads the migrations and DBOS. */
async function fillTemplate(pool: Pool): Promise<void> {
    await ensureVectorInPublic(pool);
    await pool.query(`CREATE SCHEMA "${MIGRATED_SCHEMA}"`);
    const { initCortexState } = await import("../../state/init.js");
    await initCortexState(pool);
    const { makeEngineTables } = await import("./engine-tables.js");
    await makeEngineTables(pool);
}

function databases(): Promise<TestDatabases> {
    // Memoize the *promise*, assigned synchronously before the first await, thus callers at the same time share one start.
    _databases ??= serverPool().then((server) => openTestDatabases(server, fillTemplate));
    return _databases;
}

/**
 * Install pgvector in `public`, the schema that each test pool searches after its test schema. A statement with no
 * `SCHEMA` clause installs in the first schema of `"$user", public` that exists, which is the schema of the role on a
 * database that has one. `IF NOT EXISTS` skips an extension that exists in any schema and does not move it, so the
 * schema is read back and a misplaced extension is refused. The setup never moves an extension that it did not install.
 */
export async function ensureVectorInPublic(pool: Pool): Promise<void> {
    await pool.query("CREATE EXTENSION IF NOT EXISTS vector SCHEMA public");
    const { rows } = await pool.query<{ schema: string }>(
        "SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'",
    );
    const schema = rows[0]?.schema;
    if (schema === "public") return;
    if (schema === undefined) {
        throw new Error(`The pgvector extension is absent from ${databaseLabel(pool.options)} right after its install; a different session dropped it.`);
    }
    throw new Error(misplacedExtensionMessage(databaseLabel(pool.options), schema));
}

function misplacedExtensionMessage(label: string, schema: string): string {
    return `Refusing to run the tests against ${label}: the pgvector extension is in the schema "${schema}", but each test pool searches only its test schema and public.

Use one of these remedies:

  ALTER EXTENSION vector SET SCHEMA public
                                   run it in that database, then run the tests again
  unset CORTEX_TEST_PG_URL; bun run test:full [paths...]
                                   starts one container with pgvector in public, and removes it on exit
  CORTEX_TEST_PG_URL=<url of a new dedicated Postgres with no pgvector> bun test [paths...]
                                   the setup installs pgvector in public there`;
}

// All workers of a run wait for its first template, and that wait can be longer than the limit of one test hook. The load
// of a file has no limit. With no server in the environment, a file that uses no database must start no container.
if (process.env.CORTEX_TEST_PG_URL) await databases();

/**
 * The pool on the database of this module registry. The caller SHALL NOT close this pool: it lives until the process
 * ends.
 */
export async function getTestPool(): Promise<Pool> {
    return (await databases()).own;
}

let _schemaCounter = 0;

export type TestSchema = {
    pool: Pool;
    schemaName: string;
    drop: () => Promise<void>;
};

/**
 * The tables of the Cortex state for one test, in a database of its own. The engine of `setupDbosForTests` does not use
 * this database: refer to {@link withSchemaBesideEngine}. The caller wires the returned `drop` into `afterEach`.
 */
export async function withSchema(testName: string): Promise<TestSchema> {
    const { pool, drop } = await (await databases()).clone(testName);
    return { pool, schemaName: MIGRATED_SCHEMA, drop };
}

/** A new database with no table and no extension. */
export async function newEmptyDatabase(): Promise<TestDatabase> {
    return (await databases()).empty();
}

let _schemaCopy: Promise<string> | undefined;

/** The first caller takes the schema that the clone brings, and each later one gets a copy of it. */
let _clonedSchemaTaken = false;

/**
 * The tables of the Cortex state for one test, in the database of the DBOS engine. Code that writes a row and a workflow
 * in one transaction needs the two in one database.
 */
export async function withSchemaBesideEngine(testName: string): Promise<TestSchema> {
    if (!_clonedSchemaTaken) {
        _clonedSchemaTaken = true;
        return openSchema(MIGRATED_SCHEMA, () => Promise.resolve());
    }
    _schemaCopy ??= (await databases()).withClone(readSchemaCopy).catch((cause: unknown) => {
        // The next schema tries again, thus one lost connection does not fail each later test of the process.
        _schemaCopy = undefined;
        throw cause;
    });
    const copy = await _schemaCopy;
    return newSchema(testName, async (pool) => {
        await pool.query(copy);
    });
}

/** The same as {@link withSchemaBesideEngine}, but the migrations themselves make the tables. */
export function withMigratedSchema(testName: string): Promise<TestSchema> {
    return newSchema(testName, async (pool) => {
        const { initCortexState } = await import("../../state/init.js");
        await initCortexState(pool);
    });
}

async function newSchema(testName: string, makeTables: (pool: Pool) => Promise<void>): Promise<TestSchema> {
    const safeName = testName
        .toLowerCase()
        .split("")
        .map((char) => ((char >= "a" && char <= "z") || (char >= "0" && char <= "9") || char === "_" ? char : "_"))
        .join("")
        .slice(0, 40);
    const schemaName = `t_${safeName}_${randomUUID().slice(0, 8)}_${_schemaCounter++}`;
    await (await getTestPool()).query(`CREATE SCHEMA "${schemaName}"`);
    return openSchema(schemaName, makeTables);
}

async function openSchema(schemaName: string, makeTables: (pool: Pool) => Promise<void>): Promise<TestSchema> {
    const base = await getTestPool();
    // The search_path is a startup parameter, so every connection handed out
    // resolves tables in the test schema before falling back to public (where
    // pgvector lives), with no query to race.
    const pool = new Pool({ ...base.options, password: base.options.password, options: `-c search_path=${schemaName},public` });

    const drop = async (): Promise<void> => {
        await pool.end().catch(() => {
            /* already closed */
        });
        await base.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    };

    try {
        await makeTables(pool);
    } catch (cause) {
        await drop().catch(() => {
            /* the failed setup is the error to report */
        });
        throw cause;
    }

    return { pool, schemaName, drop };
}

/**
 * Make a test schema look like a database from before the versioned migrations:
 * drop the record of the migrator, thus the next `initCortexState` applies the
 * baseline again over the tables as they stand.
 */
export async function forgetMigrations(pool: Pool): Promise<void> {
    await pool.query("DROP TABLE cortex_migration, cortex_migration_lock");
}
