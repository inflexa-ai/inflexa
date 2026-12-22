/**
 * A host process for the tests that stop one. It launches the engine on the database of `DB_PG_*` and prints `ready`. At
 * the first byte of stdin it launches the run `LAUNCH_RUN_ID`, prints `launched` when that starts it, and runs until a
 * signal.
 */

import { once } from "node:events";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { Pool } from "pg";

import { noDeadRun } from "../../__tests__/setup/run-launcher.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import { createInMemoryCatalog, TEST_RUN_MODELS, testCatalogServices } from "../../catalog/memory.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { launchDbos } from "../../runtime/dbos.js";
import { launchPlanRun } from "../../tools/execute-analysis.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../../workflows/execute-analysis.js";
import { createDbosRunLauncher } from "../dbos-run-launcher.js";

const { DB_PG_HOST = "", DB_PG_PORT = "", DB_PG_USER = "", DB_PG_PASSWORD = "", DB_PG_NAME = "" } = process.env;
const { LAUNCH_RUN_ID, LAUNCH_ANALYSIS_ID = "", LAUNCH_PLAN_ID = "" } = process.env;
const pool = new Pool({ host: DB_PG_HOST, port: Number(DB_PG_PORT), user: DB_PG_USER, password: DB_PG_PASSWORD, database: DB_PG_NAME });

const run = DBOS.registerWorkflow(
    async (_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> => {
        await DBOS.recv("never", 600);
        throw new Error("no test ends the run");
    },
    { name: "executeAnalysis" },
);
await launchDbos({
    config: {
        dbHost: DB_PG_HOST,
        dbPort: DB_PG_PORT,
        dbName: DB_PG_NAME,
        dbUser: DB_PG_USER,
        dbPassword: DB_PG_PASSWORD,
        dbSslMode: "disable",
        appName: "launch-host",
        applicationVersion: "launch-host-1",
        executorId: "launch-host",
    },
    logger: createNoopLogger(),
});
process.stdout.write("ready\n");

await once(process.stdin, "data");
const launched = await launchPlanRun(
    {
        pool,
        services: testCatalogServices(createInMemoryCatalog()),
        runModels: TEST_RUN_MODELS,
        executeAnalysisWorkflow: run,
        runAuthorizer: createLocalRunAuthorizer(),
        runLauncher: createDbosRunLauncher({ pool }),
        endDeadRun: noDeadRun,
    },
    {
        session: {
            identity: { user: "local", org: "local" },
            scope: { kind: "analysis", analysisId: LAUNCH_ANALYSIS_ID, projectId: "p1" },
            provenance: { agentId: "test", callPath: ["test"] },
            auth: makeLocalAuth(),
        },
        planId: LAUNCH_PLAN_ID,
        runId: LAUNCH_RUN_ID,
    },
);
if (launched._unsafeUnwrap().started) process.stdout.write("launched\n");
await new Promise(() => {});
