import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { ChatMessage } from "@inflexa-ai/harness/contracts/index.js";

import type { MessageList, ThreadStreamEvent, WithdrawResponse } from "../../../api/conversation.ts";
import type { ClientError } from "../../../client/api.ts";
import {
    abort,
    armInterrupt,
    canRetract,
    errorMsg,
    interruptArmed,
    loadMessages,
    messages,
    openThreadStream,
    resetHotState,
    retract,
    send,
    type AbortOpts,
    type RetractOpts,
    type SendOpts,
    type ThreadStreamOpts,
} from "../conversation.ts";
import { channelOf } from "../../../test_support/stream.ts";
import { chatStatus } from "../status.ts";
import { __resetNoticesForTest, currentNotice } from "../notice.ts";
import { present } from "../../../lib/present.ts";

// The interrupt and the retract over the stream of the thread. The stream is a fake channel of thread events, and the
// server answers each message with `queued` unless a case replaces it: a retract takes back only a message that waits.
const SID = "s1";
const AID = "a1";
const ROUTE_SOURCE = { agentId: "chat", callPath: ["chat"] };

type FakeThread = ThreadStreamOpts &
    SendOpts &
    AbortOpts & {
        readonly aborted: string[];
        readonly withdrawn: string[];
        readonly event: (event: ThreadStreamEvent) => Promise<void>;
    };

/** A thread whose stream the case drives, whose server queues each message, and whose withdraw gives `withdraw`. */
function fakeThread(withdraw: WithdrawResponse["kind"] = "withdrawn"): FakeThread & { readonly retractOpts: RetractOpts } {
    const channel = channelOf<ThreadStreamEvent>();
    const aborted: string[] = [];
    const withdrawn: string[] = [];
    return {
        aborted,
        withdrawn,
        event: (event) => channel.send(event),
        streamThread: () => okAsync(channel.frames),
        fetchBackground: () => okAsync({ items: [], total: 0, page: 0, perPage: 0, hasMore: false }),
        fetchAgents: () => okAsync({ agents: [], total: 0, page: 0, perPage: 0, hasMore: false }),
        fetchTurn: () => errAsync({ type: "http", status: 404, body: { error: "not_found", message: "Turn not found." } }),
        sleep: (_ms, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
        postMessage: (_analysisId, _threadId, messageId) => okAsync({ messageId, turnId: "turn-1", disposition: "queued" as const }),
        abortTurn: (_analysisId, _threadId, turnId) => {
            aborted.push(turnId);
            return okAsync({ turnId, outcome: "aborting" });
        },
        retractOpts: {
            withdraw: (_analysisId, _threadId, id) => {
                withdrawn.push(id);
                return okAsync({ kind: withdraw });
            },
        },
    };
}

/** Open the stream of the thread and start the turn `turn-1` on it. */
async function openWithTurn(thread: FakeThread): Promise<void> {
    void openThreadStream(AID, SID, thread);
    await thread.event({ type: "turn-started", turnId: "turn-1", origin: "user", openedAt: new Date().toISOString(), cursor: "c1" });
}

function messageList(list: ChatMessage[]): MessageList {
    return { messages: list, total: list.length, page: 0, perPage: list.length, hasMore: false, before: null, cursor: null };
}

beforeEach(() => {
    resetHotState();
    __resetNoticesForTest();
});
afterEach(() => {
    resetHotState();
    __resetNoticesForTest();
});

describe("canRetract gates the retract window", () => {
    test("no message waits: nothing to retract", () => {
        expect(canRetract()).toBe(false);
    });

    test("a message that waits in the inbox can be retracted, and one that a turn took cannot", async () => {
        const thread = fakeThread();
        await openWithTurn(thread);
        await send({ sessionId: SID, analysisId: AID, userText: "also this" }, thread);
        expect(canRetract()).toBe(true);

        const id = present(messages[0]).id;
        await thread.event({
            type: "frame",
            turnId: "turn-1",
            frame: { type: "message-start", messageId: id, role: "user", text: "also this", source: ROUTE_SOURCE },
            cursor: "c2",
        });
        expect(messages[0]?.delivery).toBe("taken");
        expect(canRetract()).toBe(false);
    });
});

describe("retract while the message waits", () => {
    test("withdraws the message, removes it, and puts its text back in the composer", async () => {
        const thread = fakeThread("withdrawn");
        await openWithTurn(thread);
        await send({ sessionId: SID, analysisId: AID, userText: "original text" }, thread);
        const id = present(messages[0]).id;

        const seeded: string[] = [];
        await retract((text) => seeded.push(text), thread.retractOpts);

        expect(thread.withdrawn).toEqual([id]);
        expect(messages.length).toBe(0);
        expect(seeded).toEqual(["original text"]);
        expect(canRetract()).toBe(false);
    });

    test("a message that a turn took in the meantime stays, with a notice, and the composer stays empty", async () => {
        const thread = fakeThread("not_new");
        await openWithTurn(thread);
        await send({ sessionId: SID, analysisId: AID, userText: "original text" }, thread);

        const seeded: string[] = [];
        await retract((text) => seeded.push(text), thread.retractOpts);

        expect(messages.length).toBe(1);
        expect(seeded).toEqual([]);
        expect(currentNotice()?.text).toContain("took it already");
    });

    test("a failed withdraw keeps the message and raises an error notice", async () => {
        const thread = fakeThread();
        await openWithTurn(thread);
        await send({ sessionId: SID, analysisId: AID, userText: "original text" }, thread);

        await retract(() => undefined, {
            withdraw: () => errAsync<WithdrawResponse, ClientError>({ type: "http", status: 500, body: { error: "internal_error", message: "down" } }),
        });

        expect(messages.length).toBe(1);
        expect(currentNotice()?.kind).toBe("error");
    });
});

describe("the abort reaches the server by the turn id", () => {
    test("abort sends the abort of the live turn one time, and the end of the turn comes on the stream", async () => {
        const thread = fakeThread();
        await openWithTurn(thread);
        abort(thread);
        abort(thread);
        expect(thread.aborted).toEqual(["turn-1"]);

        await thread.event({ type: "turn-ended", turnId: "turn-1", outcome: "aborted", cursor: "c3" });
        expect(chatStatus()).toBe("idle");
    });

    test("abort with no live turn sends nothing", () => {
        const thread = fakeThread();
        abort(thread);
        expect(thread.aborted).toEqual([]);
    });
});

describe("the interrupt arm window", () => {
    // The production 5-second lapse (INTERRUPT_ARM_WINDOW_MS) is never waited out. The expiry PATH is exercised
    // through armInterrupt's window override (a 1ms window).
    test("armInterrupt arms the window; a re-arm keeps it armed", () => {
        expect(interruptArmed()).toBe(false);
        armInterrupt();
        expect(interruptArmed()).toBe(true);
        armInterrupt();
        expect(interruptArmed()).toBe(true);
    });

    test("the armed window lapses to disarmed when its timer elapses", async () => {
        armInterrupt(1);
        expect(interruptArmed()).toBe(true);
        await Promise.sleep(10);
        expect(interruptArmed()).toBe(false);
    });

    test("resetHotState disarms an armed window", () => {
        armInterrupt();
        resetHotState();
        expect(interruptArmed()).toBe(false);
    });

    test("a turn ending disarms a window armed mid-turn", async () => {
        const thread = fakeThread();
        await openWithTurn(thread);
        armInterrupt();
        await thread.event({ type: "turn-ended", turnId: "turn-1", outcome: "done", cursor: "c3" });
        expect(interruptArmed()).toBe(false);
    });

    test("firing the abort disarms the window, and a re-arm while the turn dies stays disarmed", async () => {
        const thread = fakeThread();
        await openWithTurn(thread);
        armInterrupt();
        abort(thread);
        expect(interruptArmed()).toBe(false);
        armInterrupt();
        expect(interruptArmed()).toBe(false);
    });
});

describe("the interrupted marker on an aborted turn", () => {
    test("a turn that streamed output keeps its assistant message with the muted marker", async () => {
        const thread = fakeThread();
        await openWithTurn(thread);
        await thread.event({ type: "frame", turnId: "turn-1", frame: { type: "text-delta", text: "partial answer", source: ROUTE_SOURCE }, cursor: "c2" });
        await thread.event({ type: "turn-ended", turnId: "turn-1", outcome: "aborted", cursor: "c3" });

        expect(messages.length).toBe(1);
        expect(messages[0]?.interrupted).toBe(true);
        expect(chatStatus()).toBe("idle");
        expect(errorMsg()).toBeNull();
    });

    test("a turn that produced nothing leaves no assistant message and no marker", async () => {
        const thread = fakeThread();
        await openWithTurn(thread);
        await thread.event({ type: "turn-ended", turnId: "turn-1", outcome: "aborted", cursor: "c3" });

        expect(messages.length).toBe(0);
        expect(chatStatus()).toBe("idle");
    });
});

describe("the interrupted marker survives a transcript reload", () => {
    test("a loaded transcript flags the marked message and leaves the unmarked one clean", async () => {
        const transcript: ChatMessage[] = [
            { id: "u1", role: "user", parts: [{ type: "text", text: "?" }] },
            { id: "a1", role: "assistant", parts: [{ type: "text", text: "partial answer" }], interrupted: true },
        ];
        await loadMessages(AID, SID, { fetchMessages: () => okAsync(messageList(transcript)) });

        expect(messages[0]?.interrupted).toBeUndefined();
        expect(messages[1]?.interrupted).toBe(true);
    });

    test("a call cut off mid-flight replays as incomplete, never as a success or a failure", async () => {
        const replay: ChatMessage[] = [
            {
                id: "a1",
                role: "assistant",
                interrupted: true,
                parts: [
                    { type: "tool-call", toolCallId: "t1", toolName: "read_file", outcome: "incomplete", detail: "scripts/run.py" },
                    { type: "tool-call", toolCallId: "t2", toolName: "grep", outcome: "denied" },
                ],
            },
        ];
        await loadMessages(AID, SID, { fetchMessages: () => okAsync(messageList(replay)) });

        const calls = messages[0]?.parts.filter((p) => p.type === "tool-call") ?? [];
        expect(calls.map((p) => p.outcome)).toEqual(["incomplete", "denied"]);
        expect(messages[0]?.interrupted).toBe(true);
    });
});
