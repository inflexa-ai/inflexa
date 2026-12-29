/**
 * The databases of one run of `bun test`, on the server of `postgres.ts`.
 *
 * The first test file that needs a database makes the template of the run: pgvector in `public`, the tables of the
 * Cortex state in the schema {@link MIGRATED_SCHEMA}, and the tables of DBOS. Each module registry clones the template
 * for its test file, thus the files that run at the same time under `--parallel` share no table and no engine.
 * `withSchema` clones it for each test.
 *
 * Nothing removes the databases of a run at its end, because Bun runs no hook after a `--bail` or a kill. The next run
 * on the same server removes them.
 */

import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

import { Pool, type PoolConfig } from "pg";

import { presentFirst } from "../../lib/present.js";

/** The schema of the template that holds the tables of the Cortex state. */
export const MIGRATED_SCHEMA = "cortex_test";

export const PREFIX = "cortex_test_";
/** Serializes the work on the templates and the removal of the databases of earlier runs. */
const TEMPLATES_LOCK = 7_264_001;
/** The first key of the lock that each registry of a run holds. The second key names the run. */
export const RUN_LOCK = 7_264_002;
const LONGEST_DATABASE_NAME = 63;

export type TestDatabases = {
    /** A pool on the database of this registry. It lives until the process ends. */
    readonly own: Pool;
    /** Run `fn` with a new clone of the template, and remove the clone. */
    readonly withClone: <T>(fn: (pool: Pool) => Promise<T>) => Promise<T>;
    readonly clone: (label: string) => Promise<TestDatabase>;
    readonly empty: () => Promise<TestDatabase>;
};

export type TestDatabase = { readonly pool: Pool; readonly drop: () => Promise<void> };

/** The options of a pool on the database `name` of the server of `options`. */
export function onDatabase(options: PoolConfig, name: string, settings?: string): PoolConfig {
    const { connectionString, host, port, user, password } = options;
    if (connectionString === undefined) return { host, port, user, password, database: name, options: settings };
    const url = new URL(connectionString);
    url.pathname = `/${name}`;
    return { connectionString: url.toString(), options: settings };
}

/**
 * The name of this run of `bun test`. The workers of `--parallel` have one parent, and the start time tells two runs
 * apart that got the same process id.
 */
function runName(): string {
    const pid = process.env.BUN_TEST_WORKER_ID === undefined ? process.pid : process.ppid;
    const { stdout } = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)]);
    return createHash("sha256").update(`${hostname()} ${pid} ${stdout.toString()}`).digest("hex").slice(0, 10);
}

export const lockKeyOf = (run: string): number => parseInt(run.slice(0, 7), 16);

function databaseName(run: string, label: string): string {
    const safe = label
        .toLowerCase()
        .split("")
        .map((char) => ((char >= "a" && char <= "z") || (char >= "0" && char <= "9") ? char : "_"))
        .join("");
    return `${PREFIX}${run}_${safe}`.slice(0, LONGEST_DATABASE_NAME);
}

/** Remove the databases of each run that holds its lock no more. */
export async function removeEarlierRuns(server: Pool, current: string): Promise<void> {
    const { rows } = await server.query<{ name: string }>("SELECT datname AS name FROM pg_database WHERE starts_with(datname, $1)", [PREFIX]);
    const byRun = new Map<string, string[]>();
    for (const { name } of rows) {
        const run = name.slice(PREFIX.length).split("_")[0] ?? "";
        byRun.set(run, [...(byRun.get(run) ?? []), name]);
    }
    const client = await server.connect();
    try {
        for (const [run, databases] of byRun) {
            if (run === current) continue;
            const { rows: locks } = await client.query<{ free: boolean }>("SELECT pg_try_advisory_lock($1, $2) AS free", [RUN_LOCK, lockKeyOf(run)]);
            if (locks[0]?.free !== true) continue;
            for (const name of databases) await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
            await client.query("SELECT pg_advisory_unlock($1, $2)", [RUN_LOCK, lockKeyOf(run)]);
        }
    } finally {
        client.release();
    }
}

/** `FILE_COPY` waits for two checkpoints, which are cheap only on a server that does not wait for the disk. */
async function cloneStrategy(server: Pool): Promise<string> {
    const { rows } = await server.query<{ fsync: string }>("SELECT current_setting('fsync') AS fsync");
    return presentFirst(rows, "the fsync setting").fsync === "off" ? "FILE_COPY" : "WAL_LOG";
}

/** Resolves when no session is left on the database: the server closes the backend of an ended client a little later. */
async function sessionsGone(server: Pool, name: string): Promise<void> {
    for (let look = 0; look < 1_000; look++) {
        const { rowCount } = await server.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name]);
        if (rowCount === 0) return;
        await sleep(5);
    }
}

export async function openTestDatabases(server: Pool, fillTemplate: (pool: Pool) => Promise<void>): Promise<TestDatabases> {
    const run = runName();
    // The registry holds this session to its end, thus another run does not remove its databases.
    const session = await server.connect();
    session.on("error", () => {
        /* the server stops at the end of the run */
    });
    await session.query("SELECT pg_advisory_lock_shared($1, $2)", [RUN_LOCK, lockKeyOf(run)]);
    const strategy = await cloneStrategy(server);
    const template = databaseName(run, "template");

    const templateExists = async (): Promise<boolean> => (await server.query("SELECT 1 FROM pg_database WHERE datname = $1", [template])).rowCount === 1;
    if (!(await templateExists())) {
        await session.query("SELECT pg_advisory_lock($1)", [TEMPLATES_LOCK]);
        try {
            if (!(await templateExists())) {
                await removeEarlierRuns(server, run);
                // The name comes last, thus a run never clones a template that a killed process left half made.
                const unfinished = databaseName(run, "unfinished");
                await server.query(`DROP DATABASE IF EXISTS "${unfinished}" WITH (FORCE)`);
                await server.query(`CREATE DATABASE "${unfinished}"`);
                const pool = new Pool(onDatabase(server.options, unfinished, `-c search_path=${MIGRATED_SCHEMA},public`));
                try {
                    await fillTemplate(pool);
                } finally {
                    await pool.end();
                    await sessionsGone(server, unfinished);
                }
                await server.query(`ALTER DATABASE "${unfinished}" RENAME TO "${template}"`);
            }
        } finally {
            await session.query("SELECT pg_advisory_unlock($1)", [TEMPLATES_LOCK]);
        }
    }

    const open = (name: string, settings?: string): TestDatabase => {
        const pool = new Pool(onDatabase(server.options, name, settings));
        return {
            pool,
            drop: async () => {
                await pool.end().catch(() => {
                    /* already closed */
                });
                // A forced drop kills the backend under a client that still reads it, and the client throws between two tests.
                await sessionsGone(server, name);
                await server.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
            },
        };
    };
    const cloneTo = (name: string): Promise<unknown> => server.query(`CREATE DATABASE "${name}" TEMPLATE "${template}" STRATEGY ${strategy}`);
    const newName = (label: string): string => databaseName(run, `${randomUUID().slice(0, 8)}_${label}`);
    const clone = async (label: string): Promise<TestDatabase> => {
        const name = newName(label);
        await cloneTo(name);
        return open(name, `-c search_path=${MIGRATED_SCHEMA},public`);
    };

    // One name for each worker, thus the database of a file goes when the worker takes its next file.
    const own = databaseName(run, `w${process.env.BUN_TEST_WORKER_ID ?? 0}`);
    await server.query(`DROP DATABASE IF EXISTS "${own}" WITH (FORCE)`);
    await cloneTo(own);

    return {
        own: open(own).pool,
        clone,
        withClone: async (fn) => {
            const { pool, drop } = await clone("read");
            try {
                return await fn(pool);
            } finally {
                await drop();
            }
        },
        empty: async () => {
            const name = newName("own");
            await server.query(`CREATE DATABASE "${name}"`);
            return open(name);
        },
    };
}
