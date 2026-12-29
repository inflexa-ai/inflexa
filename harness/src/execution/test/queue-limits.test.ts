/** The limits of a queue over two servers, with real host processes. */

import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, expect, it } from "bun:test";

import { startHostProcess, until, type HostProcess } from "../../__tests__/setup/host-process.js";
import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";

const HOST = fileURLToPath(new URL("../__fixtures__/queue-host.ts", import.meta.url));
const TIMEOUT_MS = 60_000;

let db: OwnDatabase;
const hosts: HostProcess[] = [];

beforeEach(async () => {
    db = await newDatabase();
}, TIMEOUT_MS);

afterEach(async () => {
    for (const host of hosts.splice(0)) await host.kill();
    await db.drop();
}, TIMEOUT_MS);

function startServer(name: string, limit: number, partitions: readonly string[]): HostProcess {
    const env = { QUEUE_NAME: "limited", QUEUE_LIMIT: String(limit), QUEUE_PARTITIONS: partitions.join(","), QUEUE_SERVER: name };
    const host = startHostProcess(HOST, db.pool, env);
    hosts.push(host);
    return host;
}

/** The partitions of the workflows that run on each server. */
async function running(): Promise<Record<string, string[]>> {
    const { rows } = await db.pool.query<{ server: string; partitions: string[] }>(
        `SELECT executor_id AS server, array_agg(queue_partition_key ORDER BY queue_partition_key) AS partitions
         FROM dbos.workflow_status WHERE queue_name = 'limited' AND status = 'PENDING' GROUP BY executor_id`,
    );
    return Object.fromEntries(rows.map(({ server, partitions }) => [server, partitions]));
}

it(
    "runs on each server one workflow of a partition at a time, and no more than the limit of the server",
    async () => {
        // One after the other, because the first one makes the tables of the engine.
        const first = startServer("s1", 2, ["a", "a", "a", "a", "a"]);
        await first.said("ready");
        const second = startServer("s2", 2, ["b", "c", "d", "e"]);
        await second.said("ready");

        first.go();
        await first.said("launched");
        await until("one workflow of `a` on each server", async () => Object.keys(await running()).length === 2);
        // Each server polls its queues each second, thus a place that is free fills in this time.
        await sleep(3_000);
        expect(await running()).toEqual({ s1: ["a"], s2: ["a"] });

        second.go();
        await second.said("launched");
        await until("two workflows on each server", async () => Object.values(await running()).flat().length === 4);
        await sleep(3_000);
        const now = await running();
        for (const partitions of [now.s1, now.s2]) {
            expect(partitions).toHaveLength(2);
            expect(new Set(partitions).size).toBe(2);
            expect(partitions).toContain("a");
        }
    },
    TIMEOUT_MS,
);
