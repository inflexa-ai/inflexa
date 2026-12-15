import { describe, expect, it } from "bun:test";

import { envelopeMessage, syntheticRecordMessage } from "../ai-sdk-message-storage.js";
import { summaryMarkerMessage } from "./legacy-markers.js";
import { storedMessagesToChat } from "../conversation-display-replay.js";
import { createConversationDisplayRecorder } from "../conversation-display-recorder.js";
import { envelopeDisplayMessages, parseStoredDisplayEnvelope, type ConversationUIMessage } from "../conversation-display-storage.js";
import { planCardOf } from "../card-builders.js";
import type { StoredMessage, StoredTurnRecord } from "../thread-history.js";
import { presentAt } from "../../lib/present.js";

const SOURCE = { agentId: "conversation", callPath: ["conversation"] };

describe("the stored card of a revised plan", () => {
    it("keeps parentPlanId through the recorder, the stored envelope, and its parse", async () => {
        const card = planCardOf({
            planId: "pln-0000000b",
            plan: { title: "Revision", analytical_narrative: "why", created_at: "2026-10-01T00:00:00.000Z", steps: [] },
            parentPlanId: "pln-0000000a",
        });
        if (card === null) throw new Error("card is absent");
        const recorder = createConversationDisplayRecorder({
            userText: "show the plan",
            agentId: SOURCE.agentId,
            sink: () => {},
        });
        await recorder.emit({ type: "data-plan", source: SOURCE, data: card });

        const stored = await parseStoredDisplayEnvelope(envelopeDisplayMessages(recorder.finish()), "test");

        const part = presentAt(stored.messages, 1).parts.find((candidate) => candidate.type === "data-plan");
        expect(part).toMatchObject({ type: "data-plan", data: { planId: "pln-0000000b", parentPlanId: "pln-0000000a" } });
    });
});

describe("recorded conversation display replay", () => {
    it("preserves mixed ordering and every durable conversation data family", async () => {
        const recorder = createConversationDisplayRecorder({
            userText: "show everything",
            agentId: SOURCE.agentId,
            sink: () => {},
        });

        await recorder.emit({ type: "text-delta", text: "before" });
        await recorder.emit({
            type: "data-plan",
            source: SOURCE,
            data: { id: "plan-card", planId: "pln-abcdef12", title: "Plan" },
        });
        await recorder.emit({
            type: "data-run-card",
            source: SOURCE,
            data: { id: "run-card", runId: "run-1", planId: "pln-abcdef12", title: "Run", stepCount: 2 },
        });
        await recorder.emit({
            type: "data-presentation",
            source: SOURCE,
            data: { id: "presentation", content: { kind: "markdown", body: "Finding" } },
        });
        await recorder.emit({
            type: "data-file-reference",
            source: SOURCE,
            data: { id: "files", files: [{ path: "runs/run-1/output/result.csv", runId: "run-1" }] },
        });
        await recorder.emit({
            type: "data-ask",
            source: SOURCE,
            data: { id: "ask", title: "Proceed?", command: "inflexa run", status: "resolved" },
        });
        await recorder.emit({ type: "text-delta", text: "after" });

        const display = recorder.finish();
        const model = { role: "user" as const, content: "show everything" };
        const replay = storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(model),
                message: model,
                displayEnvelope: envelopeDisplayMessages(display),
            },
        ]);

        expect(presentAt(replay, 1).parts.map((part) => part.type)).toEqual([
            "text",
            "data-plan",
            "data-run-card",
            "data-presentation",
            "data-file-reference",
            "data-ask",
            "text",
        ]);
    });

    it("replays each refusal of the model through the stored envelope and its parse, also a turn with no other part", async () => {
        const recorder = createConversationDisplayRecorder({
            userText: "ask it",
            agentId: SOURCE.agentId,
            sink: () => {},
        });
        await recorder.emit({ type: "data-model-refusal", source: SOURCE, data: { id: "msg_1", outcome: "fallback", model: "claude-opus-5" } });
        await recorder.emit({ type: "data-model-refusal", source: SOURCE, data: { id: "msg_2", outcome: "stopped" } });

        const stored = await parseStoredDisplayEnvelope(envelopeDisplayMessages(recorder.finish()), "test");
        const model = { role: "user" as const, content: "ask it" };
        const replay = storedMessagesToChat([
            { seq: 0, envelope: envelopeMessage(model), message: model, displayEnvelope: envelopeDisplayMessages(stored.messages) },
        ]);

        expect(presentAt(replay, 1).parts).toEqual([
            { type: "data-model-refusal", id: "msg_1", outcome: "fallback", model: "claude-opus-5" },
            { type: "data-model-refusal", id: "msg_2", outcome: "stopped" },
        ]);
    });

    it("replays a call's outcome and its detail exactly as shown", async () => {
        const recorder = createConversationDisplayRecorder({
            userText: "run it",
            agentId: SOURCE.agentId,
            sink: () => {},
        });
        await recorder.emit({ type: "tool-started", source: SOURCE, toolUseId: "t1", name: "read_file", detail: "scripts/run.py" });
        await recorder.emit({ type: "tool-finished", source: SOURCE, toolUseId: "t1", name: "read_file", outcome: "ok", detail: "scripts/run.py" });
        await recorder.emit({ type: "tool-started", source: SOURCE, toolUseId: "t2", name: "execute_command" });
        await recorder.emit({ type: "tool-finished", source: SOURCE, toolUseId: "t2", name: "execute_command", outcome: "denied" });

        const model = { role: "user" as const, content: "run it" };
        const replay = storedMessagesToChat([
            { seq: 0, envelope: envelopeMessage(model), message: model, displayEnvelope: envelopeDisplayMessages(recorder.finish()) },
        ]);

        // A denial is the user's decision, not a fault — it must not read back as one.
        expect(presentAt(replay, 1).parts).toEqual([
            { type: "tool-call", toolCallId: "t1", toolName: "read_file", outcome: "ok", detail: "scripts/run.py" },
            { type: "tool-call", toolCallId: "t2", toolName: "execute_command", outcome: "denied" },
        ]);
    });

    it("replays a call cut off mid-flight as incomplete, never as a success", async () => {
        const recorder = createConversationDisplayRecorder({
            userText: "run it",
            agentId: SOURCE.agentId,
            sink: () => {},
        });
        await recorder.emit({ type: "tool-started", source: SOURCE, toolUseId: "t1", name: "read_file", detail: "scripts/run.py" });

        const model = { role: "user" as const, content: "run it" };
        const replay = storedMessagesToChat([
            { seq: 0, envelope: envelopeMessage(model), message: model, displayEnvelope: envelopeDisplayMessages(recorder.finish({ interrupted: true })) },
        ]);

        // One field, four states: a reader switches on it and the compiler catches a missed
        // case. Nothing here is left for a consumer to infer from an absent value.
        expect(presentAt(replay, 1).parts).toEqual([
            { type: "tool-call", toolCallId: "t1", toolName: "read_file", outcome: "incomplete", detail: "scripts/run.py" },
        ]);
        expect(presentAt(replay, 1).interrupted).toBe(true);
    });

    it("replays a sub-agent activity part field for field", async () => {
        const recorder = createConversationDisplayRecorder({
            userText: "plan it",
            agentId: SOURCE.agentId,
            sink: () => {},
            now: () => Date.parse("2026-10-12T10:00:00.000Z"),
        });
        const planner = { agentId: "planner", callPath: ["conversation", "planner"], invocationId: "t1" };
        await recorder.emit({ type: "tool-started", source: SOURCE, toolUseId: "t1", name: "generate_plan" });
        await recorder.emit({ type: "tool-started", source: planner, toolUseId: "s1", name: "search_pubmed", detail: "TP53" });
        await recorder.emit({ type: "tool-finished", source: planner, toolUseId: "s1", name: "search_pubmed", outcome: "ok", durationMs: 800 });
        await recorder.emit({ type: "tool-finished", source: SOURCE, toolUseId: "t1", name: "generate_plan", outcome: "ok" });

        const model = { role: "user" as const, content: "plan it" };
        const replay = storedMessagesToChat([
            { seq: 0, envelope: envelopeMessage(model), message: model, displayEnvelope: envelopeDisplayMessages(recorder.finish()) },
        ]);

        expect(presentAt(replay, 1).parts.filter((part) => part.type === "data-subagent-activity")).toEqual([
            {
                type: "data-subagent-activity",
                id: "subagent-activity-t1",
                toolCallId: "t1",
                dropped: 0,
                entries: [
                    {
                        agentId: "planner",
                        callPath: ["conversation", "planner"],
                        tool: "search_pubmed",
                        label: "TP53",
                        startedAt: "2026-10-12T10:00:00.000Z",
                        endedAt: "2026-10-12T10:00:00.800Z",
                        outcome: "ok",
                    },
                ],
            },
        ]);
    });

    it("replays a settled ask with its reply", async () => {
        const recorder = createConversationDisplayRecorder({
            userText: "run it",
            agentId: SOURCE.agentId,
            sink: () => {},
        });
        const base = { id: "ask", title: "Proceed?", command: "inflexa run" };
        await recorder.emit({ type: "data-ask", source: SOURCE, data: { ...base, status: "pending" } });
        await recorder.emit({ type: "data-ask", source: SOURCE, data: { ...base, status: "resolved", reply: "always" } });

        const model = { role: "user" as const, content: "run it" };
        const replay = storedMessagesToChat([
            { seq: 0, envelope: envelopeMessage(model), message: model, displayEnvelope: envelopeDisplayMessages(recorder.finish()) },
        ]);

        expect(presentAt(replay, 1).parts).toEqual([{ type: "data-ask", ...base, status: "resolved", reply: "always" }]);
    });

    it("folds a stored rollup onto the append's assistant reply", () => {
        const user = { role: "user" as const, content: "q" };
        const assistant = { role: "assistant" as const, content: "a" };
        const usage = { inputTokens: 10, outputTokens: 5 };
        const replay = storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(user),
                message: user,
                displayEnvelope: envelopeDisplayMessages([
                    { id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
                    { id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
                ]),
            },
            { seq: 1, envelope: envelopeMessage(assistant), message: assistant, usage },
        ]);

        expect(replay.map((m) => m.usage)).toEqual([undefined, usage]);
    });

    it("folds a stored duration onto the append's assistant reply, beside the rollup", () => {
        const user = { role: "user" as const, content: "q" };
        const assistant = { role: "assistant" as const, content: "a" };
        const usage = { inputTokens: 10, outputTokens: 5 };
        const replay = storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(user),
                message: user,
                displayEnvelope: envelopeDisplayMessages([
                    { id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
                    { id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
                ]),
            },
            { seq: 1, envelope: envelopeMessage(assistant), message: assistant, usage, durationMs: 4321 },
        ]);

        expect(replay.map((m) => m.durationMs)).toEqual([undefined, 4321]);
        expect(replay.map((m) => m.usage)).toEqual([undefined, usage]);
    });

    it("folds a duration that no rollup accompanies, and keeps a measured zero", () => {
        const user = { role: "user" as const, content: "q" };
        const assistant = { role: "assistant" as const, content: "a" };
        const replay = storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(user),
                message: user,
                displayEnvelope: envelopeDisplayMessages([
                    { id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
                    { id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
                ]),
            },
            { seq: 1, envelope: envelopeMessage(assistant), message: assistant, durationMs: 0 },
        ]);

        // A turn that reported no quantity still took time, thus the two figures are
        // independent. A measured zero is a figure, and it never reads as an absence.
        expect(presentAt(replay, 1).durationMs).toBe(0);
        expect("usage" in presentAt(replay, 1)).toBe(false);
    });

    it("folds the author and the creation time of the opening row onto the append", () => {
        const user = { role: "user" as const, content: "q" };
        const assistant = { role: "assistant" as const, content: "a" };
        const createdAt = new Date("2026-02-03T10:15:30.000Z");
        const replay = storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(user),
                message: user,
                author: "dr.chen@lab.example",
                createdAt,
                displayEnvelope: envelopeDisplayMessages([
                    { id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
                    { id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
                ]),
            },
            { seq: 1, envelope: envelopeMessage(assistant), message: assistant, createdAt },
        ]);

        // Every message of the append carries the time, because every row of the
        // append shares it. The author rides the user message alone.
        expect(replay.map((m) => m.createdAt)).toEqual(["2026-02-03T10:15:30.000Z", "2026-02-03T10:15:30.000Z"]);
        expect(presentAt(replay, 0).author).toBe("dr.chen@lab.example");
        expect("author" in presentAt(replay, 1)).toBe(false);
    });

    it("replays a turn stored without an author with no author key", () => {
        const user = { role: "user" as const, content: "q" };
        const createdAt = new Date("2026-02-03T10:15:30.000Z");
        const replay = storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(user),
                message: user,
                createdAt,
                displayEnvelope: envelopeDisplayMessages([
                    { id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
                    { id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
                ]),
            },
        ]);

        // Absent, not present-and-undefined: a consumer that spreads the message
        // must not acquire an `author` key that overwrites one.
        expect(replay.every((m) => !("author" in m))).toBe(true);
        expect(replay.map((m) => m.createdAt)).toEqual(["2026-02-03T10:15:30.000Z", "2026-02-03T10:15:30.000Z"]);
    });

    it("replays a row that carries no time with no createdAt key", () => {
        const user = { role: "user" as const, content: "q" };
        const replay = storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(user),
                message: user,
                displayEnvelope: envelopeDisplayMessages([{ id: "u", role: "user", parts: [{ type: "text", text: "q" }] }]),
            },
        ]);

        expect("createdAt" in presentAt(replay, 0)).toBe(false);
    });

    it("keeps the author and the time out of the display projection it reads", () => {
        // One fact, one durable copy: the two values ride the message row, and the
        // replay writes neither back into the projection. A projection that carried
        // a second copy could disagree with the row.
        const user = { role: "user" as const, content: "q" };
        const displayEnvelope = envelopeDisplayMessages([
            { id: "u", role: "user", parts: [{ type: "text", text: "q" }] },
            { id: "a", role: "assistant", parts: [{ type: "text", text: "a" }] },
        ]);

        storedMessagesToChat([
            {
                seq: 0,
                envelope: envelopeMessage(user),
                message: user,
                author: "dr.chen@lab.example",
                createdAt: new Date("2026-02-03T10:15:30.000Z"),
                displayEnvelope,
            },
        ]);

        const serialized = JSON.stringify(displayEnvelope);
        expect(serialized).not.toContain("author");
        expect(serialized).not.toContain("createdAt");
    });

    it("skips a row with no stored projection rather than reconstructing one", () => {
        const model = { role: "user" as const, content: "written before display was persisted" };
        expect(storedMessagesToChat([{ seq: 0, envelope: envelopeMessage(model), message: model }])).toEqual([]);
    });
});

describe("replay of a turn stored in rounds", () => {
    const user = { role: "user" as const, content: "q" };
    const usage = { inputTokens: 10, outputTokens: 5 };

    function openingRow(seq: number, turn?: StoredTurnRecord): StoredMessage {
        return {
            seq,
            envelope: envelopeMessage(user),
            message: user,
            turn,
            displayEnvelope: envelopeDisplayMessages([{ id: `u-${seq}`, role: "user", parts: [{ type: "text", text: "q" }] }]),
        };
    }

    function roundRow(seq: number, parts: ConversationUIMessage["parts"], id = "a-1"): StoredMessage {
        const reply = { role: "assistant" as const, content: "r" };
        return { seq, envelope: envelopeMessage(reply), message: reply, displayEnvelope: envelopeDisplayMessages([{ id, role: "assistant", parts }]) };
    }

    function ask(status: "pending" | "resolved"): ConversationUIMessage["parts"][number] {
        return { type: "data-ask", id: "ask-1", data: { id: "ask-1", title: "Run?", command: "inflexa run", status } };
    }

    it("gives one assistant message for two rounds with one id, with the parts in order", () => {
        const replay = storedMessagesToChat([openingRow(0), roundRow(1, [{ type: "text", text: "first" }]), roundRow(4, [{ type: "text", text: "second" }])]);

        expect(replay.map((m) => m.role)).toEqual(["user", "assistant"]);
        expect(presentAt(replay, 1).parts).toEqual([
            { type: "text", text: "first" },
            { type: "text", text: "second" },
        ]);
    });

    it("replaces the earlier copy of a reconciling part in its position", () => {
        const replay = storedMessagesToChat([
            openingRow(0),
            roundRow(1, [{ type: "text", text: "before" }, ask("pending")]),
            roundRow(4, [ask("resolved"), { type: "text", text: "after" }]),
        ]);

        expect(presentAt(replay, 1).parts).toEqual([
            { type: "text", text: "before" },
            { type: "data-ask", id: "ask-1", title: "Run?", command: "inflexa run", status: "resolved" },
            { type: "text", text: "after" },
        ]);
    });

    it("folds the rollup, the duration, and the interruption of an aborted turn record", () => {
        const replay = storedMessagesToChat([
            openingRow(0, { status: "aborted", usage, durationMs: 4321 }),
            roundRow(1, [{ type: "text", text: "first" }]),
            roundRow(4, [{ type: "text", text: "partial" }]),
        ]);

        expect(replay[1]).toMatchObject({ usage, durationMs: 4321, interrupted: true });
        expect("usage" in presentAt(replay, 0)).toBe(false);
    });

    it("keeps the fold of the row figures for an older turn with no record", () => {
        const older = { role: "assistant" as const, content: "an older answer" };
        const newer = { inputTokens: 20, outputTokens: 7 };
        const replay = storedMessagesToChat([
            {
                ...openingRow(0),
                displayEnvelope: envelopeDisplayMessages([
                    { id: "u-0", role: "user", parts: [{ type: "text", text: "q" }] },
                    { id: "a-0", role: "assistant", parts: [{ type: "text", text: "an older answer" }] },
                ]),
            },
            { seq: 1, envelope: envelopeMessage(older), message: older, usage, durationMs: 1200 },
            openingRow(2, { status: "done", usage: newer, durationMs: 800 }),
            roundRow(3, [{ type: "text", text: "a newer answer" }]),
        ]);

        expect(replay.map((m) => m.usage)).toEqual([undefined, usage, undefined, newer]);
        expect(replay.map((m) => m.durationMs)).toEqual([undefined, 1200, undefined, 800]);
    });

    function dividerRow(seq: number, status: "done" | "failed"): StoredMessage {
        const data = { id: "c-1", status, tokensBefore: 162_000, tokensAfter: 14_000, durationMs: 21_000 };
        const marker = summaryMarkerMessage("summary", { kind: "summary", id: "c-1", tokensBefore: 162_000, durationMs: 21_000 });
        return {
            seq,
            envelope: envelopeMessage(marker),
            message: marker,
            displayEnvelope: envelopeDisplayMessages([{ id: "c-1", role: "system", parts: [{ type: "data-compaction", id: "c-1", data }] }]),
        };
    }

    it("gives two assistant messages with the divider between them for a divider between two rounds", () => {
        const replay = storedMessagesToChat([
            openingRow(0, { status: "done", usage }),
            roundRow(3, [{ type: "text", text: "first" }]),
            dividerRow(9, "done"),
            roundRow(11, [{ type: "text", text: "second" }], "a-2"),
        ]);

        expect(replay.map((m) => [m.role, m.id])).toEqual([
            ["user", "u-0"],
            ["assistant", "a-1"],
            ["system", "c-1"],
            ["assistant", "a-2"],
        ]);
        expect(presentAt(replay, 2).parts).toEqual([
            { type: "data-compaction", id: "c-1", status: "done", tokensBefore: 162_000, tokensAfter: 14_000, durationMs: 21_000 },
        ]);
        expect(presentAt(replay, 3).usage).toEqual(usage);
    });

    it("gives the divider of a drop with the status failed", () => {
        const replay = storedMessagesToChat([openingRow(0), roundRow(3, [{ type: "text", text: "first" }]), dividerRow(9, "failed")]);

        expect(presentAt(replay, 2).parts).toEqual([
            { type: "data-compaction", id: "c-1", status: "failed", tokensBefore: 162_000, tokensAfter: 14_000, durationMs: 21_000 },
        ]);
    });

    it("keeps a failure note as a system message after the assistant message of its turn", () => {
        const noteText = "[Turn Failed]\nThe turn stopped before it finished. Reason: The model request failed.";
        const note = syntheticRecordMessage(noteText);
        const replay = storedMessagesToChat([
            openingRow(0, { status: "failed", reason: "The model request failed.", usage }),
            roundRow(1, [{ type: "text", text: "first" }]),
            {
                seq: 4,
                envelope: envelopeMessage(note),
                message: note,
                displayEnvelope: envelopeDisplayMessages([{ id: "note", role: "system", parts: [{ type: "text", text: noteText }] }]),
            },
        ]);

        expect(replay.map((m) => m.role)).toEqual(["user", "assistant", "system"]);
        expect(presentAt(replay, 2).parts).toEqual([{ type: "text", text: noteText }]);
        expect(presentAt(replay, 1).usage).toEqual(usage);
        expect(presentAt(replay, 1).interrupted).toBeUndefined();
    });
});
