// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the testcontainers wait matches the Postgres readiness line of the server log
const POSTGRES_READY_LOG = /database system is ready to accept connections/;

/** The Postgres container that `postgres.ts` starts when `CORTEX_TEST_PG_URL` names no server. */

import { setTimeout as sleep } from "node:timers/promises";

import { Pool } from "pg";
import { GenericContainer, Wait } from "testcontainers";

import { assertContainerWillBeReaped } from "./require-reaper.js";
import { removeAtProcessEnd } from "./test-container.js";

const PG_IMAGE = "pgvector/pgvector:pg18";
const PG_USER = "cortex";
const PG_PASSWORD = "cortex";
const PG_DB = "cortex";

class PostgresContainer extends GenericContainer {
    // Testcontainers calls this before the start, thus a container whose start fails goes too.
    protected override containerCreated(containerId: string): Promise<void> {
        removeAtProcessEnd(containerId);
        return Promise.resolve();
    }
}

export async function startPostgresContainer(): Promise<Pool> {
    // Only the fallback creates a container, so only the fallback has to prove
    // that a reaper is up. Throws with both safe routes named otherwise.
    await assertContainerWillBeReaped();

    // The default port-probe wait strategy hangs under Bun when run against
    // the postgres image (the port opens during the initdb bootstrap before
    // the final server is up). Use the log-message strategy with count=2 —
    // the official postgres images print "ready to accept connections" once
    // for the bootstrap server and once for the final server.
    const container = await new PostgresContainer(PG_IMAGE)
        .withEnvironment({
            POSTGRES_USER: PG_USER,
            POSTGRES_PASSWORD: PG_PASSWORD,
            POSTGRES_DB: PG_DB,
        })
        .withExposedPorts(5432)
        .withCommand(["postgres", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"])
        // Each test clones a database, which copies files. In the memory it waits for no disk.
        .withTmpFs({ "/var/lib/postgresql": "rw" })
        .withWaitStrategy(Wait.forLogMessage(POSTGRES_READY_LOG, 2))
        .withStartupTimeout(60_000)
        .start();

    const pool = new Pool({
        host: container.getHost(),
        port: container.getMappedPort(5432),
        user: PG_USER,
        password: PG_PASSWORD,
        database: PG_DB,
    });

    // Crude readiness loop — the container's postgres process accepts
    // connections before it's actually ready for queries, and testcontainers'
    // default log wait can be flaky across pg versions.
    const deadline = Date.now() + 30_000;
    for (;;) {
        try {
            await pool.query("SELECT 1");
            break;
        } catch (err) {
            if (Date.now() > deadline) throw err;
            await sleep(200);
        }
    }

    return pool;
}
