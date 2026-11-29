import { describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { ok } from "neverthrow";
import { z } from "zod";

import { runLoop } from "../loop/run-loop.js";
import type { AgentDefinition } from "../loop/types.js";
import { makeSession } from "../providers/__fixtures__/session.js";
import { callTools, reply, scriptedInbox, scriptedModel, text, toolCall } from "../testing.js";
import { defineTool } from "../tools/define-tool.js";

const echo = defineTool({
    id: "echo",
    description: "Echo the text.",
    inputSchema: z.object({ text: z.string() }),
    view: "none",
    describeCall: "none",
    execute: (input) => Promise.resolve(ok({ echoed: input.text })),
});

const agent: AgentDefinition = { id: "chat-agent", systemPrompt: "You are a test agent.", model: "scripted-model", tools: [echo], maxIterations: 5 };

/** The role of each message of a request, with the text of a user message. */
function shapeOf(call: LanguageModelV4CallOptions | undefined): string[] {
    return (call?.prompt ?? []).flatMap((message) => {
        if (message.role === "system") return [];
        if (message.role !== "user") return [message.role];
        return [`user: ${message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")}`];
    });
}

describe("scriptedInbox", () => {
    it("puts the item of a step after the tool results of the request of that step, and in no other request", async () => {
        const { provider, calls } = scriptedModel([callTools(toolCall("c1", "echo", { text: "a" })), reply([text("done")])]);
        await runLoop(agent, [{ role: "user", content: "go" }], makeSession(), {
            provider,
            signal: new AbortController().signal,
            emit: () => {},
            promptCache: "off",
            inbox: scriptedInbox({ 1: ["Also note C3."] }),
        });

        expect(shapeOf(calls[0])).toEqual(["user: go"]);
        expect(shapeOf(calls[1])).toEqual(["user: go", "assistant", "tool", "user: Also note C3."]);
        expect(calls).toHaveLength(2);
    });

    it("sends one more request for an item that arrives after a final text", async () => {
        const { provider, calls } = scriptedModel([reply([text("first")]), reply([text("second")])]);
        await runLoop(agent, [{ role: "user", content: "go" }], makeSession(), {
            provider,
            signal: new AbortController().signal,
            emit: () => {},
            promptCache: "off",
            inbox: scriptedInbox({ 1: ["One more thing."] }),
        });

        expect(shapeOf(calls[1])).toEqual(["user: go", "assistant", "user: One more thing."]);
        expect(calls).toHaveLength(2);
    });
});
