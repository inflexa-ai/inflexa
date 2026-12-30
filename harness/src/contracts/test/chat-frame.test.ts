import { describe, expect, test } from "bun:test";

import type { ChatDataPart, EmitEvent } from "../../loop/types.js";
import type { ChatStreamEvent } from "../../providers/types.js";
import type { ChatFrame, ChatPartFrame } from "../chat-events.js";
import { applyChatFrame, checkChatPart, isRootFrame, toChatFrame } from "../chat-frame.js";
import type { ChatMessage } from "../message.js";
import { ChatEventSchema } from "../schemas/chat-events.js";
import { presentAt } from "../../lib/present.js";

const fallback = { agentId: "conversation-agent", callPath: ["conversation-agent"] };
const topLevel = { agentId: "conversation-agent", callPath: ["conversation-agent"] };
const nested = { agentId: "literature-reviewer", callPath: ["conversation-agent", "literature-reviewer"] };

describe("toChatFrame", () => {
    test("gives no frame for an iteration of the root agent", () => {
        const ev: EmitEvent = { type: "iteration", source: topLevel, index: 0, final: false };
        expect(toChatFrame(ev, fallback)).toBeNull();
    });

    test("gives a message-start unchanged, as a root frame that the wire schema accepts", () => {
        const ev: EmitEvent = {
            type: "message-start",
            source: topLevel,
            messageId: "0b9d4f6e-3c1a-4f7e-9a51-2d8c6b7e1f30",
            role: "user",
            text: "Compare the groups.",
        };
        const frame = toChatFrame(ev, fallback);
        const expected: ChatFrame = {
            type: "message-start",
            messageId: "0b9d4f6e-3c1a-4f7e-9a51-2d8c6b7e1f30",
            role: "user",
            text: "Compare the groups.",
            source: topLevel,
        };
        expect(frame).toEqual(expected);
        expect(frame !== null && isRootFrame(frame)).toBe(true);
        expect(ChatEventSchema.parse(frame)).toEqual(expected);
    });

    test("gives the author of a user message-start, and no author key without one", () => {
        const base: EmitEvent = { type: "message-start", source: topLevel, messageId: "0b9d4f6e-3c1a-4f7e-9a51-2d8c6b7e1f30", role: "user", text: "Hi." };
        const named = toChatFrame({ ...base, author: "u1" }, fallback);
        if (named === null) throw new Error("the user message-start gave no frame");
        expect(named).toMatchObject({ role: "user", author: "u1" });
        expect(ChatEventSchema.parse(named)).toMatchObject({ author: "u1" });
        const unnamed = toChatFrame(base, fallback);
        if (unnamed === null) throw new Error("the user message-start gave no frame");
        expect(Object.keys(unnamed)).not.toContain("author");
        expect(Object.keys(ChatEventSchema.parse(unnamed))).not.toContain("author");
    });

    test("reads a user message-start with the attached references, and never with a view", () => {
        const run = { kind: "run", runId: "r1" } as const;
        const view = { kind: "view", version: 1, screen: { theme: "light", width: 900, height: 600 } };
        const start = { type: "message-start", source: topLevel, messageId: "m-1", role: "user", text: "Hi." } as const;

        expect(ChatEventSchema.parse({ ...start, references: [view, run] })).toEqual({ ...start, references: [run] });
        const alone = ChatEventSchema.parse({ ...start, references: [view] });
        expect(applyChatFrame([], alone, "a-1").messages).toEqual([{ id: "m-1", role: "user", parts: [{ type: "text", text: "Hi." }] }]);
    });

    test("gives the frame of an iteration of a sub-agent, with its source only", () => {
        const ev: EmitEvent = { type: "iteration", source: nested, index: 2, final: false };
        expect(toChatFrame(ev, fallback)).toEqual({ type: "iteration", source: nested });
    });

    test("gives the frame of a top-level tool-started", () => {
        const ev: EmitEvent = { type: "tool-started", source: topLevel, toolUseId: "tu_1", name: "search_gene" };
        expect(toChatFrame(ev, fallback)).toEqual({
            type: "tool-started",
            toolUseId: "tu_1",
            name: "search_gene",
            source: { agentId: "conversation-agent", callPath: ["conversation-agent"] },
        });
    });

    test("gives a top-level tool-finished with its outcome", () => {
        const ev: EmitEvent = { type: "tool-finished", source: topLevel, toolUseId: "tu_1", name: "search_gene", outcome: "error" };
        expect(toChatFrame(ev, fallback)).toEqual({
            type: "tool-finished",
            toolUseId: "tu_1",
            name: "search_gene",
            outcome: "error",
            source: { agentId: "conversation-agent", callPath: ["conversation-agent"] },
        });
    });

    test("keeps the duration of a tool-finished", () => {
        const ev: EmitEvent = {
            type: "tool-finished",
            source: topLevel,
            toolUseId: "tu_1",
            name: "search_gene",
            outcome: "ok",
            detail: "TP53",
            durationMs: 420,
        };
        expect(toChatFrame(ev, fallback)).toEqual({
            type: "tool-finished",
            toolUseId: "tu_1",
            name: "search_gene",
            outcome: "ok",
            detail: "TP53",
            durationMs: 420,
            source: topLevel,
        });
    });

    test("keeps the input of a tool-started", () => {
        const ev: EmitEvent = {
            type: "tool-started",
            source: topLevel,
            toolUseId: "tu_1",
            name: "search_gene",
            input: { kind: "json", text: '{"gene":"TP53"}', cut: false },
        };
        const frame = toChatFrame(ev, fallback);
        expect(frame).toEqual({
            type: "tool-started",
            toolUseId: "tu_1",
            name: "search_gene",
            input: { kind: "json", text: '{"gene":"TP53"}', cut: false },
            source: topLevel,
        });
    });

    test("keeps the input and the error of a tool-finished, and gives no result", () => {
        const ev: EmitEvent = {
            type: "tool-finished",
            source: topLevel,
            toolUseId: "tu_1",
            name: "search_gene",
            outcome: "error",
            input: { kind: "json", text: '{"gene":"TP53"}', cut: false },
            error: { kind: "text", text: "not found", cut: true },
        };
        const frame = toChatFrame(ev, fallback);
        expect(frame).toEqual({
            type: "tool-finished",
            toolUseId: "tu_1",
            name: "search_gene",
            outcome: "error",
            input: { kind: "json", text: '{"gene":"TP53"}', cut: false },
            error: { kind: "text", text: "not found", cut: true },
            source: topLevel,
        });
        expect(ChatEventSchema.safeParse(frame).success).toBe(true);
    });

    test("keeps the result of a tool-finished", () => {
        const ev: EmitEvent = {
            type: "tool-finished",
            source: topLevel,
            toolUseId: "tu_1",
            name: "search_gene",
            outcome: "ok",
            result: { kind: "json", text: '{"rows":3}', cut: false },
        };
        expect(toChatFrame(ev, fallback)).toMatchObject({ result: { kind: "json", text: '{"rows":3}', cut: false } });
    });

    test("keeps the tool events of a sub-agent with their source", () => {
        const started: EmitEvent = { type: "tool-started", source: nested, toolUseId: "tu_2", name: "search_pubmed" };
        const finished: EmitEvent = { type: "tool-finished", source: nested, toolUseId: "tu_2", name: "search_pubmed", outcome: "ok" };
        expect(toChatFrame(started, fallback)).toEqual({ type: "tool-started", toolUseId: "tu_2", name: "search_pubmed", source: nested });
        expect(toChatFrame(finished, fallback)).toEqual({ type: "tool-finished", toolUseId: "tu_2", name: "search_pubmed", outcome: "ok", source: nested });
    });

    test("keeps the invocation id of a source", () => {
        const source = { ...nested, invocationId: "tu_1" };
        const started: EmitEvent = { type: "tool-started", source, toolUseId: "tu_2", name: "search_pubmed" };
        const frame = toChatFrame(started, fallback);
        expect(frame).toEqual({ type: "tool-started", toolUseId: "tu_2", name: "search_pubmed", source });
        expect(frame?.source?.invocationId).toBe("tu_1");
    });

    test("gives a source with no invocation id no invocationId key", () => {
        const started: EmitEvent = { type: "tool-started", source: nested, toolUseId: "tu_2", name: "search_pubmed" };
        const frame = toChatFrame(started, fallback);
        expect(frame?.source).toBeDefined();
        expect(Object.hasOwn(frame?.source ?? {}, "invocationId")).toBe(false);
    });

    test("gives a text-delta the fallback source", () => {
        const ev: ChatStreamEvent = { type: "text-delta", text: "hello" };
        expect(toChatFrame(ev, fallback)).toEqual({ type: "text-delta", text: "hello", source: fallback });
    });

    test("flattens a data part to the wire part shape", () => {
        const part: ChatDataPart = { type: "data-presentation", data: { id: "pres-abc", title: "A chart", content: { kind: "markdown", body: "text" } } };
        expect(toChatFrame(part, fallback)).toEqual({
            type: "data-presentation",
            id: "pres-abc",
            title: "A chart",
            content: { kind: "markdown", body: "text" },
        });
    });

    test("keeps the source of a top-level data part", () => {
        const part: ChatDataPart = { type: "data-presentation", source: topLevel, data: { id: "pres-abc", content: { kind: "markdown", body: "text" } } };
        expect(toChatFrame(part, fallback)).toEqual({
            type: "data-presentation",
            id: "pres-abc",
            content: { kind: "markdown", body: "text" },
            source: topLevel,
        });
    });

    test("keeps a data part of a sub-agent with its source", () => {
        const part: ChatDataPart = { type: "data-presentation", source: nested, data: { id: "pres-xyz", content: { kind: "markdown", body: "text" } } };
        expect(toChatFrame(part, fallback)).toEqual({ type: "data-presentation", id: "pres-xyz", content: { kind: "markdown", body: "text" }, source: nested });
    });

    test("gives a compaction part of the root loop flat", () => {
        const part: ChatDataPart = { type: "data-compaction", source: topLevel, data: { id: "c-1", status: "running", tokensBefore: 151_000 } };
        expect(toChatFrame(part, fallback)).toEqual({ type: "data-compaction", id: "c-1", status: "running", tokensBefore: 151_000, source: topLevel });
    });

    // A consumer that parses the wire rejects a wrapped `{ type, data: {...} }` payload.
    test("gives no frame with a `data` envelope", () => {
        const samples: Array<EmitEvent | ChatStreamEvent | ChatDataPart> = [
            { type: "tool-started", source: topLevel, toolUseId: "tu_1", name: "x" },
            { type: "tool-finished", source: topLevel, toolUseId: "tu_1", name: "x", outcome: "ok" },
            { type: "text-delta", text: "hi" },
            { type: "data-run-started", data: { runId: "r1", planSummary: "p", stepCount: 1 } },
        ];

        for (const s of samples) {
            const frame = toChatFrame(s, fallback);
            expect(frame).not.toBeNull();
            expect(frame).not.toHaveProperty("data");
        }
    });
});

const SOURCE = { agentId: "conversation-agent", callPath: ["conversation-agent"] };
const ASSISTANT_ID = "asst-1";

function applyMany(start: ChatMessage[], frames: Parameters<typeof applyChatFrame>[1][]) {
    let messages = start;
    let terminal: ReturnType<typeof applyChatFrame>["terminal"] = null;
    let assistantId = ASSISTANT_ID;
    for (const f of frames) {
        const result = applyChatFrame(messages, f, assistantId);
        messages = result.messages;
        terminal = result.terminal;
        assistantId = result.assistantId;
    }
    return { messages, terminal };
}

describe("applyChatFrame", () => {
    const USER_ID = "0b9d4f6e-3c1a-4f7e-9a51-2d8c6b7e1f30";

    test("adds the user message of a turn from its message-start, before the reply", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "message-start", messageId: USER_ID, role: "user", text: "Compare the groups.", source: SOURCE },
                { type: "message-start", messageId: ASSISTANT_ID, role: "assistant", source: SOURCE },
                { type: "text-delta", text: "Done.", source: SOURCE },
            ],
        );
        expect(messages).toEqual([
            { id: USER_ID, role: "user", parts: [{ type: "text", text: "Compare the groups." }] },
            { id: ASSISTANT_ID, role: "assistant", parts: [{ type: "text", text: "Done." }] },
        ]);
    });

    test("gives the folded user message the author of its message-start", () => {
        const { messages } = applyMany([], [{ type: "message-start", messageId: USER_ID, role: "user", text: "Hi.", author: "u1", source: SOURCE }]);
        expect(messages).toEqual([{ id: USER_ID, role: "user", parts: [{ type: "text", text: "Hi." }], author: "u1" }]);
    });

    test("gives the folded user message no author key when the frame has none", () => {
        const { messages } = applyMany([], [{ type: "message-start", messageId: USER_ID, role: "user", text: "Hi.", source: SOURCE }]);
        expect(Object.keys(messages[0] ?? {})).not.toContain("author");
    });

    test("keeps a user message that the messages already hold under the id of the message-start", () => {
        const stored: ChatMessage = { id: USER_ID, role: "user", parts: [{ type: "text", text: "Compare the groups." }] };
        const { messages } = applyMany([stored], [{ type: "message-start", messageId: USER_ID, role: "user", text: "Compare the groups.", source: SOURCE }]);
        expect(messages).toEqual([stored]);
    });

    test("merges sequential text-delta into one text part", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "text-delta", text: "a", source: SOURCE },
                { type: "text-delta", text: "b", source: SOURCE },
                { type: "text-delta", text: "c", source: SOURCE },
            ],
        );
        expect(messages).toHaveLength(1);
        const assistant = presentAt(messages, 0);
        expect(assistant.role).toBe("assistant");
        expect(assistant.parts).toHaveLength(1);
        expect(assistant.parts[0]).toEqual({ type: "text", text: "abc" });
    });

    test("collapses tool-started + tool-finished into one tool-call part", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "searchGene", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_1", name: "searchGene", outcome: "ok", source: SOURCE },
            ],
        );
        const parts = presentAt(messages, 0).parts;
        expect(parts).toHaveLength(1);
        expect(parts[0]).toEqual({
            type: "tool-call",
            toolCallId: "tu_1",
            toolName: "searchGene",
            outcome: "ok",
        });
    });

    test("keeps one tool-call part when tool-started replays before or after tool-finished", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "searchGene", source: SOURCE },
                { type: "tool-started", toolUseId: "tu_1", name: "searchGene", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_1", name: "searchGene", outcome: "ok", source: SOURCE },
                { type: "tool-started", toolUseId: "tu_1", name: "searchGene", source: SOURCE },
            ],
        );
        expect(presentAt(messages, 0).parts).toEqual([
            {
                type: "tool-call",
                toolCallId: "tu_1",
                toolName: "searchGene",
                outcome: "ok",
            },
        ]);
    });

    test("stamps the duration of tool-finished on the tool-call part", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "searchGene", detail: "TP53", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_1", name: "searchGene", outcome: "ok", detail: "TP53", durationMs: 420, source: SOURCE },
            ],
        );
        expect(presentAt(messages, 0).parts).toEqual([
            { type: "tool-call", toolCallId: "tu_1", toolName: "searchGene", outcome: "ok", detail: "TP53", durationMs: 420 },
        ]);
    });

    test("sets the input and the result of a finished call on its part", () => {
        const input = { kind: "json", text: '{"gene":"TP53"}', cut: false } as const;
        const result = { kind: "json", text: '{"rows":3}', cut: false } as const;
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "searchGene", input, source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_1", name: "searchGene", outcome: "ok", input, result, source: SOURCE },
            ],
        );
        expect(presentAt(messages, 0).parts).toEqual([{ type: "tool-call", toolCallId: "tu_1", toolName: "searchGene", outcome: "ok", input, result }]);
    });

    test("a call in flight shows its input", () => {
        const input = { kind: "json", text: "{}", cut: false } as const;
        const { messages } = applyMany([], [{ type: "tool-started", toolUseId: "tu_1", name: "x", input, source: SOURCE }]);
        expect(presentAt(messages, 0).parts).toEqual([{ type: "tool-call", toolCallId: "tu_1", toolName: "x", input }]);
    });

    test("a finish with no start keeps its input and its error", () => {
        const input = { kind: "json", text: "{}", cut: false } as const;
        const error = { kind: "text", text: "nope", cut: false } as const;
        const { messages } = applyMany([], [{ type: "tool-finished", toolUseId: "tu_1", name: "x", outcome: "error", input, error, source: SOURCE }]);
        expect(presentAt(messages, 0).parts).toEqual([{ type: "tool-call", toolCallId: "tu_1", toolName: "x", outcome: "error", input, error }]);
    });

    test("a finish with no start appends the finished call", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "text-delta", text: "before", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_1", name: "searchGene", outcome: "error", detail: "TP53", durationMs: 9, source: SOURCE },
            ],
        );
        expect(presentAt(messages, 0).parts).toEqual([
            { type: "text", text: "before" },
            { type: "tool-call", toolCallId: "tu_1", toolName: "searchGene", outcome: "error", detail: "TP53", durationMs: 9 },
        ]);
    });

    test("an in-flight call carries no outcome until it finishes", () => {
        const { messages } = applyMany([], [{ type: "tool-started", toolUseId: "tu_1", name: "x", source: SOURCE }]);
        expect(presentAt(messages, 0).parts[0]).toEqual({
            type: "tool-call",
            toolCallId: "tu_1",
            toolName: "x",
        });
    });

    test("a denial is preserved as its own outcome, not as an error", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "x", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_1", name: "x", outcome: "denied", source: SOURCE },
            ],
        );
        expect(presentAt(messages, 0).parts[0]).toMatchObject({ outcome: "denied" });
    });

    test("preserves the outcome on tool-finished", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "x", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_1", name: "x", outcome: "error", source: SOURCE },
            ],
        );
        const part = presentAt(messages, 0).parts[0];
        expect(part).toMatchObject({ outcome: "error" });
    });

    test("two concurrent tools are tracked independently by toolUseId", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_a", name: "x", source: SOURCE },
                { type: "tool-started", toolUseId: "tu_b", name: "y", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_a", name: "x", outcome: "ok", source: SOURCE },
                { type: "tool-finished", toolUseId: "tu_b", name: "y", outcome: "ok", source: SOURCE },
            ],
        );
        const parts = presentAt(messages, 0).parts;
        expect(parts).toHaveLength(2);
        expect(parts[0]).toMatchObject({ toolCallId: "tu_a", outcome: "ok" });
        expect(parts[1]).toMatchObject({ toolCallId: "tu_b", outcome: "ok" });
    });

    test("ignores each frame of a sub-agent", () => {
        const sub = { agentId: "literature-reviewer", callPath: ["conversation-agent", "literature-reviewer"] };
        const { messages, terminal } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "literature_review", source: SOURCE },
                { type: "iteration", source: sub },
                { type: "tool-started", toolUseId: "tu_2", name: "search_pubmed", source: sub },
                { type: "tool-finished", toolUseId: "tu_2", name: "search_pubmed", outcome: "ok", source: sub },
                { type: "data-presentation", id: "hidden", content: { kind: "markdown", body: "child" }, source: sub },
                { type: "finish", source: sub, finishReason: "stop" },
            ],
        );
        expect(terminal).toBeNull();
        expect(presentAt(messages, 0).parts).toEqual([{ type: "tool-call", toolCallId: "tu_1", toolName: "literature_review" }]);
    });

    test("a superseded text leaves the message, and the text of the new attempt follows the tool call", () => {
        const { messages, terminal } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "tu_1", name: "search_gene", source: SOURCE },
                { type: "text-delta", text: "Hello wor", source: SOURCE },
                { type: "text-superseded", length: 9, source: SOURCE },
                { type: "text-delta", text: "Hello world.", source: SOURCE },
            ],
        );
        expect(terminal).toBeNull();
        expect(presentAt(messages, 0).parts).toEqual([
            { type: "tool-call", toolCallId: "tu_1", toolName: "search_gene" },
            { type: "text", text: "Hello world." },
        ]);
    });

    test("a superseded text crosses two text parts and keeps the emptied part in its position", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "text-delta", text: "First.", source: SOURCE },
                { type: "tool-started", toolUseId: "tu_1", name: "search_gene", source: SOURCE },
                { type: "text-delta", text: "Second", source: SOURCE },
                { type: "text-superseded", length: 9, source: SOURCE },
            ],
        );
        expect(presentAt(messages, 0).parts).toEqual([
            { type: "text", text: "Fir" },
            { type: "tool-call", toolCallId: "tu_1", toolName: "search_gene" },
            { type: "text", text: "" },
        ]);
    });

    test("an iteration frame of the root agent makes no part", () => {
        const { messages, terminal } = applyMany([], [{ type: "iteration", source: SOURCE }]);
        expect(terminal).toBeNull();
        expect(messages).toEqual([]);
    });

    test("a message-start frame makes no part and changes no message", () => {
        const start: ChatMessage[] = [{ id: ASSISTANT_ID, role: "assistant", parts: [{ type: "text", text: "a" }] }];
        const result = applyChatFrame(
            start,
            { type: "message-start", messageId: "0b9d4f6e-3c1a-4f7e-9a51-2d8c6b7e1f30", role: "assistant", source: SOURCE },
            ASSISTANT_ID,
        );
        expect(result).toEqual({ messages: start, terminal: null, assistantId: "0b9d4f6e-3c1a-4f7e-9a51-2d8c6b7e1f30" });
        expect(result.messages).toBe(start);
    });

    test("a mid-turn user message closes the reply before it, and the next assistant message-start opens a new one", () => {
        const second = "5c0e1f2a-7b3d-4c8e-9f10-6a2b3c4d5e6f";
        const later = "7d1e2f3a-8b4c-4d9e-8f21-7b3c4d5e6f70";
        const { messages, terminal } = applyMany(
            [],
            [
                { type: "message-start", messageId: ASSISTANT_ID, role: "assistant", source: SOURCE },
                { type: "tool-started", toolUseId: "c1", name: "lookup", source: SOURCE },
                { type: "message-start", messageId: later, role: "user", text: "Also the batch effect.", author: "bob", source: SOURCE },
                { type: "message-start", messageId: second, role: "assistant", source: SOURCE },
                { type: "text-delta", text: "Both answered.", source: SOURCE },
            ],
        );
        expect(terminal).toBeNull();
        expect(messages.map((message) => [message.id, message.role])).toEqual([
            [ASSISTANT_ID, "assistant"],
            [later, "user"],
            [second, "assistant"],
        ]);
        expect(presentAt(messages, 0).parts.some((part) => part.type === "text")).toBe(false);
        expect(presentAt(messages, 1)).toMatchObject({ author: "bob", parts: [{ type: "text", text: "Also the batch effect." }] });
        expect(presentAt(messages, 2).parts).toEqual([{ type: "text", text: "Both answered." }]);
    });

    test("a notification that a turn took becomes a system message, as the stored display gives it", () => {
        const second = "5c0e1f2a-7b3d-4c8e-9f10-6a2b3c4d5e6f";
        const { messages } = applyMany(
            [],
            [
                { type: "message-start", messageId: ASSISTANT_ID, role: "assistant", source: SOURCE },
                { type: "text-delta", text: "Working on it.", source: SOURCE },
                {
                    type: "message-start",
                    messageId: "call.done:t1:c1",
                    role: "user",
                    text: "lookup finished",
                    author: "system",
                    kind: "call.done",
                    source: SOURCE,
                },
                { type: "message-start", messageId: second, role: "assistant", source: SOURCE },
                { type: "text-delta", text: "The lookup found 1284 variants.", source: SOURCE },
            ],
        );
        expect(messages.map((message) => [message.id, message.role])).toEqual([
            [ASSISTANT_ID, "assistant"],
            ["call.done:t1:c1", "system"],
            [second, "assistant"],
        ]);
        expect(presentAt(messages, 1)).toEqual({
            id: "call.done:t1:c1",
            role: "system",
            parts: [{ type: "text", text: "lookup finished" }],
            notification: { kind: "call.done", itemId: "call.done:t1:c1" },
        });
    });

    test("a backgrounded call carries the id of its background call", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "tool-started", toolUseId: "c1", name: "lookup", source: SOURCE },
                { type: "tool-finished", toolUseId: "c1", name: "lookup", outcome: "backgrounded", backgroundCallId: "call-1", source: SOURCE },
            ],
        );
        expect(presentAt(messages, 0).parts).toEqual([
            { type: "tool-call", toolCallId: "c1", toolName: "lookup", outcome: "backgrounded", backgroundCallId: "call-1" },
        ]);
    });

    test("keeps the source of a data part frame out of the part", () => {
        const { messages } = applyMany([], [{ type: "data-presentation", id: "p1", content: { kind: "markdown", body: "card" }, source: SOURCE }]);
        expect(presentAt(messages, 0).parts).toEqual([{ type: "data-presentation", id: "p1", content: { kind: "markdown", body: "card" } }]);
    });

    test("appends a flat data-* part", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "text-delta", text: "thinking…", source: SOURCE },
                { type: "data-run-started", runId: "r1", planSummary: "p", stepCount: 1 },
            ],
        );
        const parts = presentAt(messages, 0).parts;
        expect(parts).toHaveLength(2);
        expect(parts[1]).toEqual({
            type: "data-run-started",
            runId: "r1",
            planSummary: "p",
            stepCount: 1,
        });
    });

    test('finish yields terminal="finish" without mutating messages', () => {
        const { messages, terminal } = applyMany(
            [],
            [
                { type: "text-delta", text: "ok", source: SOURCE },
                { type: "finish", source: SOURCE, finishReason: "stop" },
            ],
        );
        expect(terminal).toBe("finish");
        expect(presentAt(messages, 0).parts).toEqual([{ type: "text", text: "ok" }]);
        expect(presentAt(messages, 0).usage).toBeUndefined();
    });

    test("finish stamps the turn rollup on the assistant message", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "text-delta", text: "ok", source: SOURCE },
                {
                    type: "finish",
                    source: SOURCE,
                    finishReason: "stop",
                    turnUsage: { inputTokens: 12, outputTokens: 3 },
                },
            ],
        );
        expect(presentAt(messages, 0).usage).toEqual({ inputTokens: 12, outputTokens: 3 });
    });

    test("error yields terminal with the error frame", () => {
        const { terminal } = applyMany([], [{ type: "error", message: "boom", source: SOURCE }]);
        expect(terminal).toEqual({ error: { type: "error", message: "boom", source: SOURCE } });
    });

    test("a re-emitted ask replaces the pending one in place", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "data-ask", id: "ask-1", title: "Run a script", command: "Rscript de.R", status: "pending" },
                { type: "text-delta", text: "thinking", source: SOURCE },
                { type: "data-ask", id: "ask-1", title: "Run a script", command: "Rscript de.R", status: "resolved" },
            ],
        );
        expect(presentAt(messages, 0).parts).toEqual([
            { type: "data-ask", id: "ask-1", title: "Run a script", command: "Rscript de.R", status: "resolved" },
            { type: "text", text: "thinking" },
        ]);
    });

    test("two asks with different ids both stay", () => {
        const { messages } = applyMany(
            [],
            [
                { type: "data-ask", id: "ask-1", title: "First", command: "ls", status: "pending" },
                { type: "data-ask", id: "ask-2", title: "Second", command: "pwd", status: "pending" },
            ],
        );
        expect(presentAt(messages, 0).parts).toHaveLength(2);
    });

    describe("a compaction", () => {
        const running = { type: "data-compaction", id: "c-1", status: "running", tokensBefore: 152_000 } as const;
        const settled = { ...running, status: "done", durationMs: 12_400 } as const;
        const failed = { ...running, status: "failed", durationMs: 12_400 } as const;
        const said = (id: string, role: ChatMessage["role"]): ChatMessage => ({ id, role, parts: [{ type: "text", text: id }] });

        test("shows as one divider message with the id of the pass, after the reply that it interrupts", () => {
            const started = applyMany([], [{ type: "text-delta", text: "before", source: SOURCE }, running]).messages;
            expect(presentAt(started, 1)).toEqual({ id: "c-1", role: "system", parts: [running] });
            const { messages } = applyMany(started, [settled]);
            expect(messages.map((message) => message.role)).toEqual(["assistant", "system"]);
            expect(presentAt(messages, 0).parts).toEqual([{ type: "text", text: "before" }]);
            expect(presentAt(messages, 1)).toEqual({ id: "c-1", role: "system", parts: [settled] });
        });

        test("at the start of a turn shows before each message that opened the turn", () => {
            const before = [said("u1", "user"), said("a1", "assistant"), said("u2", "user"), said("u3", "user")];
            const { messages } = applyMany(before, [
                { ...running, trigger: "turn-start" },
                { ...settled, trigger: "turn-start" },
            ]);
            expect(messages.map((message) => message.id)).toEqual(["u1", "a1", "c-1", "u2", "u3"]);
        });

        test("that failed shows in the reply, because the stored thread holds no divider for it", () => {
            const { messages } = applyMany([], [{ type: "text-delta", text: "before", source: SOURCE }, running, failed]);
            expect(messages.map((message) => message.role)).toEqual(["assistant"]);
            expect(presentAt(messages, 0).parts).toEqual([{ type: "text", text: "before" }, failed]);
        });
    });

    test("a data part the registry does not mark reconciling always appends", () => {
        const part = { type: "data-plan", id: "plan-1", planId: "p1" } as const;
        const { messages } = applyMany([], [part, part]);
        expect(presentAt(messages, 0).parts).toHaveLength(2);
    });

    test("a data part of a type the registry does not know appends", () => {
        const part: Parameters<typeof applyChatFrame>[1] = { type: "data-from-a-newer-emitter", id: "x-1" };
        const { messages } = applyMany([], [part, part]);
        expect(presentAt(messages, 0).parts).toHaveLength(2);
    });

    test("creates the assistant message on the first frame", () => {
        const { messages } = applyMany([], [{ type: "text-delta", text: "first", source: SOURCE }]);
        expect(messages).toHaveLength(1);
        expect(presentAt(messages, 0).id).toBe(ASSISTANT_ID);
        expect(presentAt(messages, 0).role).toBe("assistant");
    });

    test("appends to an existing assistant message rather than creating a new one", () => {
        const start: ChatMessage[] = [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }];
        const { messages } = applyMany(start, [{ type: "text-delta", text: "reply", source: SOURCE }]);
        expect(messages).toHaveLength(2);
        expect(presentAt(messages, 1).id).toBe(ASSISTANT_ID);
    });
});
describe("checkChatPart", () => {
    test("a file of another analysis keeps its analysis, and a file of the project keeps its path", () => {
        const card = {
            type: "data-file-reference",
            id: "fr-1",
            files: [{ path: "reports/r1/report.html", fromAnalysis: { analysisId: "B", name: "Cohort B" } }, { path: "/project/s1/meta/samples.csv" }],
        } as const;

        expect(checkChatPart(card)).toEqual({ ok: true, frame: card });
    });

    test("takes a file of another analysis with the id only", () => {
        const card = { type: "data-file-reference", id: "fr-1", files: [{ path: "reports/r1/report.html", fromAnalysis: { analysisId: "B" } }] } as const;

        expect(checkChatPart(card)).toEqual({ ok: true, frame: card });
    });

    test.each(["project", "..", "a/b", ""])("refuses a file of the analysis %p, whose path would name another place", (analysisId) => {
        const checked = checkChatPart({ type: "data-file-reference", id: "fr-1", files: [{ path: "s1/x.csv", fromAnalysis: { analysisId, name: "B" } }] });

        expect(checked.ok).toBe(false);
        if (!checked.ok) expect(checked.error).toContain("analysisId");
    });

    test("gives a valid part without the fields that its schema does not know, and keeps the source", () => {
        const frame = { type: "data-run-card", id: "r1", runId: "run-1", planId: "pln-0123abcd", title: "Run", stepCount: 2, stale: true, source: topLevel };
        expect(checkChatPart(frame)).toEqual({
            ok: true,
            frame: { type: "data-run-card", id: "r1", runId: "run-1", planId: "pln-0123abcd", title: "Run", stepCount: 2, source: topLevel },
        });
    });

    test("keeps the time of a step activity and the reply of an ask", () => {
        const activity = {
            type: "data-step-activity",
            id: "a-1",
            runId: "r1",
            stepId: "s1",
            phase: "executing",
            activity: "Running",
            at: "2026-10-12T10:00:00.000Z",
        } as const;
        const ask = { type: "data-ask", id: "k1", title: "Run", command: "ls", status: "resolved", reply: "always" } as const;
        expect(checkChatPart(activity)).toEqual({ ok: true, frame: activity });
        expect(checkChatPart(ask)).toEqual({ ok: true, frame: ask });
    });

    test("accepts a step activity with no time and an ask with no reply", () => {
        const activity = { type: "data-step-activity", id: "a-1", runId: "r1", stepId: "s1", phase: "executing", activity: "Running" } as const;
        const ask = { type: "data-ask", id: "k1", title: "Run", command: "ls", status: "pending" } as const;
        expect(checkChatPart(activity)).toEqual({ ok: true, frame: activity });
        expect(checkChatPart(ask)).toEqual({ ok: true, frame: ask });
    });

    test("refuses an ask reply of an unknown kind", () => {
        const checked = checkChatPart({ type: "data-ask", id: "k1", title: "Run", command: "ls", status: "resolved", reply: "maybe" });
        expect(checked.ok).toBe(false);
        if (!checked.ok) expect(checked.error).toContain("reply");
    });

    test("refuses a part of a known type that its schema rejects", () => {
        const checked = checkChatPart({ type: "data-ask", id: "a1", title: "Run", command: "ls", status: "maybe" });
        expect(checked.ok).toBe(false);
        if (!checked.ok) expect(checked.error).toContain("status");
    });

    test("gives a part of a type that the registry does not know unchanged", () => {
        const frame = { type: "data-from-a-newer-emitter", id: "x-1", anything: 1 } as const;
        expect(checkChatPart(frame)).toEqual({ ok: true, frame });
    });

    test("gives a part of an unknown type back as the record that arrived, with its source and extra fields", () => {
        // The passthrough contract is byte for byte: the returned frame is the original record, not the
        // parse's rebuilt copy of it.
        const source = { agentId: "root", callPath: ["root"], invocationId: "tu_1", extra: 1 };
        const frame: ChatPartFrame = {
            type: "data-from-a-newer-emitter",
            id: "x-1",
            extra: { note: "keep" },
            source,
        };
        const checked = checkChatPart(frame);
        expect(checked.ok).toBe(true);
        if (checked.ok) {
            expect(checked.frame).toBe(frame);
            expect(checked.frame).toEqual(frame);
        }
    });

    test("refuses a part of a known type whose source is malformed", () => {
        const frame = { type: "data-run-card", id: "r1", runId: "run-1", planId: "pln-0123abcd", title: "Run", stepCount: 2, source: {} };
        const checked = checkChatPart(frame);
        expect(checked.ok).toBe(false);
        if (!checked.ok) expect(checked.error).toContain("callPath");
    });

    test("refuses a part of a type that the registry does not know whose source is malformed", () => {
        const frame = { type: "data-from-a-newer-emitter", id: "x-1", source: { agentId: "root" } };
        const checked = checkChatPart(frame);
        expect(checked.ok).toBe(false);
        if (!checked.ok) expect(checked.error).toContain("callPath");
    });
});
