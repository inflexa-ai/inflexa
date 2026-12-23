/**
 * A cancel of the workflow while a model request of the agent loop runs (harness-agent-loop spec). The request ends, and
 * DBOS refuses the record of its step. The loop must give that cancel to its caller at once: no reply of the loop, no
 * failure in its place, and no request after it.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { ok } from "neverthrow";
import { z } from "zod";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { runWithSalvage } from "../../../../loop/run-loop.js";
import { makeSession } from "../../../../providers/__fixtures__/session.js";
import { isWorkflowCancellation } from "../../../../runtime/dbos.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../../../testing.js";
import { defineTool } from "../../../../tools/define-tool.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

const submit = defineTool({
    id: "submit",
    description: "End the task.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: () => Promise.resolve(ok({})),
});
const look = defineTool({
    id: "look",
    description: "Look at the data.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: () => Promise.resolve(ok({ seen: true })),
});

type Case = { readonly model: ReturnType<typeof scriptedModel>; readonly left: (outcome: unknown) => void };
const cases = new Map<string, Case>();

/** Runs the loop with its salvage, and tells the test how the loop left the body. */
const loopWorkflow = DBOS.registerWorkflow(
    async (id: string): Promise<void> => {
        const current = cases.get(id);
        if (current === undefined) throw new Error(`no case for ${id}`);
        try {
            const run = await runWithSalvage(
                { id: "loop-cancel", systemPrompt: "Do the task.", model: "test-model", tools: [look, submit], maxIterations: 8 },
                [{ role: "user", content: "go" }],
                makeSession(),
                { provider: current.model.provider, signal: new AbortController().signal, emit: async () => {}, invocationId: id },
                { tools: ["submit"], nudge: "Submit now.", hasOutcome: () => false },
            );
            current.left(run.finish.reason);
        } catch (err) {
            current.left(err);
            throw err;
        }
    },
    { name: "loop-cancel-test" },
);

let rig: DbosTestRig;

beforeAll(async () => {
    rig = await setupDbosForTests("loop_cancel");
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
});

/** Cancel the workflow while the request after the `before` steps runs. Gives how the loop left the body, and the count of its requests. */
async function cancelDuringRequest(before: readonly ScriptStep[]): Promise<{ readonly outcome: unknown; readonly requests: number }> {
    const id = rig.nextWorkflowId("loop-cancel-");
    const entered = Promise.withResolvers<null>();
    const opened = Promise.withResolvers<null>();
    const left = Promise.withResolvers<unknown>();
    const model = scriptedModel([
        ...before,
        async () => {
            entered.resolve(null);
            await opened.promise;
            return callTools(toolCall("late", "submit", {}));
        },
        reply([text("a request after the cancel")]),
        reply([text("one more request after the cancel")]),
    ]);
    cases.set(id, { model, left: left.resolve });
    await DBOS.startWorkflow(loopWorkflow, { workflowID: id })(id);
    await entered.promise;
    await DBOS.cancelWorkflow(id);
    opened.resolve(null);
    return { outcome: await left.promise, requests: model.calls.length };
}

describe("a cancel of the workflow during a model request", () => {
    it("leaves the loop as the cancel when the first request runs", async () => {
        const { outcome, requests } = await cancelDuringRequest([]);

        expect(requests).toBe(1);
        expect(outcome).toSatisfy(isWorkflowCancellation);
    }, 30_000);

    it("leaves the loop as the cancel when a later request runs, and the salvage sends no request", async () => {
        const { outcome, requests } = await cancelDuringRequest([callTools(toolCall("c1", "look", {}))]);

        expect(requests).toBe(2);
        expect(outcome).toSatisfy(isWorkflowCancellation);
    }, 30_000);
});
