/**
 * A database of its own for a test that changes rows of the whole database, for example a migration that cancels each
 * workflow of `dbos.workflow_status`. In the shared database of the suite, it would change the rows of each other test.
 */

import type { Pool } from "pg";

import { newEmptyDatabase } from "./postgres.js";
import type { TestDatabase } from "./test-databases.js";

export type OwnDatabase = TestDatabase;

/** A new empty database on the server of the suite, dropped by `drop`. */
export function newDatabase(): Promise<OwnDatabase> {
    return newEmptyDatabase();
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
