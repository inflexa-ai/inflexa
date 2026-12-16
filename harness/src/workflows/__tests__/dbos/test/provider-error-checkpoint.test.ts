/**
 * The HTTP status of a provider error survives the record of a failed DBOS step.
 *
 * A replay of a failed step gives the error that DBOS recorded, not the error of
 * the first run. The loop decides the fallback of a pass on the status, thus a
 * recovery must read the status that the first run read. The replay uses the
 * crash point of `result-checkpoint.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { APICallError } from "@ai-sdk/provider";
import { DBOS } from "@dbos-inc/dbos-sdk";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { crashPoint, recoverAtCrashPoint, stepRecorded } from "../../../../__tests__/setup/dbos-crash.js";
import { toThrowable } from "../../../../lib/result.js";
import { findProviderError, toProviderError } from "../../../../providers/errors.js";

// Reopen the registration window if an earlier test file already launched
// the shared DBOS engine (see "Registration window" in workflow-replay.test.ts).
if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

const notServed = new APICallError({ message: "model not found", url: "https://model.test", requestBodyValues: {}, statusCode: 404, isRetryable: false });

let stepCalls = 0;

const failedStepMirror = DBOS.registerWorkflow(
    async (): Promise<{ readonly status: number | undefined }> => {
        let status: number | undefined;
        try {
            await DBOS.runStep(
                (): Promise<never> => {
                    stepCalls += 1;
                    // A wrapper between the error of the SDK and the provider error, as a middleware of the model can add.
                    const wrapped = new Error("outer", { cause: new Error("middle", { cause: new Error("inner", { cause: notServed }) }) });
                    return Promise.reject(toThrowable(toProviderError(wrapped, "test")));
                },
                { name: "provider-error-checkpoint.step" },
            );
        } catch (err) {
            const failure = findProviderError(err);
            status = failure?.type === "provider" ? failure.status : undefined;
        }
        await crashPoint();
        await DBOS.runStep(() => Promise.resolve(undefined), { name: "provider-error-checkpoint.tail" });
        return { status };
    },
    { name: "provider-error-checkpoint-mirror" },
);

let rig: DbosTestRig;

beforeAll(async () => {
    rig = await setupDbosForTests("provider_error_checkpoint");
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
});

describe("a provider error across a DBOS checkpoint", () => {
    it("gives the status of a wrapped 404 on the replay of the failed step", async () => {
        stepCalls = 0;
        const wfId = rig.nextWorkflowId("provider-error-");

        const first = await DBOS.startWorkflow(failedStepMirror, { workflowID: wfId })();
        first.getResult().catch(() => {});

        const resumed = await recoverAtCrashPoint<{ readonly status: number | undefined }>(wfId, () => stepRecorded(wfId, "provider-error-checkpoint.step"));
        const out = await resumed.getResult();

        expect(stepCalls).toBe(1);
        expect(out).toEqual({ status: 404 });
    });
});
