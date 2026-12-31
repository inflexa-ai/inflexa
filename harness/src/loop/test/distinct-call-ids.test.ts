import { describe, expect, it } from "bun:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { convertArrayToReadableStream, convertReadableStreamToArray } from "ai/test";
import { wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { ok } from "neverthrow";
import { z } from "zod";

import { makeSession } from "../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptedReply } from "../../testing.js";
import { defineTool } from "../../tools/define-tool.js";
import { distinctCallIdsMiddleware } from "../distinct-call-ids.js";
import { runLoop } from "../run-loop.js";
import type { LoopMessage } from "../types.js";

const GO: LoopMessage = { role: "user", content: "go" };
const act = (id: string, value: string) => toolCall(id, "act", { value });
const done = reply([text("done")]);

/** Runs one script. Gives the id and the input of each call as its tool saw them, the ids of the pairs in the transcript, and the ids that the approver and a reader of the events got. */
async function idsOf(script: readonly ScriptedReply[], initial: readonly LoopMessage[] = [GO]) {
    const calls: [string, string][] = [];
    const approved: string[] = [];
    const events: { readonly started: string[]; readonly finished: string[] } = { started: [], finished: [] };
    const tool = defineTool({
        id: "act",
        description: "Act.",
        inputSchema: z.object({ value: z.string() }),
        view: "none",
        describeCall: "none",
        approval: ({ value }) => ({ title: "Act", command: value }),
        execute: ({ value }, ctx) => {
            calls.push([ctx.invocationId, value]);
            return Promise.resolve(ok({ value }));
        },
    });
    const { messages } = await runLoop({ id: "test-agent", systemPrompt: "", model: "m", tools: [tool], maxIterations: 8 }, initial, makeSession(), {
        provider: scriptedModel(script).provider,
        signal: new AbortController().signal,
        approve: (_request, call) => {
            approved.push(call.toolCallId);
            return Promise.resolve({ kind: "approved" });
        },
        emit: (event) => {
            if (event.type === "tool-started") events.started.push(event.toolUseId);
            if (event.type === "tool-finished") events.finished.push(event.toolUseId);
        },
    });
    const idsOfType = (type: "tool-call" | "tool-result"): string[] =>
        messages.flatMap(({ content }) => (typeof content === "string" ? [] : content.flatMap((part) => (part.type === type ? [part.toolCallId] : []))));
    return { calls, asked: idsOfType("tool-call"), answered: idsOfType("tool-result"), approved, events };
}

describe("the id of a tool call", () => {
    it("stays as the provider gave it when the conversation has no other call with it", async () => {
        const { calls } = await idsOf([callTools(act("call_0", "1"), act("toolu_b", "2")), callTools(act("call_7", "3")), done]);
        expect(calls).toEqual([
            ["call_0", "1"],
            ["toolu_b", "2"],
            ["call_7", "3"],
        ]);
    });

    it("is another one when a later reply gives it again, for the tool, its result, its approval, and its events", async () => {
        const { calls, asked, answered, approved, events } = await idsOf([
            callTools(act("call_0", "1")),
            callTools(act("call_0", "2")),
            callTools(act("call_0", "3")),
            done,
        ]);
        const ids = ["call_0", "call_1", "call_2"];
        expect(calls).toEqual(ids.map((id, at) => [id, String(at + 1)]));
        expect({ asked, answered, approved, events }).toEqual({ asked: ids, answered: ids, approved: ids, events: { started: ids, finished: ids } });
    });

    it("is another one when one reply gives it two times", async () => {
        const { calls } = await idsOf([callTools(act("call_0", "1"), act("call_0", "2")), done]);
        expect(calls).toEqual([
            ["call_0", "1"],
            ["call_1", "2"],
        ]);
    });

    it("is another one when an earlier turn of the conversation has it", async () => {
        const earlier: LoopMessage[] = [
            GO,
            { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_0", toolName: "act", input: { value: "0" } }] },
            { role: "tool", content: [{ type: "tool-result", toolCallId: "call_0", toolName: "act", output: { type: "text", value: "0" } }] },
            GO,
        ];
        const { calls } = await idsOf([callTools(act("call_0", "1"), act("call_1", "2")), done], earlier);
        expect(calls).toEqual([
            ["call_1", "1"],
            ["call_2", "2"],
        ]);
    });

    it.each([
        ["functions.act:0", "functions.act:1"],
        ["call_99999999999999999999", "call_100000000000000000000"],
        ["toolu_b", "toolu_b-2"],
    ])("counts on from the number of %p, or gets one", async (id, next) => {
        const { calls } = await idsOf([callTools(act(id, "1"), act(id, "2")), done]);
        expect(calls.map(([given]) => given)).toEqual([id, next]);
    });

    it("skips an id that the provider gave itself", async () => {
        const { calls } = await idsOf([callTools(act("a", "1"), act("a-2", "2"), act("a", "3")), done]);
        expect(calls).toEqual([
            ["a", "1"],
            ["a-2", "2"],
            ["a-3", "3"],
        ]);
    });
});

it("the result of a call has the id of the call, also when the reply gives the id again, and no part of an input goes further", async () => {
    const parts = ["a", "a"].flatMap((id): LanguageModelV4StreamPart[] => [
        { type: "tool-input-start", id, toolName: "act" },
        { type: "tool-input-delta", id, delta: "{}" },
        { type: "tool-input-end", id },
        { type: "tool-call", toolCallId: id, toolName: "act", input: "{}" },
        { type: "tool-result", toolCallId: id, toolName: "act", result: {} },
    ]);
    const model = wrapLanguageModel({
        model: new MockLanguageModelV4({ doStream: () => Promise.resolve({ stream: convertArrayToReadableStream(parts) }) }),
        middleware: distinctCallIdsMiddleware(() => [], new Set()),
    });

    const read = await convertReadableStreamToArray((await model.doStream({ prompt: [] })).stream);

    expect(read.map((part) => ("toolCallId" in part ? `${part.type} ${part.toolCallId}` : part.type))).toEqual([
        "tool-call a",
        "tool-result a",
        "tool-call a-2",
        "tool-result a-2",
    ]);
});
