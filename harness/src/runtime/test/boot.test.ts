import { singleCatalog } from "../../catalog/owner.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { startHostProcess, until, type HostProcess } from "../../__tests__/setup/host-process.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { getTestPool } from "../../__tests__/setup/postgres.js";
import { Pool } from "pg";

import { createInMemoryCatalog } from "../../catalog/memory.js";
import { conversationDeps, constructionSandbox, constructionWorkflows } from "../__fixtures__/construction-core.js";
import { bootHarness, type BootHarnessDeps } from "../boot.js";

import { tryMutation, withTransaction } from "../../lib/db-result.js";
import { initCortexState } from "../../state/init.js";
import { upsertAnalysis, upsertPlan } from "../../state/index.js";
import { insertProvEvents } from "../../state/prov-events.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { QUIET_LOOK } from "../../tasks/__fixtures__/look-ports.js";

/** A pool that fails loudly if boot reaches it. The driver object carries `options`; nothing dials the server. */
function explodingPool(onUse: () => void): BootHarnessDeps["pool"] {
    const trap = () => {
        onUse();
        throw new Error("exploding pool: boot reached the pool");
    };
    return Object.assign(new Pool(), { query: trap, connect: trap, end: async () => {} });
}

function bootDeps(overrides: Partial<BootHarnessDeps>): BootHarnessDeps {
    return {
        core: {
            ...QUIET_LOOK,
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

/** The configuration of a DBOS on the database of the test, thus a pool on another database stops the boot. */
async function dbosOfTheTest(): Promise<BootHarnessDeps["dbos"]> {
    const { host, port, user, password, database } = poolConnectionEnv(await getTestPool());
    return { ...bootDeps({}).dbos, dbHost: host, dbPort: port, dbName: database, dbUser: user, dbPassword: password };
}
const OTHER_DATABASE = "The pool of the harness must connect to the system database of DBOS.";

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
        const other = await newDatabase();
        try {
            await expect(bootHarness(bootDeps({ pool: other.pool, dbos: await dbosOfTheTest() }))).rejects.toThrow(OTHER_DATABASE);

            const { rows } = await other.pool.query("SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'");
            expect(rows).toEqual([]);
        } finally {
            await other.drop();
        }
    });

    it("The server ends a session in use of a pool of the host: the act fails, and the process goes on", async () => {
        const own = await newDatabase();
        const { host, port, user, password, database } = poolConnectionEnv(own.pool);
        const pool = new Pool({ host, port: Number(port), user, password, database, max: 1 });
        try {
            const { rows } = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            await expect(bootHarness(bootDeps({ pool, dbos: await dbosOfTheTest() }))).rejects.toThrow(OTHER_DATABASE);

            const act = withTransaction(pool, "act", (client) => tryMutation("act.wait", () => client.query("SELECT pg_sleep(60)")));
            await until("the statement of the act", async () => {
                const { rowCount } = await own.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND query LIKE '%pg_sleep(60)%'", [rows[0]?.pid]);
                return rowCount === 1;
            });
            await own.pool.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid]);
            expect((await act)._unsafeUnwrapErr()).toMatchObject({ op: "act.wait", cause: { code: "57P01" } });
        } finally {
            await pool.end();
            await own.drop();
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
        const runId = "11111111-0000-4000-8000-000000000001";
        const planId = "pln-0000000a";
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

        const keepPlan = async (): Promise<void> => {
            const step = {
                id: "qc",
                name: "qc",
                track: "T1",
                step_type: "analysis",
                question: "do it",
                acceptance_criteria: ["completes"],
                depends_on: [],
                agent: "analyst",
                maxSteps: 10,
            };
            const plan = { title: "Plan", analytical_narrative: "n", created_at: "2026-01-01T00:00:00Z", steps: [step] };
            (await upsertAnalysis(db.pool, analysisId))._unsafeUnwrap();
            (await upsertPlan(db.pool, { planId, analysisId, plan }))._unsafeUnwrap();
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

        it.each([
            ["start", "/started", 1],
            // More refusals than one try of the status write.
            ["end", "/end:body", 3],
        ])(
            "continues a run that the stop found while it waited for the store at its %s, and the log gets one start and one end (scenario: The harness stops while the store is away)",
            async (_place, refusedFact, refusals) => {
                await keepPlan();
                const statusOfWorkflow = async (): Promise<unknown> => {
                    const { rows } = await db.pool.query<{ status: string }>("SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1", [runId]);
                    return rows[0]?.status;
                };

                host = startHostProcess(HOST, db.pool, {
                    PROV_ANALYSIS_ID: analysisId,
                    PROV_PLAN_ID: planId,
                    PROV_RUN_ID: runId,
                    PROV_REFUSED_FACT: refusedFact,
                });
                await host.said(`refused ${String(refusals)}`);
                host.go();
                await host.said("stopped");
                expect(await statusOfWorkflow()).toBe("PENDING");
                await host.kill();
                const first = host.lines();

                const second = startHostProcess(HOST, db.pool, { PROV_ANALYSIS_ID: analysisId });
                host = second;
                await second.said(`entry run:${runId}/end:body`);
                await until("the end of the workflow", async () => (await statusOfWorkflow()) !== "PENDING");
                second.go();
                await second.said("stopped");

                const ofRun = [...first, ...second.lines()].filter((line) => line.startsWith(`entry run:${runId}/`) && !line.includes("/step:"));
                expect(ofRun).toEqual([`entry run:${runId}/started`, `entry run:${runId}/end:body`]);
            },
            TIMEOUT_MS,
        );

        it(
            "continues a step that the stop found while it waited for the store (scenario: The harness stops before the facts of a step are kept)",
            async () => {
                await keepPlan();
                const workspace = await mkdtemp(join(tmpdir(), "prov-log-host-"));
                try {
                    await mkdir(join(workspace, "runs", runId, "qc"), { recursive: true });
                    const env = { PROV_ANALYSIS_ID: analysisId, PROV_WORKSPACE: workspace };
                    host = startHostProcess(HOST, db.pool, { ...env, PROV_PLAN_ID: planId, PROV_RUN_ID: runId, PROV_REFUSED_FACT: "/file:" });
                    await host.said("refused 1");
                    host.go();
                    await host.said("stopped");
                    const { rows } = await db.pool.query("SELECT status FROM cortex_step_executions WHERE run_id = $1 AND step_id = 'qc'", [runId]);
                    expect(rows).toEqual([{ status: "running" }]);
                    await host.kill();
                    const first = host.lines();

                    const second = startHostProcess(HOST, db.pool, env);
                    host = second;
                    const isOfFile = (line: string): boolean => line.startsWith(`entry run:${runId}/step:`) && line.includes("/file:");
                    // The file of the agent, and the summary of the step.
                    await until("the files of the step", () => second.lines().filter(isOfFile).length === 2);
                    expect(first.filter(isOfFile)).toEqual([]);
                } finally {
                    await rm(workspace, { recursive: true, force: true });
                }
            },
            TIMEOUT_MS,
        );
    });
});
