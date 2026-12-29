import { ensureSystemDatabase } from "@dbos-inc/dbos-sdk/internal/system_database";
import { GlobalLogger } from "@dbos-inc/dbos-sdk/internal/telemetry/logs";
import type { Pool } from "pg";

/** Make the tables of the DBOS engine, as its launch does. A launch on a clone of them finds nothing to do. */
export async function makeEngineTables(pool: Pool): Promise<void> {
    await ensureSystemDatabase("", new GlobalLogger(undefined, { logLevel: "error" }), pool);
}
