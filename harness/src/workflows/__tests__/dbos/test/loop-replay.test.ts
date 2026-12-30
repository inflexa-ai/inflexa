/**
 * The agent loop inside a DBOS workflow replays its completed calls.
 *
 * The workflow runs the loop over a scripted model. The second model request
 * parks until the test cancels the workflow from outside, which is a crash in
 * the middle of the run. The resume replays the first model call and the tool
 * call from their checkpoints, thus the model gets no second copy of the first
 * request and the tool runs one time. The usage of a replayed call is not
 * recorded again, and the call record of the replayed tool call folds again.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { durableCalls } from "@dbos-inc/vercel-ai";
import { wrapLanguageModel } from "ai";
import { ok, okAsync } from "neverthrow";
import { z } from "zod";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import type { ModelBinding } from "../../../../providers/types.js";
import type { AnsweredBy } from "../../../../provenance/answered-by.js";
import type { LlmUsageRecord, UsageRecorder } from "../../../../billing/usage-recorder.js";
import { recoverAtCrashPoint } from "../../../../__tests__/setup/dbos-crash.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptEntry } from "../../../../testing.js";
import { runLoop } from "../../../../loop/run-loop.js";
import { makeSession } from "../../../../providers/__fixtures__/session.js";
import { defineTool, withToolCallRecord } from "../../../../tools/define-tool.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

let toolRuns = 0;
let parked = false;
const folded: unknown[] = [];
const replyModels: AnsweredBy[] = [];
const usageRecords: LlmUsageRecord[] = [];
const usageRecorder: UsageRecorder = {
    record: (record) => {
        usageRecords.push(record);
        return okAsync(undefined);
    },
};

const echo = defineTool({
    id: "echo",
    description: "Echo the text.",
    inputSchema: z.object({ text: z.string() }),
    view: "none",
    describeCall: "none",
    execute: (input) => {
        toolRuns += 1;
        return Promise.resolve(ok(withToolCallRecord({ echoed: input.text }, { lineage: input.text })));
    },
    foldCallRecord: (record, by) => {
        folded.push({ record, by });
    },
});

/** The second request of the first run parks until the cancel aborts it. */
async function secondReply(abortSignal: AbortSignal | undefined): Promise<ScriptEntry> {
    parked = true;
    await new Promise<void>((resolve) => abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
    return { fail: abortSignal?.reason };
}

const usage = { inputTokens: 10, outputTokens: 5 };

const scripted = scriptedModel([
    { ...callTools(toolCall("c1", "echo", { text: "hi" })), modelId: "served-model", usage },
    (call) => secondReply(call.abortSignal),
]);

const recoveredModel = scriptedModel([{ ...reply([text("done")], "stop", usage), responseId: "response-2" }], { modelId: "new-model" });
let activeModel = scripted;
const provider = {
    ...scripted.provider,
    bind: (binding: ModelBinding) => ({
        ...activeModel.provider.bind(binding),
        providerSlug: activeModel === scripted ? "original" : "new",
    }),
};

const loopWorkflow = DBOS.registerWorkflow(
    async (): Promise<{ reason: string; text: string }> => {
        const result = await runLoop(
            { id: "replay-agent", systemPrompt: "Test.", model: "scripted-model", tools: [echo], maxIterations: 5 },
            [{ role: "user", content: "go" }],
            { ...makeSession({ agentId: "replay-agent", callPath: ["replay-agent"] }), runFrame: { runId: "run-1", stepId: "step-1" } },
            {
                provider,
                askedModel: activeModel === scripted ? "old-model" : "new-model",
                emit: () => undefined,
                signal: new AbortController().signal,
                usageRecorder,
                recordModels: (by) => {
                    replyModels.push(...by);
                    return Promise.resolve();
                },
            },
        );
        const last = result.messages.at(-1);
        return {
            reason: result.finish.reason,
            text: last?.role === "assistant" && typeof last.content !== "string" ? last.content.map((p) => (p.type === "text" ? p.text : "")).join("") : "",
        };
    },
    { name: "loop-replay" },
);

let unnamedParked = false;
const acts: { readonly id: string; readonly by: AnsweredBy }[] = [];
const recordedActs: AnsweredBy[] = [];
const act = defineTool({
    id: "act",
    description: "Act.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: (_input, ctx) => {
        acts.push({ id: ctx.invocationId, by: ctx.by });
        return Promise.resolve(ok(withToolCallRecord({ done: true }, { done: true })));
    },
    foldCallRecord: (_record, by) => {
        recordedActs.push(by);
    },
});

const unnamed = scriptedModel([
    { ...callTools(toolCall("a1", "act", {})), modelId: "" },
    async (call) => {
        unnamedParked = true;
        await new Promise<void>((resolve) => call.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
        return { fail: call.abortSignal?.reason };
    },
    { ...callTools(toolCall("a2", "act", {})), modelId: "small-4" },
    reply([text("done")]),
]);

const unnamedWorkflow = DBOS.registerWorkflow(
    async (): Promise<string> => {
        const result = await runLoop(
            { id: "unnamed-agent", systemPrompt: "Test.", model: "scripted-model", tools: [act], maxIterations: 5 },
            [{ role: "user", content: "go" }],
            makeSession({ agentId: "unnamed-agent", callPath: ["unnamed-agent"] }),
            { provider: unnamed.provider, emit: () => undefined, signal: new AbortController().signal },
        );
        return result.finish.reason;
    },
    { name: "loop-replay-unnamed" },
);

let legacyBuild = true;
const legacyModel = scriptedModel([{ ...callTools(toolCall("legacy-call", "act", {})), modelId: "legacy-model" }]);
const laterModel = scriptedModel([reply([text("done")])], { modelId: "later-model" });
const legacyWorkflow = DBOS.registerWorkflow(
    async (): Promise<string> => {
        const session = makeSession({ agentId: "legacy-agent", callPath: ["legacy-agent"] });
        if (legacyBuild) {
            const model = wrapLanguageModel({
                model: legacyModel.provider.bind({ session, live: false }).model,
                middleware: durableCalls({ name: "legacy-agent.model" }),
            });
            const { stream } = await model.doStream({ prompt: [] });
            await stream.pipeTo(new WritableStream());
            await DBOS.setEvent("checkpoint-ready", true);
            return "checkpointed";
        }
        const result = await runLoop(
            { id: "legacy-agent", systemPrompt: "Test.", model: "later-model", tools: [act], maxIterations: 5 },
            [{ role: "user", content: "go" }],
            session,
            {
                provider: {
                    ...laterModel.provider,
                    bind: (binding) => ({ ...laterModel.provider.bind(binding), providerSlug: "later" }),
                },
                emit: () => undefined,
                signal: new AbortController().signal,
            },
        );
        return result.finish.reason;
    },
    { name: "loop-replay-legacy" },
);

let rig: DbosTestRig;

beforeAll(async () => {
    rig = await setupDbosForTests("loop_replay");
});

afterAll(async () => {
    await rig.drop();
});

describe("the loop inside a workflow", () => {
    it("replays the completed model call and tool call after a crash", async () => {
        const wfId = rig.nextWorkflowId("loop-replay-");
        const first = await DBOS.startWorkflow(loopWorkflow, { workflowID: wfId })();
        const ended = first
            .getResult()
            .catch(() => undefined)
            .then(() => {
                activeModel = recoveredModel;
            });

        const handle = await recoverAtCrashPoint<{ reason: string; text: string }>(wfId, () => parked, { ended });
        const result = await handle.getResult();

        expect(result).toEqual({ reason: "stop", text: "done" });
        expect(toolRuns).toBe(1);
        // The first request, the parked second request, and the second request of the resume.
        expect(scripted.calls).toHaveLength(2);
        expect(recoveredModel.calls).toHaveLength(1);
        const steps = await DBOS.listWorkflowSteps(wfId);
        expect(steps?.map((step) => step.name)).toEqual(["replay-agent.model", "echo.c1", "replay-agent.model"]);
        // The first run and the replay each fold the record of the one tool call.
        const originalReply = { provider: "original", model: "served-model", askedModel: "old-model" };
        expect(folded).toEqual([
            { record: { lineage: "hi" }, by: originalReply },
            { record: { lineage: "hi" }, by: originalReply },
        ]);
        expect(replyModels).toEqual([originalReply, { provider: "new", model: "new-model" }]);
        // The replay gives the first call from its checkpoint, thus its usage counts one time.
        expect(usageRecords.map((record) => record.recordKey)).toEqual(["run-1:step-1:replay-agent:response-0", "run-1:step-1:replay-agent:response-2"]);
    });

    it("gives the act of a stored reply with no model a null, and the act of the next reply its model", async () => {
        const wfId = rig.nextWorkflowId("loop-unnamed-");
        const first = await DBOS.startWorkflow(unnamedWorkflow, { workflowID: wfId })();
        const ended = first.getResult().catch(() => undefined);

        const handle = await recoverAtCrashPoint<string>(wfId, () => unnamedParked, { ended });

        expect(await handle.getResult()).toBe("stop");
        const moved = { model: "small-4", askedModel: "scripted-model" };
        expect(acts).toEqual([
            { id: "a1", by: { model: null } },
            { id: "a2", by: moved },
        ]);
        // The replay folds the record of the first act again, with the same model.
        expect(recordedActs).toEqual([{ model: null }, { model: null }, moved]);
    });

    it("reads a stored reply with its answering model and no requested model or provider", async () => {
        const wfId = rig.nextWorkflowId("loop-legacy-");
        const first = await DBOS.startWorkflow(legacyWorkflow, { workflowID: wfId })();
        expect(await first.getResult()).toBe("checkpointed");
        legacyBuild = false;
        const handle = await DBOS.forkWorkflow<string>(wfId, 1);

        expect(await handle.getResult()).toBe("stop");
        expect(acts.find(({ id }) => id === "legacy-call")).toEqual({ id: "legacy-call", by: { model: "legacy-model" } });
    });
});
