/** The launch of a run from the body of a workflow, against the real engine. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { randomUUID } from "node:crypto";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { insertRun, upsertAnalysis } from "../../state/index.js";
import { createDbosRunLauncher } from "../dbos-run-launcher.js";
import { dbosClientFor } from "../dbos-workflow-purger.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

let rig: DbosTestRig;

type RunInput = { readonly text: string };

const run = DBOS.registerWorkflow((input: RunInput): Promise<string> => Promise.resolve(input.text), { name: "run-launcher-test-run" });
const launchInBody = DBOS.registerWorkflow(
    async (runId: string, dispatchToken?: string): Promise<void> => {
        await createDbosRunLauncher({ pool: rig.pool }).launch(run, { workflowId: runId, dispatchToken }, { text: "the input of the run" });
    },
    { name: "run-launcher-test-body" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("run-launcher");
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
});

describe("a launch in the body of a workflow", () => {
    it("is one step with no data of the run, also when the enqueue fails after the run exists", async () => {
        const client = await dbosClientFor(rig.pool, silentLogger);
        const enqueue = client.enqueue.bind(client);
        Reflect.set(client, "enqueue", async (...args: Parameters<typeof enqueue>) => {
            await enqueue(...args);
            throw new Error("connection reset");
        });
        const runId = rig.nextWorkflowId("run-");
        try {
            const caller = await DBOS.startWorkflow(launchInBody, { workflowID: rig.nextWorkflowId("caller-") })(runId);
            await caller.getResult();

            const steps = await DBOS.listWorkflowSteps(caller.workflowID);
            expect(steps?.map((step) => step.name)).toEqual(["run.launch"]);
            expect(JSON.stringify(steps)).not.toContain("the input of the run");
            expect(await DBOS.retrieveWorkflow(runId).getResult()).toBe("the input of the run");
            expect((await DBOS.getWorkflowStatus(runId))?.parentWorkflowID).toBeUndefined();
        } finally {
            Reflect.set(client, "enqueue", enqueue);
        }
    }, 30_000);

    it("with a dispatch token is the same one step, and leaves no intent", async () => {
        const runId = rig.nextWorkflowId("run-");
        const dispatchToken = randomUUID();
        (await upsertAnalysis(rig.pool, "analysis-launcher", null))._unsafeUnwrap();
        (await insertRun(rig.pool, { runId, dispatchToken, analysisId: "analysis-launcher", workflowName: "executeAnalysis", planId: null }))._unsafeUnwrap();

        const caller = await DBOS.startWorkflow(launchInBody, { workflowID: rig.nextWorkflowId("caller-") })(runId, dispatchToken);
        await caller.getResult();

        const steps = await DBOS.listWorkflowSteps(caller.workflowID);
        expect(steps?.map((step) => step.name)).toEqual(["run.launch"]);
        expect(JSON.stringify(steps)).not.toContain("the input of the run");
        expect(await DBOS.retrieveWorkflow(runId).getResult()).toBe("the input of the run");
        expect((await rig.pool.query("SELECT run_id FROM cortex_launch_intents")).rows).toEqual([]);
    }, 30_000);

    it("fails the caller when a different workflow holds the run id", async () => {
        const runId = rig.nextWorkflowId("taken-");
        const holder = await DBOS.startWorkflow(launchInBody, { workflowID: runId })(rig.nextWorkflowId("run-"));
        await holder.getResult();

        const caller = await DBOS.startWorkflow(launchInBody, { workflowID: rig.nextWorkflowId("caller-") })(runId);
        await expect(caller.getResult()).rejects.toThrow("already exists with a different function name");
    }, 30_000);
});
