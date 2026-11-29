/**
 * The take of the inbox at each boundary of a run: before each request, and after a final text.
 */

import { describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { ok } from "neverthrow";
import { z } from "zod";

import { makeSession } from "../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../testing.js";
import { defineTool } from "../../tools/define-tool.js";
import { continueLoop, runLoop, type LoopInbox, type LoopOptions } from "../run-loop.js";
import type { AgentDefinition, LoopMessage } from "../types.js";

const echo = defineTool({
    id: "echo",
    description: "Echo the text.",
    inputSchema: z.object({ text: z.string() }),
    view: "none",
    describeCall: "none",
    execute: (input) => Promise.resolve(ok({ echoed: input.text })),
});

const agent: AgentDefinition = { id: "chat-agent", systemPrompt: "You are a test agent.", model: "scripted-model", tools: [echo], maxIterations: 5 };

const user = (content: string): LoopMessage => ({ role: "user", content });

/** An inbox that gives the messages of a step at its first take, and records each take. */
function inboxOf(byStep: Readonly<Record<number, readonly string[]>>): { readonly inbox: LoopInbox; readonly takes: number[] } {
    const takes: number[] = [];
    const given = new Set<number>();
    return {
        takes,
        inbox: {
            take: ({ step }) => {
                takes.push(step);
                const messages = given.has(step) ? [] : (byStep[step] ?? []);
                given.add(step);
                return Promise.resolve(messages.map(user));
            },
        },
    };
}

/** Each message of a request as its role and its text or the type of its parts. */
function shapeOf(call: LanguageModelV4CallOptions | undefined): string[] {
    return (call?.prompt ?? []).flatMap((message) => {
        if (message.role === "system") return [];
        return [`${message.role}:${message.content.map((part) => (part.type === "text" ? part.text : part.type)).join(",")}`];
    });
}

function options(script: readonly ScriptStep[], inbox: LoopInbox): { readonly opts: LoopOptions; readonly calls: LanguageModelV4CallOptions[] } {
    const { provider, calls } = scriptedModel(script);
    return { opts: { provider, signal: new AbortController().signal, emit: () => undefined, promptCache: "off", inbox }, calls };
}

describe("runLoop — the inbox", () => {
    it("puts a message that arrived during a tool call after the tool result of the next request", async () => {
        const { inbox, takes } = inboxOf({ 1: ["Also compare the groups."] });
        const { opts, calls } = options([callTools(toolCall("c1", "echo", { text: "a" })), reply([text("done")])], inbox);

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(result.finish.reason).toBe("stop");
        expect(shapeOf(calls[1])).toEqual(["user:go", "assistant:tool-call", "tool:tool-result", "user:Also compare the groups."]);
        expect(takes).toEqual([0, 1, 2]);
    });

    it("sends one more request for a message that the take after the final text gives", async () => {
        const { inbox, takes } = inboxOf({ 1: ["One more question."] });
        const { opts, calls } = options([reply([text("first answer")]), reply([text("second answer")])], inbox);

        const result = await runLoop(agent, [user("go")], makeSession(), opts);

        expect(calls).toHaveLength(2);
        expect(shapeOf(calls[1])).toEqual(["user:go", "assistant:first answer", "user:One more question."]);
        expect(result.messages.at(-1)).toMatchObject({ role: "assistant" });
        // The take before the second request has the step of the take after the first text, thus it does not happen.
        expect(takes).toEqual([0, 1, 2]);
        expect(result.steps).toHaveLength(2);
    });

    it("puts a message of the first boundary after the opening", async () => {
        const { inbox } = inboxOf({ 0: ["Early message."] });
        const { opts, calls } = options([reply([text("both answered")])], inbox);

        await runLoop(agent, [user("go")], makeSession(), opts);

        expect(shapeOf(calls[0])).toEqual(["user:go", "user:Early message."]);
    });

    it("sends no more requests than the cap of the run", async () => {
        const { inbox } = inboxOf({ 1: ["a"], 2: ["b"] });
        const { opts, calls } = options([reply([text("one")]), reply([text("two")])], inbox);

        const result = await runLoop({ ...agent, maxIterations: 2 }, [user("go")], makeSession(), opts);

        expect(calls).toHaveLength(2);
        expect(result.finish.reason).toBe("stop");
    });

    it("takes nothing in a follow-up request", async () => {
        const { inbox, takes } = inboxOf({ 0: ["never"] });
        const { opts, calls } = options([reply([text("summary")])], inbox);

        await continueLoop(
            agent,
            [user("go"), { role: "assistant", content: "ok" }],
            { text: "Summarize.", mask: "none", maxRequests: 1 },
            makeSession(),
            opts,
        );

        expect(takes).toEqual([]);
        expect(shapeOf(calls[0])).toEqual(["user:go", "assistant:ok", "user:Summarize."]);
    });
});
