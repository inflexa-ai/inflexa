/**
 * A database of its own for a test that changes rows of the whole database, for example a migration that cancels each
 * workflow of `dbos.workflow_status`. In the shared database of the suite, it would change the rows of each other test.
 */

import { Pool, type PoolConfig } from "pg";

import { getTestPool } from "./postgres.js";

export type OwnDatabase = { readonly pool: Pool; readonly drop: () => Promise<void> };

/** A new database on the server of the suite, dropped by `drop`. */
export async function newDatabase(): Promise<OwnDatabase> {
    const base = await getTestPool();
    const name = `t_own_${crypto.randomUUID()}`;
    await base.query(`CREATE DATABASE "${name}"`);
    const options: PoolConfig = base.options;
    const url = options.connectionString === undefined ? undefined : new URL(options.connectionString);
    if (url !== undefined) url.pathname = `/${name}`;
    const pool = new Pool(
        url === undefined
            ? { host: options.host, port: options.port, user: options.user, password: options.password, database: name }
            : { connectionString: url.toString() },
    );
    return {
        pool,
        drop: async () => {
            await pool.end();
            // The server closes the backend of an ended client a little after the end. A forced drop before that kills
            // the backend under a client that still reads it, and the client throws between two tests.
            for (let wait = 0; wait < 200; wait++) {
                const { rows } = await base.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [name]);
                if ((rows[0]?.n ?? 0) === 0) break;
                await Bun.sleep(25);
            }
            await base.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        },
    };
}

/** The table of the DBOS engine, with the columns that a migration of the state reads and writes. */
export async function makeWorkflowTable(pool: Pool): Promise<void> {
    await pool.query(`CREATE SCHEMA dbos;
        CREATE TABLE dbos.workflow_status (
            workflow_uuid TEXT PRIMARY KEY,
            status TEXT,
            name TEXT,
            object_name TEXT,
            object_id TEXT,
            deduplication_id TEXT,
            parent_workflow_id TEXT,
            updated_at BIGINT NOT NULL DEFAULT 0,
            completed_at BIGINT
        )`);
}

/** The status of each workflow, by its id. */
export async function workflowStatuses(pool: Pool): Promise<Record<string, string>> {
    const { rows } = await pool.query<{ workflow_uuid: string; status: string }>("SELECT workflow_uuid, status FROM dbos.workflow_status");
    return Object.fromEntries(rows.map((row) => [row.workflow_uuid, row.status]));
}
