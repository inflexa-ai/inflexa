import { singleCatalog } from "../../catalog/owner.js";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { startHostProcess, type HostProcess } from "../../__tests__/setup/host-process.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { getTestPool } from "../../__tests__/setup/postgres.js";
import { Pool } from "pg";

import { createInMemoryCatalog } from "../../catalog/memory.js";
import { conversationDeps, constructionSandbox, constructionWorkflows } from "../__fixtures__/construction-core.js";
import { bootHarness, type BootHarnessDeps } from "../boot.js";

import type { Querier } from "../../state/db.js";
import { initCortexState } from "../../state/init.js";
import { insertProvEvents } from "../../state/prov-events.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";

/** A pool that fails loudly if boot reaches it. The driver object carries `options`; nothing dials the server. */
function explodingPool(onUse: () => void): Querier & Pick<Pool, "connect" | "end" | "options"> {
    const trap = () => {
        onUse();
        throw new Error("exploding pool: boot reached the pool");
    };
    return Object.assign(new Pool(), { query: trap, connect: trap, end: async () => {} });
}

function bootDeps(overrides: Partial<BootHarnessDeps>): BootHarnessDeps {
    return {
        core: {
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: conversationDeps(),
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        },
        pool: explodingPool(() => {}),
        dbos: {
            dbHost: "",
            dbPort: "",
            dbName: "",
            dbUser: "",
            dbPassword: "",
            dbSslMode: "disable",
            appName: "boot-test",
            executorId: "boot-test",
        },
        connectionBudget: {},
        logger: silentLogger,
        ...overrides,
    };
}

describe("bootHarness", () => {
    it("reaches the pool first, before the beforeLaunch hook", async () => {
        let poolUsed = false;
        let beforeLaunchRan = false;

        await expect(
            bootHarness(
                bootDeps({
                    pool: explodingPool(() => {
                        poolUsed = true;
                    }),
                    beforeLaunch: () => {
                        beforeLaunchRan = true;
                    },
                }),
            ),
        ).rejects.toThrow("boot reached the pool");

        expect(poolUsed).toBe(true);
        expect(beforeLaunchRan).toBe(false);
    });

    it("refuses a pool on a different database than DBOS before it migrates that database", async () => {
        const base = await getTestPool();
        const { host, port, user, password, database } = poolConnectionEnv(base);
        const other = await newDatabase();
        try {
            const dbos = { ...bootDeps({}).dbos, dbHost: host, dbPort: port, dbName: database, dbUser: user, dbPassword: password };
            await expect(bootHarness(bootDeps({ pool: other.pool, dbos }))).rejects.toThrow(
                "The pool of the harness must connect to the system database of DBOS.",
            );

            const { rows } = await other.pool.query("SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'");
            expect(rows).toEqual([]);
        } finally {
            await other.drop();
        }
    });

    it("runs injected telemetry init before it throws at the pool", async () => {
        let telemetryInited = false;

        await expect(
            bootHarness(
                bootDeps({
                    initTelemetry: () => {
                        telemetryInited = true;
                    },
                }),
            ),
        ).rejects.toThrow("boot reached the pool");

        expect(telemetryInited).toBe(true);
    });

    describe("with a host process on a database of its own", () => {
        const HOST = fileURLToPath(new URL("../__fixtures__/prov-log-host.ts", import.meta.url));
        const analysisId = "aaaaaaaa-0000-4000-8000-000000000001";
        const TIMEOUT_MS = 60_000;
        let db: OwnDatabase;
        let host: HostProcess | undefined;

        beforeEach(async () => {
            db = await newDatabase();
            await initCortexState(db.pool);
            (await insertProvEvents(db.pool, [{ analysisId, eventId: "early", scope: "analysis", delta: "{}", gap: null }]))._unsafeUnwrap();
        }, TIMEOUT_MS);
        afterEach(async () => {
            await host?.kill();
            await db.drop();
        }, TIMEOUT_MS);

        const waiting = async (): Promise<unknown[]> => {
            const { rows } = await db.pool.query<{ event_id: string }>("SELECT event_id FROM cortex_prov_events WHERE appended_at IS NULL ORDER BY seq");
            return rows.map(({ event_id }) => event_id);
        };

        it(
            "sends the facts of an earlier process after the boot, and the last facts before the pool ends",
            async () => {
                host = startHostProcess(HOST, db.pool, { PROV_ANALYSIS_ID: analysisId });
                await host.said("booted");
                await host.said("appended 1");
                host.go();
                await host.said("stopped");
                await host.said("appended 2");
                expect(await waiting()).toEqual([]);
            },
            TIMEOUT_MS,
        );
    });
});
