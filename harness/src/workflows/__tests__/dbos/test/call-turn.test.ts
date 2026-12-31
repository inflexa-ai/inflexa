/** The turn that a tool call of a loop has: the workflow of the loop, also for the loop of a child and for work outside the context of DBOS. */

import { afterAll, beforeAll, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { ok } from "neverthrow";
import { z } from "zod";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { callKeyOf } from "../../../../provenance/event-id.js";
import { runLoop } from "../../../../loop/run-loop.js";
import { makeSession } from "../../../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../../../testing.js";
import { defineTool, type ToolContext } from "../../../../tools/define-tool.js";

if (DBOS.isInitialized()) await DBOS.shutdown();

const calls: Pick<ToolContext, "invocationId" | "turn">[] = [];
const ends: number[] = [];
const look = defineTool({
    id: "look_at_call",
    description: "Look at the call.",
    inputSchema: z.object({}),
    view: "none",
    describeCall: "none",
    execute: async (_input, { invocationId, turn }) => {
        calls.push({ invocationId, turn });
        await sleep(20);
        ends.push(Date.now());
        return ok({});
    },
});

async function loop(callIds: readonly string[] = ["c1"]): Promise<void> {
    const { provider } = scriptedModel([callTools(...callIds.map((id) => toolCall(id, "look_at_call", {}))), reply([text("done")])]);
    await runLoop(
        { id: "turn-agent", systemPrompt: "Test.", model: "scripted-model", tools: [look], maxIterations: 3 },
        [{ role: "user", content: "go" }],
        makeSession({ agentId: "turn-agent", callPath: ["turn-agent"] }),
        { provider, emit: () => undefined, signal: new AbortController().signal },
    );
}

const child = DBOS.registerWorkflow(() => loop(), { name: "call-turn-child" });
const serial = DBOS.registerWorkflow(() => loop(["c1", "c2"]), { name: "call-turn-serial" });
const parent = DBOS.registerWorkflow(
    async (childId: string): Promise<void> => {
        await loop();
        await (await DBOS.startWorkflow(child, { workflowID: childId })()).getResult();
    },
    { name: "call-turn-parent" },
);

let rig: DbosTestRig;
beforeAll(async () => {
    rig = await setupDbosForTests("call_turn");
});
afterAll(async () => {
    await rig.drop();
});

it("two turns with one call id have two calls, and a child has its own turn (scenario: One call id in two turns of a chat)", async () => {
    const before = Date.now();
    await (await DBOS.startWorkflow(parent, { workflowID: "turn-a" })("child-a")).getResult();
    await (await DBOS.startWorkflow(child, { workflowID: "turn-b" })()).getResult();

    expect(calls.map(({ invocationId, turn }) => [invocationId, turn?.turnId])).toEqual([
        ["c1", "turn-a"],
        ["c1", "child-a"],
        ["c1", "turn-b"],
    ]);
    expect(new Set(calls.map(({ invocationId, turn }) => callKeyOf({ turnId: turn?.turnId ?? "", callId: invocationId }))).size).toBe(3);
    for (const { turn } of calls) expect(turn?.atMs).toBeGreaterThanOrEqual(before);
});

it("a call that waits for another one starts when it gets its turn", async () => {
    calls.length = 0;
    ends.length = 0;
    await (await DBOS.startWorkflow(serial, { workflowID: "turn-c" })()).getResult();
    expect(calls[1]?.turn?.atMs).toBeGreaterThanOrEqual(ends[0] ?? Infinity);
});

it("a loop outside a workflow gives its calls no turn", async () => {
    calls.length = 0;
    await loop();
    expect(calls).toEqual([{ invocationId: "c1", turn: undefined }]);
});
