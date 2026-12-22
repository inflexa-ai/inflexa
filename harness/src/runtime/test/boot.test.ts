import { singleCatalog } from "../../catalog/owner.js";
import { describe, expect, it } from "bun:test";
import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { newDatabase } from "../../__tests__/setup/own-database.js";
import { getTestPool } from "../../__tests__/setup/postgres.js";
import { Pool } from "pg";

import { createInMemoryCatalog } from "../../catalog/memory.js";
import { conversationDeps, constructionSandbox, constructionWorkflows } from "../__fixtures__/construction-core.js";
import { bootHarness, type BootHarnessDeps } from "../boot.js";

import type { Querier } from "../../state/db.js";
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
});
