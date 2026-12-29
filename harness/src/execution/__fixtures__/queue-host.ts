/**
 * A server of the tests of the limits of a queue. It launches the engine on the database of `DB_PG_*`, prints `ready`, and
 * runs until a signal. At a byte of stdin it launches a workflow for each partition key of `QUEUE_PARTITIONS`, in the
 * queue `QUEUE_NAME`, and prints `launched`. A workflow holds its place, because nothing ends it.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";
import { Pool } from "pg";

import { createNoopLogger } from "../../lib/console-logger.js";
import { launchDbos } from "../../runtime/dbos.js";
import { createDbosRunLauncher } from "../dbos-run-launcher.js";

const { DB_PG_HOST = "", DB_PG_PORT = "", DB_PG_USER = "", DB_PG_PASSWORD = "", DB_PG_NAME = "" } = process.env;
const { QUEUE_NAME = "", QUEUE_LIMIT = "", QUEUE_PARTITIONS = "", QUEUE_SERVER = "" } = process.env;
const pool = new Pool({ host: DB_PG_HOST, port: Number(DB_PG_PORT), user: DB_PG_USER, password: DB_PG_PASSWORD, database: DB_PG_NAME });

const hold = DBOS.registerWorkflow(
    async (_input: string): Promise<void> => {
        await DBOS.recv("never", 600);
    },
    { name: "hold" },
);
await launchDbos({
    config: {
        dbHost: DB_PG_HOST,
        dbPort: DB_PG_PORT,
        dbName: DB_PG_NAME,
        dbUser: DB_PG_USER,
        dbPassword: DB_PG_PASSWORD,
        dbSslMode: "disable",
        appName: "queue-host",
        applicationVersion: "queue-host-1",
        executorId: QUEUE_SERVER,
    },
    logger: createNoopLogger(),
});
process.stdout.write("ready\n");

await once(process.stdin, "data");
const launcher = createDbosRunLauncher({ pool });
const queue = { name: QUEUE_NAME, workerConcurrency: Number(QUEUE_LIMIT) };
for (const partitionKey of QUEUE_PARTITIONS.split(",")) {
    const id = randomUUID();
    (await launcher.launchWith(hold, { workflowId: id, place: { queue, partitionKey } }, () => okAsync(id)))._unsafeUnwrap();
}
process.stdout.write("launched\n");
await new Promise(() => {});
