/** The launch of a run in one transaction (run-launch spec), over the real engine and a real Postgres. */

import { randomUUID } from "node:crypto";

import { beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, type ResultAsync } from "neverthrow";
import { Pool } from "pg";

import { setupDbosForTests, waitForTerminal, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import type { DbError } from "../../lib/db-result.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { upsertPlan } from "../../state/plans.js";
import { insertRun } from "../../state/runs.js";
import { createDbosRunLauncher, RUN_QUEUE } from "../dbos-run-launcher.js";
import type { RunLauncher } from "../run-launcher.js";

// An engine that an earlier test file launched refuses a registration. A plain shutdown keeps the workflows that are
// registered, and `beforeAll` launches the engine again.
if (DBOS.isInitialized()) await DBOS.shutdown();

type Input = { readonly runId: string };

let rig: DbosTestRig;
let launcher: RunLauncher;
/** What the body of each run found at its start. */
const started = new Map<string, { rowExists: boolean; parent: string | undefined; atMs: number }>();

const run = DBOS.registerWorkflow(
    async ({ runId }: Input): Promise<void> => {
        await DBOS.runStep(
            async () => {
                const { rowCount } = await rig.pool.query("SELECT 1 FROM cortex_runs WHERE run_id = $1", [runId]);
                const status = await DBOS.getWorkflowStatus(runId);
                started.set(runId, { rowExists: rowCount === 1, parent: status?.parentWorkflowID ?? undefined, atMs: Date.now() });
            },
            { name: "look" },
        );
    },
    { name: "launch-with-rows-run" },
);

const launchFrom = DBOS.registerWorkflow(
    (input: Input & { readonly planId: string }) => DBOS.runStep(async () => (await launch(input.planId, input.runId))._unsafeUnwrap(), { name: "tool-call" }),
    { name: "launch-with-rows-caller" },
);

let plans = 0;
async function newPlan(): Promise<string> {
    const planId = `pln-${(plans++).toString(16).padStart(8, "0")}`;
    const plan = { analytical_narrative: "n", created_at: "2026-01-01T00:00:00Z", steps: [] };
    (await upsertPlan(rig.pool, { planId, analysisId: "a1", plan }))._unsafeUnwrap();
    return planId;
}

function launch(planId: string, runId: string): ResultAsync<void, DbError> {
    return launcher.launchWith(run, { workflowId: runId }, (client) =>
        insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => ({ runId })),
    );
}

async function stored(runIds: readonly string[]): Promise<{ runs: number; workflows: number }> {
    const runs = await rig.pool.query("SELECT 1 FROM cortex_runs WHERE run_id = ANY($1)", [runIds]);
    const workflows = await rig.pool.query("SELECT 1 FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)", [runIds]);
    return { runs: runs.rows.length, workflows: workflows.rows.length };
}

beforeAll(async () => {
    rig = await setupDbosForTests("launch-with-rows");
    if (!DBOS.isInitialized()) await DBOS.launch();
    launcher = createDbosRunLauncher({ pool: rig.pool });
    (await upsertAnalysis(rig.pool, "a1", null))._unsafeUnwrap();
});

describe("RunLauncher.launchWith", () => {
    it("commits the row and the workflow together, and the body finds its row", async () => {
        const runId = randomUUID();
        (await launch(await newPlan(), runId))._unsafeUnwrap();

        expect(await stored([runId])).toEqual({ runs: 1, workflows: 1 });
        expect((await waitForTerminal(runId))?.status).toBe("SUCCESS");
        expect(started.get(runId)?.rowExists).toBe(true);
    });

    it("leaves no row and no workflow when the rows are refused", async () => {
        const planId = await newPlan();
        const runId = randomUUID();
        const refused = await launcher.launchWith(run, { workflowId: runId }, (client) =>
            insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).andThen(() => errAsync("refused" as const)),
        );

        expect(refused._unsafeUnwrapErr()).toBe("refused");
        expect(await stored([runId])).toEqual({ runs: 0, workflows: 0 });
    });

    it("leaves no row when the enqueue is refused", async () => {
        const runId = randomUUID();
        // DBOS refuses an id that a workflow of a different name holds.
        await (await DBOS.startWorkflow(launchFrom, { workflowID: runId })({ planId: await newPlan(), runId: randomUUID() })).getResult();

        const refused = await launch(await newPlan(), runId);

        expect(refused._unsafeUnwrapErr()).toMatchObject({ op: "runLauncher.enqueue" });
        expect(await stored([runId])).toEqual({ runs: 0, workflows: 1 });
    });

    it("leaves no row when a workflow of the same run id exists, because it has the input of a different launch", async () => {
        const runId = randomUUID();
        (await launch(await newPlan(), runId))._unsafeUnwrap();
        await waitForTerminal(runId);
        await rig.pool.query("DELETE FROM cortex_runs WHERE run_id = $1", [runId]);

        expect((await launch(await newPlan(), runId))._unsafeUnwrapErr()).toMatchObject({ op: "runLauncher.enqueue" });
        expect(await stored([runId])).toEqual({ runs: 0, workflows: 1 });
    });

    it("keeps the limits that an operator gave the queue", async () => {
        const queue = await DBOS.registerQueue(RUN_QUEUE, { globalConcurrency: 50 });
        try {
            const other = createDbosRunLauncher({ pool: rig.pool });
            const [planId, runId] = [await newPlan(), randomUUID()];
            const launched = await other.launchWith(run, { workflowId: runId }, (client) =>
                insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => ({ runId })),
            );
            launched._unsafeUnwrap();
            expect(await queue.getGlobalConcurrency()).toBe(50);
        } finally {
            await queue.setGlobalConcurrency(undefined);
        }
    });

    it("starts one run when 8 callers launch one plan at the same time", async () => {
        const planId = await newPlan();
        const runIds = Array.from({ length: 8 }, () => randomUUID());

        const outcomes = await Promise.all(runIds.map((runId) => launch(planId, runId)));

        expect(outcomes.filter((outcome) => outcome.isOk())).toHaveLength(1);
        for (const outcome of outcomes) {
            if (outcome.isErr()) expect(outcome.error).toMatchObject({ type: "constraint_violation", constraint: "idx_cortex_runs_active_plan" });
        }
        expect(await stored(runIds)).toEqual({ runs: 1, workflows: 1 });
    });

    it("starts one run when two callers launch one run id at the same time", async () => {
        const runId = randomUUID();
        const planIds = [await newPlan(), await newPlan()];
        const outcomes = await Promise.all(planIds.map((planId) => launch(planId, runId)));

        expect(outcomes.filter((outcome) => outcome.isOk())).toHaveLength(1);
        expect(await stored([runId])).toEqual({ runs: 1, workflows: 1 });
    });

    it("commits through a pool with one connection", async () => {
        const single = new Pool({ ...rig.pool.options, password: rig.pool.options.password, max: 1, connectionTimeoutMillis: 2_000 });
        try {
            const planId = await newPlan();
            const runId = randomUUID();
            const launched = await createDbosRunLauncher({ pool: single }).launchWith(run, { workflowId: runId }, (client) =>
                insertRun(client, { runId, analysisId: "a1", workflowName: "executeAnalysis", planId }).map(() => ({ runId })),
            );
            launched._unsafeUnwrap();
            expect(await stored([runId])).toEqual({ runs: 1, workflows: 1 });
        } finally {
            await single.end();
        }
    });

    it("makes no child of the workflow whose step launches the run", async () => {
        const runId = randomUUID();
        await (await DBOS.startWorkflow(launchFrom)({ planId: await newPlan(), runId })).getResult();
        await waitForTerminal(runId);

        expect(started.get(runId)).toMatchObject({ rowExists: true, parent: undefined });
    });
});
