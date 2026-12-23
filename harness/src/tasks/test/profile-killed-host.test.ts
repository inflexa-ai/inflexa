/** A host that gets SIGKILL directly after the commit of the start of a profile (index-root-data-profile spec), with real host processes. */

import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, expect, it } from "bun:test";

import { startHostProcess, until, type HostProcess } from "../../__tests__/setup/host-process.js";
import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { initCortexState, readIndexRootProfiles } from "../../state/index.js";

const HOST = fileURLToPath(new URL("../__fixtures__/profile-host.ts", import.meta.url));
const TIMEOUT_MS = 60_000;
const INDEX_ROOT_ID = "killed-host";

let db: OwnDatabase;
const hosts: HostProcess[] = [];

beforeEach(async () => {
    db = await newDatabase();
    await initCortexState(db.pool);
}, TIMEOUT_MS);

afterEach(async () => {
    for (const host of hosts.splice(0)) await host.kill();
    await db.drop();
}, TIMEOUT_MS);

function startHost(): HostProcess {
    const host = startHostProcess(HOST, db.pool, { PROFILE_INDEX_ROOT_ID: INDEX_ROOT_ID });
    hosts.push(host);
    return host;
}

it(
    "runs the profile to its end in the next host, with no repair and no second trigger",
    async () => {
        const killed = startHost();
        await killed.said("ready");
        killed.go();
        await killed.said("started");
        await killed.kill();

        startHost();
        const statusOf = async (): Promise<string | undefined> => (await readIndexRootProfiles(db.pool, [INDEX_ROOT_ID]))._unsafeUnwrap()[0]?.status;
        await until("the end of the profile", async () => (await statusOf()) === "completed");

        const { rows } = await db.pool.query("SELECT status FROM dbos.workflow_status WHERE name = 'index-root-profile'");
        expect(rows.length).toBe(1);
    },
    TIMEOUT_MS,
);
