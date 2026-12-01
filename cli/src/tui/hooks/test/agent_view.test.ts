import { afterEach, describe, expect, test } from "bun:test";
import { errAsync, okAsync } from "neverthrow";

import type { AgentInstance, ThreadStreamEvent } from "../../../api/conversation.ts";
import { channelOf } from "../../../test_support/stream.ts";
import {
    agentViewEntries,
    closeAgentView,
    openAgentView,
    viewedAgent,
    type AgentViewOpts,
} from "../agent_view.ts";

const AID = "a1";
const planner: AgentInstance = {
    handle: "planner",
    kind: "planner",
    threadId: "planner-1",
    state: "working",
    generation: 0,
    lastActiveAt: "2026-12-01T09:00:00.000Z",
};
const SOURCE = { agentId: "planner", callPath: ["chat", "planner"] };

afterEach(() => closeAgentView());

/** A fake server whose first stream is a channel, and which records each stream that the view opens. */
function fakeStreams(): {
    opts: AgentViewOpts;
    channel: ReturnType<typeof channelOf<ThreadStreamEvent>>;
    opened: string[];
    waits: number[];
} {
    const channel = channelOf<ThreadStreamEvent>();
    const opened: string[] = [];
    const waits: number[] = [];
    return {
        channel,
        opened,
        waits,
        opts: {
            streamFromStart: (_analysisId, threadId) => {
                opened.push(`start:${threadId}`);
                return okAsync(channel.frames);
            },
            streamAfter: (_analysisId, threadId, after) => {
                opened.push(`after:${threadId}:${after}`);
                return errAsync({ type: "aborted" });
            },
            // The first wait ends at once. Each later wait ends at the close, thus a failed open does not spin.
            sleep: (ms, signal) =>
                waits.push(ms) && opened.length < 2
                    ? Promise.resolve()
                    : new Promise((resolve) => {
                          signal.addEventListener("abort", () => resolve(), { once: true });
                      }),
        },
    };
}

describe("the conversation of an agent instance", () => {
    test("reads the instance stream from its start: the messages, the turns, and the calls at each depth", async () => {
        const { opts, channel, opened } = fakeStreams();
        void openAgentView(AID, planner, opts);
        expect(viewedAgent()).toEqual(planner);
        await channel.send({
            type: "item",
            itemId: "agent.message:planner-1:call-1",
            kind: "agent.message",
            source: "thread:chat-1",
            display: { title: "Message to planner", detail: "Plan a DE analysis." },
            state: "queued",
            cursor: "c1",
        });
        await channel.send({
            type: "turn-started",
            turnId: "turn-1",
            origin: "notification",
            openedAt: "2026-12-01T10:00:00.000Z",
            cursor: "c2",
        });
        await channel.send({
            type: "item",
            itemId: "agent.message:planner-1:call-1",
            kind: "agent.message",
            source: "thread:chat-1",
            display: { title: "Message to planner", detail: "Plan a DE analysis." },
            state: "taken",
            turnId: "turn-1",
            cursor: "c3",
        });
        await channel.send({
            type: "frame",
            turnId: "turn-1",
            frame: {
                type: "tool-started",
                toolUseId: "t1",
                name: "read_file",
                detail: "profile.md",
                source: SOURCE,
            },
            cursor: "c4",
        });
        await channel.send({
            type: "frame",
            turnId: "turn-1",
            frame: {
                type: "tool-finished",
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
                durationMs: 12,
                source: SOURCE,
            },
            cursor: "c5",
        });
        await channel.send({ type: "turn-ended", turnId: "turn-1", outcome: "done", cursor: "c6" });

        expect(opened).toEqual(["start:planner-1"]);
        expect(agentViewEntries()).toEqual([
            {
                kind: "message",
                id: "agent.message:planner-1:call-1",
                title: "Message to planner",
                detail: "Plan a DE analysis.",
            },
            { kind: "turn", id: "turn-1", state: "done" },
            {
                kind: "call",
                id: "t1",
                name: "read_file",
                detail: "profile.md",
                status: "ok",
                durationMs: 12,
            },
        ]);
    });

    test("a break opens the stream again after the last event, and a close clears the view", async () => {
        const { opts, channel, opened, waits } = fakeStreams();
        const reading = openAgentView(AID, planner, opts);
        await channel.send({
            type: "turn-started",
            turnId: "turn-1",
            origin: "notification",
            openedAt: "2026-12-01T10:00:00.000Z",
            cursor: "c7",
        });
        channel.close();
        // The second open fails as aborted, and the loop waits, then opens again from the same cursor.
        while (opened.length < 2) await Promise.sleep(0);
        expect(opened.slice(0, 2)).toEqual(["start:planner-1", "after:planner-1:c7"]);
        // The wait doubles after each break in a row, the same as the stream of the chat.
        while (waits.length < 2) await Promise.sleep(0);
        expect(waits).toEqual([1_000, 2_000]);
        closeAgentView();
        await reading;
        expect(viewedAgent()).toBeNull();
        expect(agentViewEntries()).toEqual([]);
    });
});
