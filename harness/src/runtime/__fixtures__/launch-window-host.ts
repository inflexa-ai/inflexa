/**
 * A host process for the tests that stop one: it boots the harness against the database of `LAUNCH_WINDOW_DB_URL`.
 * With `LAUNCH_WINDOW_RUN_ID` it reserves that run, prints `reserved`, and launches it at the first byte of stdin.
 * With `LAUNCH_WINDOW_START=fail` no workflow starts. It prints one line for each event, and it runs until a signal.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { okAsync } from "neverthrow";
import { Pool } from "pg";

import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import { createInMemoryCatalog, testRunSetup } from "../../catalog/memory.js";
import { singleCatalog } from "../../catalog/owner.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { insertRun, upsertAnalysis, upsertPlan } from "../../state/index.js";
import type { ExecuteAnalysisInput } from "../../workflows/execute-analysis.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { bootHarness } from "../boot.js";
import { constructionExecuteAnalysisDeps, constructionSandbox, constructionWorkflows, conversationDeps } from "./construction-core.js";

const say = (line: string): void => void process.stdout.write(`${line}\n`);

const url = new URL(process.env.LAUNCH_WINDOW_DB_URL ?? "");
const pool = new Pool({ connectionString: url.href });
const runAuthorizer: RunAuthorizer = {
    ...createLocalRunAuthorizer(),
    revoke: (session, reason) => {
        say(`revoked ${session.runFrame.runId} ${reason}`);
        return okAsync(undefined);
    },
};
const runLauncher =
    process.env.LAUNCH_WINDOW_START === "fail" ? { launch: () => Promise.reject(new Error("the engine refused the start")) } : createDbosRunLauncher({ pool });

const { runtime } = await bootHarness({
    core: {
        mcp: { stdio: "allow" },
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        conversation: { ...conversationDeps(), pool, runAuthorizer, runLauncher },
        workflows: { ...constructionWorkflows(), buildExecuteAnalysis: () => ({ ...constructionExecuteAnalysisDeps(), pool, runAuthorizer }) },
        sandbox: constructionSandbox(),
        catalogs: singleCatalog(createInMemoryCatalog()),
    },
    pool,
    dbos: {
        dbHost: url.hostname,
        dbPort: url.port,
        dbName: url.pathname.slice(1),
        dbUser: decodeURIComponent(url.username),
        dbPassword: decodeURIComponent(url.password),
        dbSslMode: "disable",
        appName: "launch-window",
        applicationVersion: "launch-window-1",
        executorId: "launch-window-host",
    },
    connectionBudget: {},
    logger: createNoopLogger(),
    backgroundSweepMs: 100,
});
say("booted");

const runId = process.env.LAUNCH_WINDOW_RUN_ID;
if (runId !== undefined) {
    const analysisId = "analysis-launch-window";
    const dispatchToken = randomUUID();
    (await upsertAnalysis(pool, analysisId, null))._unsafeUnwrap();
    (await upsertPlan(pool, { planId: "pln-0000000a", analysisId, plan: {} }))._unsafeUnwrap();
    (await insertRun(pool, { runId, analysisId, workflowName: "executeAnalysis", planId: "pln-0000000a", dispatchToken }))._unsafeUnwrap();
    say("reserved");
    await once(process.stdin, "data");
    const input: ExecuteAnalysisInput = {
        analysisId,
        planId: "pln-0000000a",
        planSummary: "launch window",
        threadId: null,
        steps: [],
        planStepById: {},
        agentByStepId: {},
        setup: testRunSetup(),
        runSession: {
            identity: { user: "local", org: "local" },
            scope: { kind: "analysis", analysisId, projectId: "p-1" },
            provenance: { agentId: "test", callPath: ["test"] },
            runFrame: { runId },
            auth: makeLocalAuth(),
        },
        dispatchToken,
    };
    await runLauncher.launch(runtime.workflows.executeAnalysis, { workflowId: runId, dispatchToken }, input);
    say("launched");
}
await new Promise(() => {});
