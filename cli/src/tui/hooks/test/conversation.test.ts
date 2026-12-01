import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { err, errAsync, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { createRoot } from "solid-js";
import {
    toChatFrame,
    type ChatFrame,
    type ChatMessage,
    type CompactionPart,
    type FileReferencePart,
    type MessagePart,
    type PlanPart,
    type PresentationPart,
    type RunCardPart,
} from "@inflexa-ai/harness/contracts/index.js";

import type { MessageList, ThreadStreamEvent, TurnSummary } from "../../../api/conversation.ts";
import type { ClientError } from "../../../client/api.ts";
import {
    type AbortOpts,
    applyServerFrame,
    errorMsg,
    lastTurnFailure,
    loadMessages,
    type LoadOpts,
    hasPromptHistory,
    messages,
    noteAskFeedback,
    pollOpenThread,
    promptHistory,
    resetHotState,
    send,
    sessionOpenables,
    stopPausedTurn,
    streamPartId,
    streamText,
    type SendOpts,
    type ThreadStreamOpts,
    openThreadStream,
    openConversation,
    openThreadAttention,
    canSendNow,
    sendNow,
    SEND_NOW_DELAY_MS,
    __setSendNowDelayForTest,
    watchServerStateErrors,
} from "../conversation.ts";
import { dockedPause } from "../pauses.ts";
import { __resetBootForTest, __setBootStateForTest, type BootState } from "../boot.ts";
import { activeAsk, queuedCount } from "../asks.ts";
import { __resetNoticesForTest, currentNotice } from "../notice.ts";
import { backgroundItems } from "../background.ts";
import { agentInstances, refreshAgentInstances, setAgentInstances } from "../agents.ts";
import { chatStatus, modelRetry, type ModelRetryStatus } from "../status.ts";
import {
    isKnownPart,
    readFileReference,
    readPlanCard,
    readPresentation,
} from "../../../modules/harness/chat_printer.ts";
import type { LiveAskPart, LiveTextPart, LiveToolCallPart, Part } from "../../../types/session.ts";
import { channelOf, streamOf } from "../../../test_support/stream.ts";
import { conversationSummary } from "../../../test_support/threads.ts";
import { present } from "../../../lib/present.ts";

// The conversation state is a module singleton (one chat screen at a time), so reset it between
// cases. resetHotState() clears messages/stream/error/adapter state and returns status to idle.
//
// The local server is a fake: each turn is a stream of the frames that the chat route sends, and the
// cases drive it with the events of the agent loop, which the fake translates with `toChatFrame`, as
// the route does. The route tests (`server/routes/test/conversation.test.ts`) pin what the server does.
const SID = "s1";
const AID = "a1";
// The source of the top-level chat agent: its call path has one entry.
const ROOT = { agentId: "tui-chat", callPath: ["tui-chat"] };
// The source that the chat route gives a text delta of the root provider, and its terminal frame.
const ROUTE_SOURCE = { agentId: "chat", callPath: ["chat"] };
// A plan step that the schema of a `data-plan` part accepts.
const PLAN_STEP: NonNullable<PlanPart["steps"]>[number] = {
    id: "s1",
    name: "QC",
    agent: "prep",
    question: "Is the matrix clean?",
    depends_on: [],
    maxSteps: 30,
};

/** One event that the agent loop emits, which the chat route turns into a frame. */
type LoopEvent = Parameters<typeof toChatFrame>[0];

/** Send the frame of one loop event to the hook. It resolves after the hook applied the frame. */
type Emit = (event: LoopEvent) => Promise<void>;

/** Send a frame as it is, for a kind that no event of the agent loop gives, for example `text-superseded`. */
type SendFrame = (frame: ChatFrame) => Promise<void>;

/** What a turn of the fake server ends with: the fields of the summary that `GET {T}/turns/:turnId` gives. */
type End = Pick<TurnSummary, "status"> &
    Partial<Pick<TurnSummary, "opened" | "turnUsage" | "fallbackText" | "storeFailed" | "failure">>;

/** The end of a turn that answered. */
function done(over: Partial<End> = {}): End {
    return { status: "done", opened: true, ...over };
}

// The failure of an assertion inside the drive of a fake turn. The drive runs apart from the case, thus
// the failure reaches the case here, and `afterEach` asserts that none happened.
const driveFailures: unknown[] = [];

/** The frame that ends the stream of a turn: `error` for a failed turn, else `finish`, as the harness writes them. */
function terminalFrame(end: End): ChatFrame {
    if (end.status === "failed")
        return {
            type: "error",
            message: end.failure?.message ?? "The turn failed.",
            source: ROUTE_SOURCE,
        };
    return { type: "finish", source: ROUTE_SOURCE, finishReason: "stop", turnUsage: end.turnUsage };
}

/** The outcome that the `turn-ended` event of the stream gives for `end`. */
function outcomeOf(end: End): "done" | "aborted" | "failed" {
    if (end.status === "aborted") return "aborted";
    if (end.status === "failed" || end.status === "running") return "failed";
    return "done";
}

/** A cursor that no case reads: the fake server takes no `Last-Event-ID`. */
let cursorCount = 0;
function nextCursor(): string {
    cursorCount += 1;
    return `cursor-${cursorCount}`;
}

/** A fake of the local server, with what the hook sent it. */
type FakeServer = SendOpts &
    ThreadStreamOpts &
    AbortOpts & {
        /** Each message that opened a turn. */
        readonly started: { analysisId: string; threadId: string; message: string }[];
        /** Each turn id that the hook sent an abort for. */
        readonly aborted: string[];
        /** Each message that joined the inbox of the turn that ran. */
        readonly posted: { messageId: string; message: string }[];
        /** Send one event of the thread, as a turn of a different client or a wake turn gives it. Resolves when the hook applied it. */
        readonly event: (event: ThreadStreamEvent) => Promise<void>;
        /** Resolves when each turn that a message started ended, and the hook applied its end. */
        readonly settled: () => Promise<void>;
    };

/**
 * A server whose thread stream gives a turn for each message that finds no turn: `turn-started`, the user
 * `message-start` of the message, the frames of what `drive` emits, the terminal frame of `end`, then
 * `turn-ended`. Its summary is `end`. A message that comes while a turn runs joins its inbox.
 */
function fakeServer(
    end: End,
    drive: (emit: Emit, sendFrame: SendFrame) => void | Promise<void> = () => {},
): FakeServer {
    const started: FakeServer["started"] = [];
    const aborted: string[] = [];
    const posted: FakeServer["posted"] = [];
    const channel = channelOf<ThreadStreamEvent>();
    const turns: Promise<void>[] = [];
    let running: string | null = null;
    let count = 0;
    const event = (e: ThreadStreamEvent): Promise<void> => channel.send(e);
    return {
        started,
        aborted,
        posted,
        event,
        settled: async () => {
            for (let seen = 0; seen < turns.length; seen = turns.length) await Promise.all(turns);
        },
        postMessage: (analysisId, threadId, messageId, message) => {
            if (running !== null) {
                posted.push({ messageId, message });
                return okAsync({ messageId, turnId: running, disposition: "queued" as const });
            }
            started.push({ analysisId, threadId, message });
            const turnId = `turn-${++count}`;
            running = turnId;
            const frame = (f: ChatFrame): Promise<void> =>
                event({ type: "frame", turnId, frame: f, cursor: nextCursor() });
            const emit: Emit = (loopEvent) => {
                const f = toChatFrame(loopEvent, ROUTE_SOURCE);
                return f === null ? Promise.resolve() : frame(f);
            };
            turns.push(
                (async () => {
                    await event({
                        type: "turn-started",
                        turnId,
                        origin: "user",
                        openedAt: new Date().toISOString(),
                        cursor: nextCursor(),
                    });
                    await frame({
                        type: "message-start",
                        messageId,
                        role: "user",
                        text: message,
                        source: ROUTE_SOURCE,
                    });
                    try {
                        await drive(emit, frame);
                    } catch (cause) {
                        driveFailures.push(cause);
                    }
                    await frame(terminalFrame(end));
                    running = null;
                    await event({
                        type: "turn-ended",
                        turnId,
                        outcome: outcomeOf(end),
                        cursor: nextCursor(),
                    });
                })(),
            );
            return okAsync({ messageId, turnId, disposition: "started" as const });
        },
        abortTurn: (_analysisId, _threadId, turnId) => {
            aborted.push(turnId);
            return okAsync({ turnId, outcome: "aborting" });
        },
        streamThread: () => okAsync(channel.frames),
        fetchBackground: () =>
            okAsync({ items: [], total: 0, page: 0, perPage: 0, hasMore: false }),
        fetchAgents: () => okAsync({ agents: [], total: 0, page: 0, perPage: 0, hasMore: false }),
        fetchTurn: (analysisId, threadId, turnId) =>
            okAsync({
                turnId,
                threadId,
                analysisId,
                startedAt: "2026-10-02T00:00:00.000Z",
                ...end,
            }),
        // The fake stream never breaks, thus a wait ends only with the stream.
        sleep: (_ms, signal) =>
            new Promise((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true }),
            ),
    };
}

/** Open the stream of the thread `SID` over `server`, send `userText`, and wait until the turn of the message ended. */
async function run(server: FakeServer, userText: string): Promise<void> {
    if (!streamsOpen.has(server)) {
        streamsOpen.add(server);
        void openThreadStream(AID, SID, server);
    }
    await send({ sessionId: SID, analysisId: AID, userText }, server);
    await server.settled();
}
const streamsOpen = new WeakSet<FakeServer>();

/** A server that refuses each message, with `error`. */
function refusingServer(error: ClientError): FakeServer {
    return { ...fakeServer(done()), postMessage: () => errAsync(error) };
}

/** The refusal of the chat route for a thread of a different analysis. */
const THREAD_NOT_FOUND: ClientError = {
    type: "http",
    status: 404,
    body: { error: "not_found", message: "Thread not found." },
};

/** The refusal of the chat route for a turn that could not prepare. */
const PREPARE_FAILED: ClientError = {
    type: "http",
    status: 500,
    body: { error: "internal_error", message: "The server failed to handle the request." },
};

/** A transcript as `GET {T}/messages` gives it. */
function messageList(list: ChatMessage[]): MessageList {
    return {
        messages: list,
        total: list.length,
        page: 0,
        perPage: list.length,
        hasMore: false,
        before: null,
        cursor: null,
    };
}

/** Load options whose read gives `list`. */
function loadOf(list: ChatMessage[]): LoadOpts {
    return { fetchMessages: () => okAsync(messageList(list)) };
}

function findPart<T extends Part>(pred: (p: Part) => p is T): T | undefined {
    for (const m of messages) {
        for (const p of m.parts) if (pred(p)) return p;
    }
    return undefined;
}

/** The first part that `pred` matches. A missing part fails the test. */
function requirePart<T extends Part>(pred: (p: Part) => p is T): T {
    const part = findPart(pred);
    expect(part).toBeDefined();
    // `expect` above fails the case when no part matched.
    return present(part);
}

const isToolCall = (p: Part): p is LiveToolCallPart => p.type === "tool-call";

beforeEach(() => {
    resetHotState();
    __resetNoticesForTest();
});
afterEach(() => {
    resetHotState();
    __resetNoticesForTest();
    expect(driveFailures.splice(0)).toEqual([]);
});

describe("the thread stream drives the adapter", () => {
    test("pushes user + assistant messages and starts the turn on the analysis and the thread = sessionId", async () => {
        const server = fakeServer(done({ fallbackText: "a table of samples" }));
        await run(server, "what's the schema?");

        expect(messages.length).toBe(2);
        expect(messages[0]?.role).toBe("user");
        expect(messages[1]?.role).toBe("assistant");
        const userText = messages[0]?.parts[0];
        expect(userText?.type).toBe("text");
        if (userText?.type === "text") expect(userText.text).toBe("what's the schema?");

        expect(server.started).toEqual([
            { analysisId: AID, threadId: SID, message: "what's the schema?" },
        ]);
    });

    test("text deltas accumulate live, then flush into the stored part on done", async () => {
        const server = fakeServer(
            done({ fallbackText: "ignored on a streamed turn" }),
            async (emit) => {
                await emit({ type: "text-delta", text: "Each analysis " });
                await emit({ type: "text-delta", text: "row carries a slug." });
                // Snapshot mid-turn accumulation before the end flushes it.
                expect(streamText()).toBe("Each analysis row carries a slug.");
                expect(streamPartId()).not.toBeNull();
            },
        );
        await run(server, "?");

        const part = messages[1]?.parts[0];
        expect(part?.type).toBe("text");
        if (part?.type === "text") expect(part.text).toBe("Each analysis row carries a slug.");
        expect(streamPartId()).toBeNull();
        expect(streamText()).toBe("");
        expect(chatStatus()).toBe("idle");
    });

    test("fallbackText renders when the turn produced no deltas", async () => {
        await run(fakeServer(done({ fallbackText: "no-stream answer" })), "?");
        const part = messages[1]?.parts[0];
        expect(part?.type === "text" ? part.text : undefined).toBe("no-stream answer");
    });

    test("tool started/finished pair into one part with an outcome + duration", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
            });
        });
        await run(server, "?");
        const tool = findPart(isToolCall);
        expect(tool?.toolName).toBe("read_file");
        expect(tool?.outcome).toBe("ok");
        expect(tool?.durationMs).toBeGreaterThanOrEqual(0);
        // A start+finish for one id collapses to a single part, not two.
        expect(messages[1]?.parts.filter((p) => p.type === "tool-call").length).toBe(1);
    });

    test("each chip reports its own frame's duration, not a shared round figure", async () => {
        // The adapter's own bracket measures the ROUND, because the harness emits
        // every start before it dispatches and every finish after the round
        // settles. Only the harness figure separates the two calls.
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "tool-started", source: ROOT, toolUseId: "slow", name: "read_file" });
            void emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "fast",
                name: "list_files",
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "slow",
                name: "read_file",
                outcome: "ok",
                durationMs: 480,
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "fast",
                name: "list_files",
                outcome: "ok",
                durationMs: 3,
            });
        });
        await run(server, "?");

        const chips = present(messages[1]).parts.filter(isToolCall);
        expect(chips.map((c) => c.durationMs)).toEqual([480, 3]);
    });

    test("a zero duration from the harness is kept, not replaced by the bracket", async () => {
        // The fallback must be `??` and never `||`. A sub-millisecond call reports
        // a real `0`, and `||` would discard it for the round-wide bracket — the
        // exact false figure this requirement removes.
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t0", name: "list_files" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t0",
                name: "list_files",
                outcome: "ok",
                durationMs: 0,
            });
        });
        await run(server, "?");

        expect(findPart(isToolCall)?.durationMs).toBe(0);
    });

    test("a frame without a duration falls back to the observed elapsed time", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
            });
        });
        await run(server, "?");

        expect(typeof findPart(isToolCall)?.durationMs).toBe("number");
    });

    test("an unpaired finished frame still renders, and carries the frame's duration", async () => {
        // No start arrived, thus the adapter has no stamp of its own to bracket.
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "orphan",
                name: "grep",
                outcome: "ok",
                durationMs: 0,
            });
        });
        await run(server, "?");

        const tool = findPart(isToolCall);
        expect(tool?.toolName).toBe("grep");
        // There is no start stamp to bracket, thus `||` would yield `undefined` here.
        expect(tool?.durationMs).toBe(0);
    });

    test("tool error outcome is honored", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t9", name: "write_file" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t9",
                name: "write_file",
                outcome: "error",
            });
        });
        await run(server, "?");
        expect(findPart(isToolCall)?.outcome).toBe("error");
    });

    // A denial is the user refusing an approval. Folding it into `error` would report their own
    // decision as a fault of the tool, which is why the harness reports three outcomes and not two.
    test("a denied outcome is distinct from an error", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "t7",
                name: "execute_analysis",
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t7",
                name: "execute_analysis",
                outcome: "denied",
            });
        });
        await run(server, "?");
        expect(findPart(isToolCall)?.outcome).toBe("denied");
    });

    test("a described call carries its detail from tool-started onward", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "t2",
                name: "update_working_memory",
                detail: "hypothesis retire h3",
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t2",
                name: "update_working_memory",
                outcome: "ok",
                detail: "hypothesis retire h3",
            });
        });
        await run(server, "?");
        const tool = findPart(isToolCall);
        expect(tool?.detail).toBe("hypothesis retire h3");
        expect(tool?.outcome).toBe("ok");
    });

    // A tool that describes its own result names the outcome on the finish — the page it wrote, the
    // version it recorded. That fact does not exist at dispatch, so the chip must take the newer line.
    test("a present finished detail replaces the one the start showed", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "t4",
                name: "preview_report",
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t4",
                name: "preview_report",
                outcome: "ok",
                detail: "page /w/t4/index.html",
            });
        });
        await run(server, "?");
        const tool = findPart(isToolCall);
        expect(tool?.detail).toBe("page /w/t4/index.html");
        expect(tool?.outcome).toBe("ok");
    });

    // The finish can only improve the chip. A tool that describes no result finishes with no detail,
    // and blanking the started line there would lose the only description the call ever had.
    test("an absent finished detail never blanks the one the start showed", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "t5",
                name: "read_file",
                detail: "output/summary.md",
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t5",
                name: "read_file",
                outcome: "ok",
            });
        });
        await run(server, "?");
        expect(findPart(isToolCall)?.detail).toBe("output/summary.md");
    });

    // An error keeps the started detail by construction: the harness runs no result hook on a failed
    // call. The chip must show that line beside the failure, and not fall back to the bare tool name.
    test("a failed call keeps the detail its start showed", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "t6",
                name: "add_block",
                detail: 'add section "Summary"',
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t6",
                name: "add_block",
                outcome: "error",
                detail: 'add section "Summary"',
            });
        });
        await run(server, "?");
        const tool = findPart(isToolCall);
        expect(tool?.detail).toBe('add section "Summary"');
        expect(tool?.outcome).toBe("error");
    });

    test("a call from a tool with no hook carries no detail", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "t3",
                name: "search_semantic_scholar",
            });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t3",
                name: "search_semantic_scholar",
                outcome: "ok",
            });
        });
        await run(server, "?");
        // Absent, never an empty string — the block keys its layout off the field being undefined.
        expect(findPart(isToolCall)?.detail).toBeUndefined();
    });

    // Sub-agent frames used to be discarded outright, which made a long tool call indistinguishable
    // from a wedged one. They are ROUTED to the tool block they run inside — never to the transcript
    // root, where their sheer number would bury the conversation.
    describe("sub-agent activity routing", () => {
        const SUB = { agentId: "planner", callPath: ["tui-chat", "planner"] };
        const DEEPER = {
            agentId: "literature-reviewer",
            callPath: ["tui-chat", "planner", "literature-reviewer"],
        };

        // The line is LIVE state: it exists only while the call is running, and a turn that ends with
        // the call still open has it closed (and its activity cleared) by `drainOpenTools`. So these
        // read the store from inside the drive, after each frame applied, while the sub-agent works.
        function activityDuring(drive: (emit: Emit) => void): Promise<string | undefined> {
            let seen: string | undefined;
            const server = fakeServer(done(), async (emit) => {
                const applied: Promise<void>[] = [];
                drive((event) => {
                    const sent = emit(event);
                    applied.push(sent);
                    return sent;
                });
                await Promise.all(applied);
                seen = findPart(isToolCall)?.activity;
            });
            return run(server, "?").then(() => seen);
        }

        test("a sub-agent's frames update the running tool's activity line and create no block of their own", async () => {
            const activity = await activityDuring((emit) => {
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "plan_analysis",
                });
                void emit({ type: "iteration", source: SUB, index: 1, final: false });
                void emit({
                    type: "tool-started",
                    source: SUB,
                    toolUseId: "sub-1",
                    name: "search_papers",
                });
            });
            // The activity carries the sub-agent's newest work, attributed to who is doing it.
            expect(activity).toBe("planner: search_papers");

            const tools = messages[1]?.parts.filter((p) => p.type === "tool-call") ?? [];
            // Exactly ONE tool block: the top-level call. The sub-agent's own tool never became one.
            expect(tools.length).toBe(1);
            expect(tools[0]).toHaveProperty("toolName", "plan_analysis");
        });

        // A sub-agent spends most of a long call in a model request, before its first tool call too, and
        // an empty line there reads as a wedged call.
        test("the progress of a call is its activity line, and the transcript holds no part of it", async () => {
            const activity = await activityDuring((emit) => {
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "download_ref",
                });
                void emit({
                    type: "data-tool-progress",
                    source: ROOT,
                    data: { id: "progress-t1", toolUseId: "t1", text: "a.gmt: 1.0 MB of 4.0 MB" },
                });
            });
            expect(activity).toBe("a.gmt: 1.0 MB of 4.0 MB");
            expect(
                messages[1]?.parts.some((part) => part.type === "data-tool-progress") ?? false,
            ).toBe(false);
        });

        test("a sub-agent that starts a model request shows its thinking line", async () => {
            const activity = await activityDuring((emit) => {
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "plan_analysis",
                });
                void emit({ type: "iteration", source: SUB, index: 0, final: false });
            });
            expect(activity).toBe("planner: thinking");
        });

        test("the INNERMOST sub-agent owns the line — a shallower caller does not overwrite it", async () => {
            const activity = await activityDuring((emit) => {
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "plan_analysis",
                });
                void emit({
                    type: "tool-started",
                    source: DEEPER,
                    toolUseId: "sub-2",
                    name: "fetch_abstract",
                });
                // The planner is merely WAITING on the reviewer; its own call is not what is happening.
                void emit({
                    type: "tool-started",
                    source: SUB,
                    toolUseId: "sub-3",
                    name: "rank_papers",
                });
            });
            expect(activity).toBe("literature-reviewer: fetch_abstract");
        });

        test("the activity line is cleared when the call finishes", async () => {
            const server = fakeServer(done(), (emit) => {
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "plan_analysis",
                });
                void emit({
                    type: "tool-started",
                    source: SUB,
                    toolUseId: "sub-1",
                    name: "search_papers",
                });
                void emit({
                    type: "tool-finished",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "plan_analysis",
                    outcome: "ok",
                });
            });
            await run(server, "?");

            const tool = findPart(isToolCall);
            expect(tool?.outcome).toBe("ok");
            // A finished call has an outcome, which answers the same question better. Leaving the
            // activity would strand "planner: search_papers" under a chip that already says ok.
            expect(tool?.activity).toBeUndefined();
        });

        test("a sub-agent frame outside any tool call is dropped, not rendered at the root", async () => {
            const server = fakeServer(done(), (emit) => {
                void emit({
                    type: "tool-started",
                    source: SUB,
                    toolUseId: "sub-1",
                    name: "search_papers",
                });
            });
            await run(server, "?");
            // Nothing to be subordinate TO — and putting it at the root is the burial the rule prevents.
            expect(
                messages.flatMap((m) => m.parts).filter((p) => p.type === "tool-call").length,
            ).toBe(0);
        });
    });

    test("an unpaired tool-finished appends a finished part (no prior tool-started)", async () => {
        const server = fakeServer(done(), (emit) => {
            // No tool-started for this id — the finish must still render as a finished chip, not vanish.
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "orphan",
                name: "grep",
                outcome: "ok",
            });
        });
        await run(server, "?");
        const tool = findPart(isToolCall);
        expect(tool?.toolName).toBe("grep");
        expect(tool?.outcome).toBe("ok");
        // No matching tool-started → no start timestamp, so the duration is honestly unknown.
        expect(tool?.durationMs).toBeUndefined();
    });

    test("data-plan lands as the harness part, and the card reads it through readPlanCard", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-plan",
                source: ROOT,
                data: {
                    id: "plan-card-1",
                    planId: "pln-00000001",
                    title: "DE analysis",
                    steps: [PLAN_STEP],
                },
            });
        });
        await run(server, "?");
        const part = requirePart((p: Part): p is PlanPart => p.type === "data-plan");
        // The source of a frame routes the frame, and it is not a field of the part.
        expect(part).toEqual({
            type: "data-plan",
            id: "plan-card-1",
            planId: "pln-00000001",
            title: "DE analysis",
            steps: [PLAN_STEP],
        });
        const plan = readPlanCard(part);
        expect(plan.planId).toBe("pln-00000001");
        expect(plan.title).toBe("DE analysis");
        expect(plan.steps[0]?.id).toBe("s1");
        expect(plan.steps[0]?.name).toBe("QC");
        expect(plan.steps[0]?.agent).toBe("prep");
        expect(plan.steps[0]?.depends_on).toEqual([]);
    });

    test("data-run-card lands as the harness part", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-run-card",
                source: ROOT,
                data: {
                    id: "run-card-1",
                    runId: "run-1",
                    planId: "pln-00000001",
                    title: "DE run",
                    stepCount: 3,
                },
            });
        });
        await run(server, "?");
        const card = requirePart((p: Part): p is RunCardPart => p.type === "data-run-card");
        expect(card.runId).toBe("run-1");
        expect(card.title).toBe("DE run");
        expect(card.stepCount).toBe(3);
    });

    test("an invalid part of a known type is dropped at receipt, and the parts around it still land", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "text-delta", text: "before" });
            // A run card with no `runId` fails the check of its type.
            void emit({
                type: "data-run-card",
                source: ROOT,
                data: { id: "run-card-1", planId: "pln-00000001", title: "DE run", stepCount: 3 },
            });
            void emit({
                type: "data-run-card",
                source: ROOT,
                data: {
                    id: "run-card-2",
                    runId: "run-2",
                    planId: "pln-00000001",
                    title: "QC run",
                    stepCount: 1,
                },
            });
        });
        await run(server, "?");
        expect(messages[1]?.parts.map((p) => p.type)).toEqual(["text", "data-run-card"]);
        expect(requirePart((p: Part): p is RunCardPart => p.type === "data-run-card").runId).toBe(
            "run-2",
        );
    });

    test("an unknown data part stays in the transcript, not swallowed", async () => {
        const server = fakeServer(done(), (emit) => {
            // A `data-*` type with no first-class renderer still lands; the renderer shows it as a tagged mention.
            void emit({ type: "data-widget", source: ROOT, data: {} });
        });
        await run(server, "?");
        expect(messages[1]?.parts.map((p): string => p.type)).toEqual(["data-widget"]);
    });

    test("data-presentation (markdown) reads as an inline presentation", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-presentation",
                source: ROOT,
                data: {
                    id: "pres-1",
                    title: "Finding",
                    content: { kind: "markdown", body: "**TP53** up" },
                },
            });
        });
        await run(server, "?");
        const view = readPresentation(
            requirePart((p: Part): p is PresentationPart => p.type === "data-presentation"),
        );
        expect(view).toEqual({
            shape: "inline",
            title: "Finding",
            body: { kind: "markdown", body: "**TP53** up" },
        });
    });

    test("data-presentation (echart) is an openable entry carrying the spec + analysis scope", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-presentation",
                source: ROOT,
                data: {
                    id: "pres-chart",
                    title: "Volcano",
                    content: {
                        kind: "echart",
                        spec: { series: [{ type: "scatter" }] },
                        dataPath: "runs/r/out.csv",
                    },
                },
            });
        });
        await run(server, "?");
        const [openable] = sessionOpenables(AID);
        expect(openable?.analysisId).toBe(AID);
        const target = openable?.entry.target;
        expect(target?.kind).toBe("echart");
        if (target?.kind === "echart") {
            expect(target.presId).toBe("pres-chart");
            expect(target.dataPath).toBe("runs/r/out.csv");
            expect(target.spec).toEqual({ series: [{ type: "scatter" }] });
        }
    });

    test("data-file-reference reads as an openable gallery with a folder for multiple files", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-file-reference",
                source: ROOT,
                data: {
                    id: "pres-g",
                    title: "Figures",
                    files: [
                        { path: "runs/r/figures/a.png" },
                        { path: "runs/r/figures/b.png", caption: "heatmap" },
                    ],
                },
            });
        });
        await run(server, "?");
        const view = readFileReference(
            requirePart((p: Part): p is FileReferencePart => p.type === "data-file-reference"),
        );
        expect(view.entries.length).toBe(2);
        expect(view.entries[0]?.name).toBe("a.png");
        expect(view.entries[1]?.caption).toBe("heatmap");
        expect(view.folderPath).toBe("runs/r/figures");
        // Newest first: the last file of the gallery is the first openable.
        expect(sessionOpenables(AID).map((o) => o.entry.name)).toEqual(["b.png", "a.png"]);
    });

    test("sub-agent frames (callPath depth > 1) never enter the transcript", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "text-delta", text: "top-level " });
            // A deeper callPath => sub-agent traffic; its data part must not enter the transcript.
            void emit({
                type: "data-plan",
                source: { agentId: "planner", callPath: ["tui-chat", "planner"] },
                data: { planId: "hidden" },
            });
            void emit({
                type: "tool-started",
                source: { agentId: "planner", callPath: ["tui-chat", "planner"] },
                toolUseId: "sub",
                name: "hidden_tool",
            });
        });
        await run(server, "?");
        expect(findPart((p: Part): p is PlanPart => p.type === "data-plan")).toBeUndefined();
        expect(findPart(isToolCall)).toBeUndefined();
        // The top-level delta still flushed.
        const part = messages[1]?.parts[0];
        expect(part?.type === "text" ? part.text : undefined).toBe("top-level ");
    });

    test("aborted flushes what streamed, returns to idle, and sets no error", async () => {
        const server = fakeServer({ status: "aborted", opened: true }, (emit) => {
            void emit({ type: "text-delta", text: "partial answer" });
        });
        await run(server, "?");
        const part = messages[1]?.parts[0];
        expect(part?.type === "text" ? part.text : undefined).toBe("partial answer");
        expect(errorMsg()).toBeNull();
        expect(chatStatus()).toBe("idle");
    });

    test("failed surfaces the message of the server as the banner, with the details hint, and error status", async () => {
        const server = fakeServer({
            status: "failed",
            opened: true,
            failure: {
                message: "The turn failed: provider exploded",
                detailLines: ["Error: provider exploded"],
            },
        });
        await run(server, "?");
        expect(errorMsg()).toStartWith("The turn failed: provider exploded — ");
        expect(errorMsg()).toContain("for details");
        expect(chatStatus()).toBe("error");
    });

    test("the detail lines of a failed turn are retained for the details dialog", async () => {
        const detailLines = ["Error: rate limited", "  cause: provider: rate limited"];
        await run(
            fakeServer({
                status: "failed",
                opened: true,
                failure: { message: "The turn failed: provider: rate limited", detailLines },
            }),
            "?",
        );
        expect(lastTurnFailure()).toEqual(detailLines);
        expect(errorMsg()).not.toContain("[object Object]");
    });

    test("a new send clears the retained failure", async () => {
        await run(
            fakeServer({
                status: "failed",
                opened: true,
                failure: { message: "The turn failed: boom", detailLines: ["boom"] },
            }),
            "?",
        );
        expect(lastTurnFailure()).not.toBeNull();
        // The next send resets hot error state before running — the stale failure must not linger.
        await run(fakeServer(done({ fallbackText: "hi" })), "again");
        expect(lastTurnFailure()).toBeNull();
        expect(errorMsg()).toBeNull();
    });

    test("a filtered turn flushes its prose, then raises the content-filter banner with the server's detail", async () => {
        const server = fakeServer(
            {
                status: "filtered",
                opened: true,
                fallbackText: "partial prose",
                failure: {
                    message: "The model declined this request and stopped the turn.",
                    reason: "content_filter",
                    detailLines: ["content_filter: refusal"],
                },
            },
            () => {},
        );
        await run(server, "?");
        const part = messages[1]?.parts[0];
        expect(part?.type === "text" ? part.text : undefined).toBe("partial prose");
        expect(errorMsg()).toContain("content filter");
        expect(lastTurnFailure()).toEqual(["content_filter: refusal"]);
        expect(chatStatus()).toBe("error");
    });

    test("a refusal before the turn opens raises the banner: a server failure, and a thread that is gone", async () => {
        await send(
            { sessionId: SID, analysisId: AID, userText: "?" },
            refusingServer(PREPARE_FAILED),
        );
        expect(errorMsg()).toContain("Could not send the message");
        expect(errorMsg()).toContain("internal_error");
        expect(chatStatus()).toBe("error");

        resetHotState();
        await send(
            { sessionId: SID, analysisId: AID, userText: "?" },
            refusingServer(THREAD_NOT_FOUND),
        );
        expect(errorMsg()).toContain("no longer available");
        expect(chatStatus()).toBe("error");
    });

    test("a refused thread type is named by the server, and the empty bubble drops", async () => {
        const unresolved: ClientError = {
            type: "http",
            status: 500,
            body: {
                error: "internal_error",
                message: 'No agent is registered for "report" threads in this build.',
            },
        };
        await send({ sessionId: SID, analysisId: AID, userText: "?" }, refusingServer(unresolved));
        // The banner names the refused type — a retry cannot change which agents this build registered.
        expect(errorMsg()).toContain('"report"');
        expect(chatStatus()).toBe("error");
        // The details dialog holds the one line of the refusal.
        expect(lastTurnFailure()?.join("\n")).toContain('"report"');
        // A refusal comes before the turn opened, thus only the user message stands.
        expect(messages.length).toBe(1);
        expect(messages[0]?.role).toBe("user");
    });

    test("a store fault is surfaced non-fatally (turn still done, no error banner)", async () => {
        await run(fakeServer(done({ fallbackText: "done", storeFailed: true })), "?");
        // A save fault does not fail the turn: status is idle and the banner stays clear.
        expect(chatStatus()).toBe("idle");
        expect(errorMsg()).toBeNull();
        expect(currentNotice()?.text).toContain("Could not save the turn");
    });
});

describe("a message during a turn", () => {
    test("posts at once, shows `queued` below the live turn, and moves to its place when the turn takes it", async () => {
        let server: FakeServer | null = null;
        server = fakeServer(done(), async (emit, sendFrame) => {
            await emit({ type: "text-delta", text: "Working on it." });
            await send(
                { sessionId: SID, analysisId: AID, userText: "also check the QC" },
                present(server),
            );
            const posted = present(server?.posted[0]);
            expect(posted.message).toBe("also check the QC");
            expect(messages.map((m) => [m.role, m.delivery])).toEqual([
                ["user", undefined],
                ["assistant", undefined],
                ["user", "queued"],
            ]);

            await sendFrame({
                type: "message-start",
                messageId: posted.messageId,
                role: "user",
                text: "also check the QC",
                source: ROUTE_SOURCE,
            });
            await sendFrame({
                type: "message-start",
                messageId: "assistant-2",
                role: "assistant",
                source: ROUTE_SOURCE,
            });
            await emit({ type: "text-delta", text: "QC is clean." });
        });
        await run(server, "run the analysis");

        expect(messages.map((m) => [m.role, m.delivery])).toEqual([
            ["user", undefined],
            ["assistant", undefined],
            ["user", "taken"],
            ["assistant", undefined],
        ]);
        expect(messages[3]?.id).toBe("assistant-2");
        const reply = messages[3]?.parts[0];
        expect(reply?.type === "text" ? reply.text : undefined).toBe("QC is clean.");
        expect(server.started).toHaveLength(1);
    });

    test("a failed post during a turn leaves the message `not_delivered` with the banner, and the turn runs on", async () => {
        const server = fakeServer(done(), async () => {
            await send(
                { sessionId: SID, analysisId: AID, userText: "second" },
                { postMessage: () => errAsync(PREPARE_FAILED) },
            );
            expect(chatStatus()).toBe("busy");
        });
        await run(server, "first");

        expect(
            messages.find((m) => m.role === "user" && m.delivery === "not_delivered"),
        ).toBeDefined();
        expect(errorMsg()).toContain("Could not send the message");
    });

    test("a message that joined the inbox of a turn of a different client shows `queued`, and no assistant message shows", async () => {
        const server: SendOpts = {
            postMessage: (_analysisId, _threadId, messageId) =>
                okAsync({ messageId, turnId: "turn-other", disposition: "queued" as const }),
        };
        await send({ sessionId: SID, analysisId: AID, userText: "hi" }, server);

        expect(messages.map((m) => [m.role, m.delivery])).toEqual([["user", "queued"]]);
        expect(chatStatus()).toBe("idle");
    });
});

describe("the end of a turn comes from its stream when the summary is gone", () => {
    test("a `finish` frame with an unreadable summary ends the turn as done, with the usage of the frame", async () => {
        const turnUsage = { inputTokens: 40, outputTokens: 7 };
        const server: FakeServer = {
            ...fakeServer(
                done({ turnUsage }),
                (emit) => void emit({ type: "text-delta", text: "answer" }),
            ),
            fetchTurn: () => errAsync(PREPARE_FAILED),
        };
        await run(server, "?");
        expect(chatStatus()).toBe("idle");
        expect(errorMsg()).toBeNull();
        expect(messages[1]?.usage).toEqual(turnUsage);
    });

    test("an `error` frame with an unreadable summary raises its message", async () => {
        const server: FakeServer = {
            ...fakeServer({
                status: "failed",
                opened: true,
                failure: { message: "The turn failed: overloaded", detailLines: [] },
            }),
            fetchTurn: () => errAsync(PREPARE_FAILED),
        };
        await run(server, "?");
        expect(errorMsg()).toStartWith("The turn failed: overloaded");
        expect(chatStatus()).toBe("error");
    });

    test("a stream that breaks opens again from the cursor of the last event, after a wait, and no event applies two times", async () => {
        const broken: ClientError = {
            type: "unreachable",
            reason: "connection_failed",
            baseUrl: "http://127.0.0.1:1",
            cause: new Error("reset"),
        };
        const delta = (text: string, cursor: string): ThreadStreamEvent => ({
            type: "frame",
            turnId: "turn-x",
            frame: { type: "text-delta", text, source: ROUTE_SOURCE },
            cursor,
        });
        const afters: (string | null)[] = [];
        const waits: number[] = [];
        const second = channelOf<ThreadStreamEvent>();
        const server: FakeServer = {
            ...fakeServer(done()),
            streamThread: (_analysisId, _threadId, after) => {
                afters.push(after);
                if (afters.length === 1) {
                    return okAsync(
                        streamOf<Result<ThreadStreamEvent, ClientError>>([
                            ok({
                                type: "turn-started",
                                turnId: "turn-x",
                                origin: "user",
                                openedAt: new Date().toISOString(),
                                cursor: "c1",
                            }),
                            ok(delta("Hello ", "c2")),
                            err(broken),
                        ]),
                    );
                }
                return okAsync(second.frames);
            },
            sleep: (ms) => {
                waits.push(ms);
                return Promise.resolve();
            },
        };
        void openThreadStream(AID, SID, server);
        await second.send(delta("world.", "c3"));
        await second.send({ type: "turn-ended", turnId: "turn-x", outcome: "done", cursor: "c4" });

        expect(afters).toEqual([null, "c2"]);
        expect(waits).toEqual([1_000]);
        const part = messages[0]?.parts[0];
        expect(part?.type === "text" ? part.text : undefined).toBe("Hello world.");
        expect(chatStatus()).toBe("idle");
    });
});

describe("send() shows a retry of a model request until a later frame of the turn", () => {
    test("a model-retry frame sets the retry, a later frame clears it, and the transcript holds no part of it", async () => {
        const seen: (ModelRetryStatus | null)[] = [];
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "data-model-retry",
                source: ROOT,
                data: {
                    id: "request-1",
                    attempt: 2,
                    maxRetries: 10,
                    retryAt: "2026-10-27T10:00:00.000Z",
                    status: 503,
                },
            });
            seen.push(modelRetry());
            await emit({ type: "text-delta", text: "back" });
            seen.push(modelRetry());
        });
        await run(server, "?");

        expect(seen).toEqual([{ attempt: 2, maxRetries: 10, status: 503 }, null]);
        expect(messages[1]?.parts.some((part) => part.type === "data-model-retry") ?? false).toBe(
            false,
        );
    });
});

/** The start of every wait in the pause frames below. */
const PAUSED_AT = "2026-10-27T10:00:00.000Z";

describe("send() docks the pause prompt from the data-pause frames of the turn", () => {
    /** The pause of the turn as the prompt reads it: the turn, the state and cause of the shown wait, and the others. */
    function docked(): { turnId: string; state: string; cause: string; others: number } | null {
        const pause = dockedPause();
        return pause === null
            ? null
            : {
                  turnId: pause.turnId,
                  state: pause.wait.state,
                  cause: pause.wait.cause.kind,
                  others: pause.others,
              };
    }

    test("a paused root wait docks the prompt, and the frame `running` removes it", async () => {
        const seen: ReturnType<typeof docked>[] = [];
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "data-pause",
                source: ROOT,
                data: {
                    id: "turn-1",
                    workId: "turn-1",
                    workKind: "turn",
                    state: "paused",
                    cause: { kind: "host", reason: "payment_required" },
                    pausedAt: PAUSED_AT,
                    attempt: 0,
                },
            });
            seen.push(docked());
            await emit({
                type: "data-pause",
                source: ROOT,
                data: {
                    id: "turn-1",
                    workId: "turn-1",
                    workKind: "turn",
                    state: "running",
                    cause: { kind: "host", reason: "payment_required" },
                    pausedAt: PAUSED_AT,
                    endedAt: "2026-10-27T10:01:00.000Z",
                    end: "resume",
                },
            });
            seen.push(docked());
        });
        await run(server, "?");

        expect(seen).toEqual([
            { turnId: "turn-1", state: "paused", cause: "host", others: 0 },
            null,
        ]);
    });

    test("a paused sub-agent docks the prompt of its turn, and the transcript holds no part of it", async () => {
        const seen: ReturnType<typeof docked>[] = [];
        const reviewer = { agentId: "reviewer", callPath: ["tui-chat", "reviewer"] };
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "data-pause",
                source: reviewer,
                data: {
                    id: "turn-1-sub",
                    workId: "turn-1",
                    workKind: "turn",
                    state: "retrying",
                    cause: { kind: "outage" },
                    pausedAt: PAUSED_AT,
                    attempt: 1,
                    retryAt: "2026-10-27T10:00:00.000Z",
                },
            });
            seen.push(docked());
        });
        await run(server, "?");

        expect(seen).toEqual([{ turnId: "turn-1", state: "retrying", cause: "outage", others: 0 }]);
        expect(messages[1]?.parts.some((part) => part.type === "data-pause") ?? false).toBe(false);
    });

    test("the end of the turn removes a prompt that no frame `running` removed", async () => {
        const server = fakeServer({ status: "aborted", opened: true }, async (emit) => {
            await emit({
                type: "data-pause",
                source: ROOT,
                data: {
                    id: "turn-1",
                    workId: "turn-1",
                    workKind: "turn",
                    state: "paused",
                    cause: { kind: "credential" },
                    pausedAt: PAUSED_AT,
                    attempt: 0,
                },
            });
        });
        await run(server, "?");

        expect(dockedPause()).toBeNull();
    });

    test("the stop of the prompt of a turn that this client sends is the abort of the turn", async () => {
        const server = fakeServer({ status: "aborted", opened: true }, async (emit) => {
            await emit({
                type: "data-pause",
                source: ROOT,
                data: {
                    id: "turn-1",
                    workId: "turn-1",
                    workKind: "turn",
                    state: "paused",
                    cause: { kind: "credential" },
                    pausedAt: PAUSED_AT,
                    attempt: 0,
                },
            });
            const pause = dockedPause();
            if (pause !== null) stopPausedTurn(pause, present(server));
        });
        await run(server, "?");

        expect(server.aborted).toEqual(["turn-1"]);
    });
});

describe("send() handles data-ask parts: reconcile-by-id + the pending-asks store", () => {
    /** Every ask-card part on the assistant message, in mounted order. */
    function askCards(): LiveAskPart[] {
        return (messages[1]?.parts ?? []).filter(
            (p: Part): p is LiveAskPart => p.type === "data-ask",
        );
    }

    test("pending then resolved under one id reconciles to ONE card with the updated status", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-ask",
                source: ROOT,
                data: {
                    id: "ask-1",
                    title: "Run refs",
                    command: "inflexa refs list",
                    status: "pending",
                },
            });
            void emit({
                type: "data-ask",
                source: ROOT,
                data: {
                    id: "ask-1",
                    title: "Run refs",
                    command: "inflexa refs list",
                    status: "resolved",
                },
            });
        });
        await run(server, "?");

        const cards = askCards();
        expect(cards.length).toBe(1);
        expect(cards[0]?.id).toBe("ask-1");
        expect(cards[0]?.command).toBe("inflexa refs list");
        expect(cards[0]?.status).toBe("resolved");
    });

    test("a pending ask pushes the store as the head; its terminal re-emit settles it", async () => {
        const seen: { active: string | null; queued: number }[] = [];
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t", command: "c", status: "pending" },
            });
            seen.push({ active: activeAsk()?.askId ?? null, queued: queuedCount() });
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t", command: "c", status: "resolved" },
            });
            seen.push({ active: activeAsk()?.askId ?? null, queued: queuedCount() });
        });
        await run(server, "?");

        // Mid-turn: the pending push made ask-1 the head; the terminal re-emit drained it.
        expect(seen[0]).toEqual({ active: "ask-1", queued: 0 });
        expect(seen[1]).toEqual({ active: null, queued: 0 });
    });

    test("two concurrent pending asks queue FIFO; the head answers first", async () => {
        const seen: { active: string | null; queued: number }[] = [];
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t1", command: "c1", status: "pending" },
            });
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-2", title: "t2", command: "c2", status: "pending" },
            });
            seen.push({ active: activeAsk()?.askId ?? null, queued: queuedCount() });
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t1", command: "c1", status: "resolved" },
            });
            seen.push({ active: activeAsk()?.askId ?? null, queued: queuedCount() });
        });
        await run(server, "?");

        expect(seen[0]).toEqual({ active: "ask-1", queued: 1 });
        expect(seen[1]).toEqual({ active: "ask-2", queued: 0 });
        // Both cards remain in the transcript; ask-1 reconciled to resolved, ask-2 stays pending.
        expect(askCards().map((c) => `${c.id}:${c.status}`)).toEqual([
            "ask-1:resolved",
            "ask-2:pending",
        ]);
    });

    test("a terminal-only re-emit with no prior pending appends one settled card (append-if-missing)", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-9", title: "t", command: "c", status: "rejected" },
            });
        });
        await run(server, "?");

        const cards = askCards();
        expect(cards.length).toBe(1);
        expect(cards[0]?.id).toBe("ask-9");
        expect(cards[0]?.status).toBe("rejected");
        // A terminal-only emission never docks a prompt.
        expect(activeAsk()).toBeNull();
    });

    test("turn teardown clears the pending store — an abort leaves no stale docked prompt", async () => {
        const server = fakeServer({ status: "aborted", opened: true }, (emit) => {
            // A pending ask that never receives its terminal re-emit (the turn aborts first).
            void emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t", command: "c", status: "pending" },
            });
        });
        await run(server, "?");

        expect(activeAsk()).toBeNull();
        expect(queuedCount()).toBe(0);
    });

    test("an invalid data-ask is dropped at receipt — it never docks a prompt and never lands a card", async () => {
        const server = fakeServer(done(), (emit) => {
            // No id, and a status outside the union: the check of the ask type refuses the part.
            void emit({
                type: "data-ask",
                source: ROOT,
                data: { title: "t", command: "c", status: "granted" },
            });
        });
        await run(server, "?");

        expect(activeAsk()).toBeNull();
        expect(queuedCount()).toBe(0);
        expect(askCards()).toEqual([]);
    });

    // The answer-side feedback echo (noteAskFeedback) and the gateway's terminal re-emit race: neither
    // ordering is guaranteed at runtime, and both write the same card. These two cases pin that they
    // CONVERGE — noteAskFeedback spreads + adds `feedback`, and the store copy of the re-emit keeps a
    // `feedback` already noted, so whichever lands second preserves the other's write.
    test("feedback survives the terminal re-emit — noteAskFeedback THEN reconcile", async () => {
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t", command: "rm -rf out", status: "pending" },
            });
            noteAskFeedback("ask-1", "archive, don't delete");
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t", command: "rm -rf out", status: "rejected" },
            });
        });
        await run(server, "?");

        const cards = askCards();
        expect(cards.length).toBe(1);
        expect(cards[0]?.status).toBe("rejected");
        expect(cards[0]?.feedback).toBe("archive, don't delete");
    });

    test("feedback survives the terminal re-emit — reconcile THEN noteAskFeedback", async () => {
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t", command: "rm -rf out", status: "pending" },
            });
            await emit({
                type: "data-ask",
                source: ROOT,
                data: { id: "ask-1", title: "t", command: "rm -rf out", status: "rejected" },
            });
            noteAskFeedback("ask-1", "archive, don't delete");
        });
        await run(server, "?");

        const cards = askCards();
        expect(cards.length).toBe(1);
        expect(cards[0]?.status).toBe("rejected");
        expect(cards[0]?.feedback).toBe("archive, don't delete");
    });
});

describe("send() handles data-compaction parts: one part updated in place by its id", () => {
    function compactionParts(): CompactionPart[] {
        return (messages[1]?.parts ?? []).filter(
            (p: Part): p is CompactionPart => p.type === "data-compaction",
        );
    }

    test("running then done under one id gives one compaction part with the status and the figures of the second emission", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-compaction",
                source: ROOT,
                data: { id: "c-1", status: "running", tokensBefore: 162_000 },
            });
            void emit({
                type: "data-compaction",
                source: ROOT,
                data: {
                    id: "c-1",
                    status: "done",
                    tokensBefore: 162_000,
                    tokensAfter: 14_000,
                    durationMs: 21_000,
                },
            });
        });
        await run(server, "?");

        expect(compactionParts()).toEqual([
            {
                type: "data-compaction",
                id: "c-1",
                status: "done",
                tokensBefore: 162_000,
                tokensAfter: 14_000,
                durationMs: 21_000,
            },
        ]);
    });

    test("the card keeps its part while the text after it streams, and it settles in place", async () => {
        // The emission order of a compaction round: the part runs, the round streams, then the part settles.
        let running: Part | undefined;
        const server = fakeServer(done(), async (emit) => {
            await emit({ type: "text-delta", text: "before " });
            await emit({
                type: "data-compaction",
                source: ROOT,
                data: { id: "c-1", status: "running", tokensBefore: 162_000 },
            });
            running = messages[1]?.parts[1];
            await emit({ type: "text-delta", text: "af" });
            await emit({ type: "text-delta", text: "ter" });
            // A delta changes only the stream signal: the card keeps its part, thus its component keeps its state.
            expect(messages[1]?.parts[1]).toBe(running);
            expect(streamText()).toBe("after");
            await emit({
                type: "data-compaction",
                source: ROOT,
                data: { id: "c-1", status: "done", tokensBefore: 162_000, tokensAfter: 14_000 },
            });
            // The settled part takes the slot of the running one, and the text after it keeps streaming.
            expect(messages[1]?.parts[1]).not.toBe(running);
            expect(streamText()).toBe("after");
        });
        await run(server, "?");

        expect(messages[1]?.parts.map((p) => (p.type === "text" ? p.text : p.type))).toEqual([
            "before ",
            "data-compaction",
            "after",
        ]);
        expect(compactionParts().map((p) => p.status)).toEqual(["done"]);
    });

    test("an invalid compaction part is dropped at receipt", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({
                type: "data-compaction",
                source: ROOT,
                data: { id: "c-1", status: "paused", tokensBefore: "many" },
            });
        });
        await run(server, "?");

        expect(compactionParts()).toEqual([]);
    });

    test("a reloaded divider mounts as a system message with one compaction part", async () => {
        const divider: ChatMessage = {
            id: "c-1",
            role: "system",
            parts: [
                {
                    type: "data-compaction",
                    id: "c-1",
                    status: "done",
                    tokensBefore: 162_000,
                    tokensAfter: 14_000,
                    durationMs: 21_000,
                },
            ],
        };
        await loadMessages(AID, SID, loadOf([divider]));

        expect(messages.map((m) => ({ ...m }))).toEqual([divider]);
    });
});

describe("applyServerFrame outside a turn", () => {
    test("appends nothing when no assistant turn is active (defensive no-op)", () => {
        applyServerFrame({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "x" });
        expect(messages.length).toBe(0);
    });
});

describe("send() interleaves mid-turn prose and non-text parts in emission order", () => {
    // The assistant turn's parts, in mounted order, with each part's kind + text for text parts.
    function assistantParts(): { type: string; text?: string }[] {
        const parts = messages[1]?.parts ?? [];
        return parts.map((p) =>
            p.type === "text" ? { type: p.type, text: p.text } : { type: p.type },
        );
    }

    test("text -> tool -> text renders three parts in order [text][tool][text]", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "text-delta", text: "Reading the schema. " });
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
            });
            void emit({ type: "text-delta", text: "It carries a slug column." });
        });
        await run(server, "?");

        expect(assistantParts()).toEqual([
            { type: "text", text: "Reading the schema. " },
            { type: "tool-call" },
            { type: "text", text: "It carries a slug column." },
        ]);
    });

    test("text -> plan card with no trailing prose renders [text][data-plan] and no empty part", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "text-delta", text: "Here is the plan." });
            void emit({
                type: "data-plan",
                source: ROOT,
                data: {
                    id: "plan-card-1",
                    planId: "pln-00000001",
                    title: "DE analysis",
                    steps: [PLAN_STEP],
                },
            });
        });
        await run(server, "?");

        // Exactly two parts, in order — the card sits AFTER the prose, and nothing minted a trailing
        // empty text part for the (absent) post-card prose.
        expect(assistantParts()).toEqual([
            { type: "text", text: "Here is the plan." },
            { type: "data-plan" },
        ]);
    });

    test("deltas after a card flow into a NEW text part, not the pre-card one", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "text-delta", text: "before" });
            void emit({
                type: "data-plan",
                source: ROOT,
                data: { id: "plan-card-1", planId: "pln-00000001", title: "t", steps: [] },
            });
            void emit({ type: "text-delta", text: "after" });
        });
        await run(server, "?");

        const textParts = (messages[1]?.parts ?? []).filter(
            (p: Part): p is LiveTextPart => p.type === "text",
        );
        // Two DISTINCT text parts — the pre-card prose and the post-card prose never merged.
        expect(textParts.map((p) => p.text)).toEqual(["before", "after"]);
        expect(textParts[0]?.key).not.toBe(textParts[1]?.key);
        expect(assistantParts()).toEqual([
            { type: "text", text: "before" },
            { type: "data-plan" },
            { type: "text", text: "after" },
        ]);
    });
});

describe("send() drops the text of a superseded model attempt", () => {
    const superseded = (length: number, source = ROUTE_SOURCE): ChatFrame => ({
        type: "text-superseded",
        length,
        source,
    });
    const textsOf = (): string[] =>
        (messages[1]?.parts ?? []).flatMap((p) => (p.type === "text" ? [p.text] : []));

    test("a read during a recovery shows the reply one time", async () => {
        const server = fakeServer(done(), async (emit, sendFrame) => {
            await emit({ type: "text-delta", text: "Hello wor" });
            expect(streamText()).toBe("Hello wor");
            await sendFrame(superseded(9));
            // The streaming part lost the text, and it stays the part that the next delta continues.
            expect(streamText()).toBe("");
            expect(streamPartId()).not.toBeNull();
            await emit({ type: "text-delta", text: "Hello world." });
            expect(streamText()).toBe("Hello world.");
        });
        await run(server, "?");

        expect(textsOf()).toEqual(["Hello world."]);
        expect(streamPartId()).toBeNull();
    });

    test("a sealed text loses the superseded text and the other parts do not change", async () => {
        const server = fakeServer(done(), async (emit, sendFrame) => {
            await emit({ type: "text-delta", text: "Hello wor" });
            await emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
            });
            // The tool part sealed the streaming text into the store before the frame comes.
            expect(streamPartId()).toBeNull();
            expect(textsOf()).toEqual(["Hello wor"]);
            const tool = messages[1]?.parts[1];
            await sendFrame(superseded(9));
            expect(textsOf()).toEqual([""]);
            expect(messages[1]?.parts[1]).toBe(tool);
        });
        await run(server, "?");

        expect(messages[1]?.parts.map((p) => p.type)).toEqual(["text", "tool-call"]);
    });
});

describe("send() turn cleanup", () => {
    test("aborting with an open tool resolves the chip to a terminal state", async () => {
        const server = fakeServer({ status: "aborted", opened: true }, (emit) => {
            // A tool-started with no matching tool-finished — still running when the turn aborts.
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
        });
        await run(server, "?");

        const tool = findPart(isToolCall);
        expect(tool).toBeDefined();
        // Drained to a terminal state — never left `running` at idle.
        expect(tool?.outcome).toBe("error");
        // No tool-finished arrived, thus nothing measured this call. The elapsed
        // time since its start stamp would be the round's, and a multi-call round
        // would strand every chip with one identical figure.
        expect(tool?.durationMs).toBeUndefined();
        expect(chatStatus()).toBe("idle");
    });

    test("the assistant turn is stamped with a duration on done", async () => {
        await run(fakeServer(done({ fallbackText: "hi" })), "?");
        expect(messages[1]?.role).toBe("assistant");
        expect(typeof messages[1]?.durationMs).toBe("number");
        expect(messages[1]?.durationMs).toBeGreaterThanOrEqual(0);
    });

    // What a turn cost rides the finished assistant message beside its duration. The server reports a
    // rollup only when some call reported one, and the store must preserve that: absent means nothing
    // was reported, which is a different fact from nothing having been spent.
    test("a reported rollup is stamped on the assistant turn beside its duration, whole", async () => {
        // The cache and reasoning quantities are breakdowns OF the two headline counts, so a store that
        // reduced the rollup to a total would double-count the cached prefix. It is carried verbatim.
        const turnUsage = {
            inputTokens: 12_400,
            outputTokens: 3100,
            cacheReadInputTokens: 9800,
            reasoningTokens: 900,
        };
        await run(fakeServer(done({ fallbackText: "hi", turnUsage })), "?");
        expect(typeof messages[1]?.durationMs).toBe("number");
        expect(messages[1]?.usage).toEqual(turnUsage);
    });

    test("a summary with no rollup leaves the message without one — the duration alone, never a zeroed usage", async () => {
        await run(fakeServer(done({ fallbackText: "hi" })), "?");
        expect(typeof messages[1]?.durationMs).toBe("number");
        expect(messages[1]?.usage).toBeUndefined();
    });

    test("an interrupted turn that streamed output keeps what it spent before the abort", async () => {
        const turnUsage = { inputTokens: 800, outputTokens: 120 };
        // A delta makes this a turn that produced content, so the abort marks the message rather than
        // dropping the empty shell — which is the only abort shape with a message left to stamp.
        const server = fakeServer(
            { status: "aborted", opened: true, turnUsage },
            (emit) => void emit({ type: "text-delta", text: "the ans" }),
        );
        await run(server, "?");
        expect(messages[1]?.interrupted).toBe(true);
        expect(messages[1]?.usage).toEqual(turnUsage);
    });

    test("a refusal pops the empty assistant bubble", async () => {
        await send(
            { sessionId: SID, analysisId: AID, userText: "?" },
            refusingServer(PREPARE_FAILED),
        );
        // Only the user message remains — the empty assistant bubble was removed.
        expect(messages.length).toBe(1);
        expect(messages[0]?.role).toBe("user");

        resetHotState();
        await send(
            { sessionId: SID, analysisId: AID, userText: "?" },
            refusingServer(THREAD_NOT_FOUND),
        );
        expect(messages.length).toBe(1);
        expect(messages[0]?.role).toBe("user");
    });
});

/**
 * A server that pages a transcript the way `GET {T}/messages` does: `turns` is the transcript turn by turn,
 * oldest first. A read gives the newest `pageTurns` turns before the cursor, which is the index of the
 * oldest turn of the page before it, and the cursor of the next older page or `null` at the start. The
 * `cursors` list holds the cursor of each read, in order.
 */
function pagingLoad(
    turns: ChatMessage[][],
    pageTurns: number,
): LoadOpts & { cursors: (string | undefined)[] } {
    const cursors: (string | undefined)[] = [];
    return {
        cursors,
        fetchMessages: (_analysisId, _threadId, before) => {
            cursors.push(before);
            const end = before === undefined ? turns.length : Number(before);
            const start = Math.max(0, end - pageTurns);
            return okAsync({
                messages: turns.slice(start, end).flat(),
                total: end - start,
                page: 0,
                perPage: pageTurns,
                hasMore: start > 0,
                before: start > 0 ? String(start) : null,
                cursor: before === undefined ? "cursor-of-page" : null,
            });
        },
    };
}

describe("loadMessages mounts the newest MESSAGE_CAP messages of a long thread", () => {
    // The fixture is N single-message turns (message t -> "m<t>"), and the server pages them 100 turns at
    // a time. What is under test is the trailing cap: the mount holds the NEWEST messages and drops the
    // oldest, whatever the thread's length.
    function transcript(n: number): ChatMessage[][] {
        return Array.from({ length: n }, (_, t): ChatMessage[] => [
            {
                id: `id-${t}`,
                role: t % 2 === 0 ? "user" : "assistant",
                parts: [{ type: "text", text: `m${t}` }],
            },
        ]);
    }

    function textAt(i: number): string | undefined {
        const p = messages[i]?.parts[0];
        return p?.type === "text" ? p.text : undefined;
    }

    test("a thread at the cap mounts whole", async () => {
        await loadMessages(AID, SID, pagingLoad(transcript(200), 100));
        expect(messages.length).toBe(200);
        expect(textAt(0)).toBe("m0");
        expect(textAt(199)).toBe("m199");
    });

    test("one past the cap drops the oldest message, not the newest", async () => {
        await loadMessages(AID, SID, pagingLoad(transcript(201), 100));
        expect(messages.length).toBe(200);
        expect(textAt(0)).toBe("m1");
        expect(textAt(199)).toBe("m200");
    });

    test("a thread far past the cap still ends on its newest message", async () => {
        await loadMessages(AID, SID, pagingLoad(transcript(400), 100));
        expect(messages.length).toBe(200);
        expect(textAt(0)).toBe("m200");
        expect(textAt(199)).toBe("m399");
    });

    test("a thread shorter than the cap mounts whole", async () => {
        await loadMessages(AID, SID, pagingLoad(transcript(3), 100));
        expect(messages.length).toBe(3);
        expect(textAt(0)).toBe("m0");
        expect(textAt(2)).toBe("m2");
    });

    test("the reads stop at the cap, whatever the thread's length", async () => {
        const load = pagingLoad(transcript(400), 100);
        await loadMessages(AID, SID, load);
        expect(load.cursors).toEqual([undefined, "300"]);
    });
});

describe("loadMessages reads older pages until the window is full", () => {
    // Turns of three messages, 50 turns to a page: a page holds 150 messages, which is under the cap.
    function threeMessageTurns(n: number): ChatMessage[][] {
        return Array.from({ length: n }, (_, t): ChatMessage[] =>
            [0, 1, 2].map((k) => ({
                id: `id-${t}-${k}`,
                role: k === 0 ? "user" : "assistant",
                parts: [{ type: "text", text: `t${t}m${k}` }],
            })),
        );
    }

    function textAt(i: number): string | undefined {
        const p = messages[i]?.parts[0];
        return p?.type === "text" ? p.text : undefined;
    }

    test("an older page is read with the cursor of the newest page, and the newest window mounts in order", async () => {
        const load = pagingLoad(threeMessageTurns(120), 50);
        await loadMessages(AID, SID, load);

        // Newest page: turns 70..119 (150 messages). Under the cap, with an older page: read turns 20..69.
        expect(load.cursors).toEqual([undefined, "70"]);
        expect(messages.length).toBe(200);
        // 300 messages were read; the newest 200 are the last 66 turns plus the last two messages of turn 53.
        expect(textAt(0)).toBe("t53m1");
        expect(textAt(1)).toBe("t53m2");
        expect(textAt(2)).toBe("t54m0");
        expect(textAt(199)).toBe("t119m2");
    });

    test("a page of the older read goes in front of the newer page, whole turns in chat order", async () => {
        await loadMessages(AID, SID, pagingLoad(threeMessageTurns(60), 50));

        // Newest page: turns 10..59 (150 messages). Older page: turns 0..9 (30 messages). 180 in all.
        expect(messages.length).toBe(180);
        expect(textAt(0)).toBe("t0m0");
        expect(textAt(29)).toBe("t9m2");
        expect(textAt(30)).toBe("t10m0");
        expect(textAt(179)).toBe("t59m2");
    });

    test("a thread that fits in one page costs one read", async () => {
        const load = pagingLoad(threeMessageTurns(10), 50);
        await loadMessages(AID, SID, load);

        expect(load.cursors).toEqual([undefined]);
        expect(messages.length).toBe(30);
    });

    test("a load that stops at the start of the session reads no cursor past it", async () => {
        const load = pagingLoad(threeMessageTurns(60), 50);
        await loadMessages(AID, SID, load);

        expect(load.cursors).toEqual([undefined, "10"]);
    });
});

describe("loadMessages when a page read gives an error", () => {
    const history: ChatMessage[] = [
        { id: "kept", role: "assistant", parts: [{ type: "text", text: "kept-history" }] },
    ];

    /** Turns of three messages, so that two pages are necessary to fill the window. */
    const turns = Array.from({ length: 120 }, (_, t): ChatMessage[] =>
        [0, 1, 2].map((k) => ({
            id: `id-${t}-${k}`,
            role: k === 0 ? "user" : "assistant",
            parts: [{ type: "text", text: `t${t}m${k}` }],
        })),
    );

    /** A paging server whose read with a cursor gives `error`. */
    function failingOlderPage(error: ClientError): LoadOpts {
        const paged = pagingLoad(turns, 50);
        return {
            fetchMessages: (analysisId, threadId, before) =>
                before === undefined ? paged.fetchMessages(analysisId, threadId) : errAsync(error),
        };
    }

    test("a failed older page raises the load banner and mounts no partial page", async () => {
        await loadMessages(AID, SID, loadOf(history));
        expect(messages.length).toBe(1);

        await loadMessages(AID, SID, failingOlderPage(PREPARE_FAILED));

        expect(errorMsg()).toContain("Failed to load the conversation");
        expect(chatStatus()).toBe("error");
        // The newest page was read, but it does not replace the transcript that the screen holds.
        expect(messages.length).toBe(1);
        expect(messages[0]?.id).toBe("kept");
    });

    test("an older page that gives 404 mounts an empty transcript and raises nothing", async () => {
        await loadMessages(AID, SID, loadOf(history));

        await loadMessages(AID, SID, failingOlderPage(THREAD_NOT_FOUND));

        expect(messages.length).toBe(0);
        expect(errorMsg()).toBeNull();
        expect(chatStatus()).toBe("idle");
    });
});

describe("loadMessages reads absence and failure apart", () => {
    test("a thread with no row (404) mounts an empty transcript and raises nothing", async () => {
        await loadMessages(AID, SID, { fetchMessages: () => errAsync(THREAD_NOT_FOUND) });
        expect(messages.length).toBe(0);
        expect(errorMsg()).toBeNull();
        expect(chatStatus()).toBe("idle");
    });

    test("a failed read raises the load banner", async () => {
        await loadMessages(AID, SID, { fetchMessages: () => errAsync(PREPARE_FAILED) });
        expect(errorMsg()).toContain("Failed to load the conversation");
        expect(chatStatus()).toBe("error");
    });
});

describe("loadMessages staleness guard", () => {
    const chatText = (id: string, text: string): ChatMessage[] => [
        { id, role: "assistant", parts: [{ type: "text", text }] },
    ];

    test("an older load that lands LAST does not clobber the newer load", async () => {
        // The OLDER load (load 1) blocks at its read until released; the NEWER load (load 2) starts after
        // it and completes first. When load 1 finally resolves it must detect the newer generation and
        // drop, leaving load 2's transcript in the store.
        let releaseOld!: () => void;
        const oldGate = new Promise<void>((r) => {
            releaseOld = r;
        });
        const oldLoad: LoadOpts = {
            fetchMessages: () =>
                ResultAsync.fromSafePromise(
                    oldGate.then(() => messageList(chatText("old", "old-msg"))),
                ),
        };

        const parked = loadMessages(AID, SID, oldLoad); // blocks on oldGate at its read
        await loadMessages(AID, SID, loadOf(chatText("new", "new-msg"))); // starts later, completes first

        const afterNew = messages[0]?.parts[0];
        expect(afterNew?.type === "text" ? afterNew.text : undefined).toBe("new-msg");

        releaseOld();
        await parked;

        // The older load resolved last but was dropped — the store still shows the newer transcript.
        expect(messages.length).toBe(1);
        const final = messages[0]?.parts[0];
        expect(final?.type === "text" ? final.text : undefined).toBe("new-msg");
    });
});

describe("loadMessages staleness guard between two page reads", () => {
    const chatText = (id: string, text: string): ChatMessage[] => [
        { id, role: "assistant", parts: [{ type: "text", text }] },
    ];

    test("a newer load that starts between two page reads wins, and the older load writes nothing", async () => {
        // The older load reads its newest page, then parks on its older page. The newer load starts there and
        // completes. The older page then resolves: the older load must drop, and read no page after it.
        let releaseOlder!: () => void;
        const olderGate = new Promise<void>((r) => {
            releaseOlder = r;
        });
        const cursors: (string | undefined)[] = [];
        const oldLoad: LoadOpts = {
            fetchMessages: (_analysisId, _threadId, before) => {
                cursors.push(before);
                if (before === undefined) {
                    return okAsync({
                        ...messageList(chatText("old-new", "old-newest-page")),
                        hasMore: true,
                        before: "5",
                        cursor: null,
                    });
                }
                return ResultAsync.fromSafePromise(
                    olderGate.then(() => ({
                        ...messageList(chatText("old-old", "old-older-page")),
                        hasMore: true,
                        before: "2",
                        cursor: null,
                    })),
                );
            },
        };

        const parked = loadMessages(AID, SID, oldLoad);
        // Let the older load reach its second read.
        while (cursors.length < 2) await Promise.sleep(0);

        await loadMessages(AID, SID, loadOf(chatText("new", "new-msg")));
        expect(messages.map((m) => m.id)).toEqual(["new"]);

        releaseOlder();
        await parked;

        expect(messages.map((m) => m.id)).toEqual(["new"]);
        // The older load dropped at its second read and did not ask for a third page.
        expect(cursors).toEqual([undefined, "5"]);
    });
});

describe("a delta-less final segment renders after a mid-turn part", () => {
    test("deltas -> tool -> no further deltas: the fallback renders as a trailing part", async () => {
        const server = fakeServer(done({ fallbackText: "THE FINAL ANSWER" }), (emit) => {
            void emit({ type: "text-delta", text: "thinking..." });
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
            });
        });
        await run(server, "hi");

        // Emission order: the streamed prose, the tool chip it preceded, then the fallback BELOW it —
        // exactly what a transcript reload renders.
        expect(messages[1]?.parts.map((p) => p.type)).toEqual(["text", "tool-call", "text"]);
        const trailing = messages[1]?.parts[2];
        expect(trailing?.type === "text" ? trailing.text : undefined).toBe("THE FINAL ANSWER");
    });

    test("deltas -> plan card -> no further deltas: the fallback renders below the card", async () => {
        const server = fakeServer(done({ fallbackText: "here is the plan" }), (emit) => {
            void emit({ type: "text-delta", text: "drafting" });
            void emit({
                type: "data-plan",
                data: { id: "p1", planId: "pln-00000001", title: "T", steps: [] },
            });
        });
        await run(server, "plan it");

        expect(messages[1]?.parts.map((p) => p.type)).toEqual(["text", "data-plan", "text"]);
    });

    test("a streamed final answer is not duplicated by the fallback", async () => {
        // The buffer is non-empty at completion, so the final assistant text DID stream — rendering
        // `fallbackText` on top of it would print the answer twice. The turn's FIRST frame is a tool
        // (the common bare-tool_use first iteration), so the prose must render BELOW the chip.
        const server = fakeServer(done({ fallbackText: "streamed answer" }), (emit) => {
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
            });
            void emit({ type: "text-delta", text: "streamed answer" });
        });
        await run(server, "hi");

        const texts = messages[1]?.parts.filter((p) => p.type === "text") ?? [];
        expect(texts.length).toBe(1);
        expect(texts[0]?.type === "text" ? texts[0].text : undefined).toBe("streamed answer");
        // Part ORDER is [tool][text]: the prose opened a fresh segment BELOW the chip — matching a
        // transcript reload.
        expect(messages[1]?.parts.map((p) => p.type)).toEqual(["tool-call", "text"]);
    });

    test("tool-first with the answer only as fallback: prose renders below the tool, not above it", async () => {
        const server = fakeServer(done({ fallbackText: "the answer" }), (emit) => {
            void emit({ type: "tool-started", source: ROOT, toolUseId: "t1", name: "read_file" });
            void emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "t1",
                name: "read_file",
                outcome: "ok",
            });
        });
        await run(server, "hi");

        expect(messages[1]?.parts.map((p) => p.type)).toEqual(["tool-call", "text"]);
        const trailing = messages[1]?.parts[1];
        expect(trailing?.type === "text" ? trailing.text : undefined).toBe("the answer");
    });

    test("a turn ending on a card with no fallback leaves no trailing empty part", async () => {
        const server = fakeServer(done(), (emit) => {
            void emit({ type: "text-delta", text: "drafting" });
            void emit({
                type: "data-plan",
                data: { id: "p1", planId: "pln-00000001", title: "T", steps: [] },
            });
        });
        await run(server, "plan it");

        expect(messages[1]?.parts.map((p) => p.type)).toEqual(["text", "data-plan"]);
    });
});

describe("MESSAGE_CAP answers to the display alone", () => {
    test("the first read names no cursor, and no read names a size", async () => {
        // The page size of a read is the business of the production binding, and the cap is a display bound
        // and nothing else. Pin the read taking a cursor alone, since a size argument that the loader passes
        // would quietly tie the cap to the page size.
        const seen: unknown[][] = [];
        const load: LoadOpts = {
            fetchMessages: (...args: unknown[]) => {
                seen.push(args);
                return okAsync(messageList([]));
            },
        };
        await loadMessages(AID, SID, load);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.slice(0, 2)).toEqual([AID, SID]);
        expect(seen[0]?.[2]).toBeUndefined();
        expect(seen[0]).toHaveLength(3);
    });
});

/** Mount a replay through the real load path: the server gives `replayed` as the transcript of the thread. */
async function mountReplay(replayed: ChatMessage[]): Promise<void> {
    await loadMessages(AID, SID, loadOf(replayed));
}

// A turn's cost and the time it took are both durable — the harness stores them for the turn and gives
// them back on its assistant message — so reload has to carry them back onto the
// message. Without this the transcript reads as a wall of turns nobody measured, which under the
// absent-is-not-zero rule is a false claim about every one of them rather than a missing decoration.
describe("a reloaded turn keeps the figures the live header showed", () => {
    test("a stored rollup lands on the message; absence stays structurally absent", async () => {
        const stored = { inputTokens: 49_600, outputTokens: 42 };
        await mountReplay([
            { id: "m1", role: "assistant", parts: [{ type: "text", text: "hi" }], usage: stored },
            { id: "m2", role: "assistant", parts: [{ type: "text", text: "hi" }] },
        ]);
        expect(messages[0]?.usage).toEqual(stored);

        // No stored rollup means no key — not a key holding `undefined`. Absence has exactly ONE
        // meaning on this field (no provider reported anything), and a reload that introduced a second
        // one would make the header unable to say which it is showing.
        expect(Object.keys(messages[1] ?? {})).not.toContain("usage");
    });

    test("a stored duration lands on the message, beside the rollup", async () => {
        await mountReplay([
            {
                id: "m1",
                role: "assistant",
                parts: [{ type: "text", text: "hi" }],
                usage: { inputTokens: 10 },
                durationMs: 2400,
            },
        ]);
        expect(messages[0]?.durationMs).toBe(2400);
        expect(messages[0]?.usage).toEqual({ inputTokens: 10 });
    });

    test("a measured zero survives the reload — it is a figure, not an absence", async () => {
        // A turn that settled inside one millisecond measured zero. A reader that tested the field for
        // truth would drop that figure and render the turn as one nobody timed.
        await mountReplay([
            { id: "m1", role: "assistant", parts: [{ type: "text", text: "hi" }], durationMs: 0 },
        ]);
        expect(messages[0]?.durationMs).toBe(0);
    });

    test("a row that predates the durable field carries no duration, and nothing reconstructs one", async () => {
        // The elapsed time of a past turn is unknowable now, thus a header that invented one would be
        // fabricating a meta value. The other facts of the row still arrive.
        await mountReplay([
            {
                id: "m1",
                role: "assistant",
                parts: [{ type: "text", text: "hi" }],
                usage: { inputTokens: 10 },
            },
        ]);
        // No key, and not a key holding `undefined`: absence keeps ONE meaning on this field.
        expect(Object.keys(messages[0] ?? {})).not.toContain("durationMs");
        expect(messages[0]?.usage).toEqual({ inputTokens: 10 });
        const text = messages[0]?.parts[0];
        expect(text?.type === "text" && text.text).toBe("hi");
    });
});

// The whole live/reload contract as ONE harness: the same turn fed through the live adapter (`send` →
// `applyServerFrame`) and through the reload path (the replay of the stored parts, in stored order)
// must yield the SAME part-type sequence. The stored projection keeps emission order, so a turn whose
// first frame is a tool/card must render that part first LIVE too.
describe("live emission order matches transcript reload order", () => {
    type Shape = {
        readonly name: string;
        readonly drive: (emit: Emit) => void;
        readonly fallbackText: string;
        /** The turn as the harness reconstructs it from persisted rows, in stored order. */
        readonly reloadParts: readonly MessagePart[];
    };

    const call: MessagePart = {
        type: "tool-call",
        toolCallId: "t1",
        toolName: "read_file",
        outcome: "ok",
    };
    const shapes: Shape[] = [
        {
            name: "tool-first, answer streamed",
            drive: (emit) => {
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "read_file",
                });
                void emit({
                    type: "tool-finished",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "read_file",
                    outcome: "ok",
                });
                void emit({ type: "text-delta", text: "answer" });
            },
            fallbackText: "answer",
            reloadParts: [call, { type: "text", text: "answer" }],
        },
        {
            name: "tool-first, answer only as fallback",
            drive: (emit) => {
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "read_file",
                });
                void emit({
                    type: "tool-finished",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "read_file",
                    outcome: "ok",
                });
            },
            fallbackText: "final",
            reloadParts: [call, { type: "text", text: "final" }],
        },
        {
            name: "text, tool, text",
            drive: (emit) => {
                void emit({ type: "text-delta", text: "before " });
                void emit({
                    type: "tool-started",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "read_file",
                });
                void emit({
                    type: "tool-finished",
                    source: ROOT,
                    toolUseId: "t1",
                    name: "read_file",
                    outcome: "ok",
                });
                void emit({ type: "text-delta", text: "after" });
            },
            fallbackText: "after",
            reloadParts: [{ type: "text", text: "before " }, call, { type: "text", text: "after" }],
        },
        {
            name: "text only",
            drive: (emit) => void emit({ type: "text-delta", text: "hello" }),
            fallbackText: "hello",
            reloadParts: [{ type: "text", text: "hello" }],
        },
    ];

    for (const shape of shapes) {
        test(`${shape.name}: live and reload agree on the part sequence`, async () => {
            await run(fakeServer(done({ fallbackText: shape.fallbackText }), shape.drive), "?");
            const liveKinds = (messages[1]?.parts ?? []).map((p) => p.type);

            await mountReplay([{ id: "m1", role: "assistant", parts: [...shape.reloadParts] }]);
            const reloadKinds = (messages[0]?.parts ?? []).map((p) => p.type);

            expect(liveKinds).toEqual(reloadKinds);
            expect(liveKinds).toEqual(shape.reloadParts.map((p) => p.type));
        });
    }
});

// The reconstructed tool part's outcome and detail. Before the converter paired each stored call with
// its `tool-result` block, every reloaded call reported success — so a call the user had watched fail
// came back wearing a green check. The store mounts what the harness recovered, and `MessageBlock`
// renders each outcome (`message_block.test.tsx`).
describe("a reload keeps the outcome and the detail of each call", () => {
    test("each outcome and each detail lands on its part as the harness gives it", async () => {
        await mountReplay([
            {
                id: "m1",
                role: "assistant",
                parts: [
                    {
                        type: "tool-call",
                        toolCallId: "t1",
                        toolName: "read_file",
                        outcome: "error",
                    },
                    {
                        type: "tool-call",
                        toolCallId: "t2",
                        toolName: "read_file",
                        outcome: "denied",
                    },
                    {
                        type: "tool-call",
                        toolCallId: "t3",
                        toolName: "read_file",
                        outcome: "ok",
                        detail: "runs/r1/s2/output/summary.md",
                    },
                    // A call the turn never saw finish carries `incomplete` — the one field says so.
                    {
                        type: "tool-call",
                        toolCallId: "t4",
                        toolName: "read_file",
                        outcome: "incomplete",
                    },
                ],
            },
        ]);
        const calls = (messages[0]?.parts ?? []).filter(isToolCall);
        expect(calls.map((c) => c.outcome)).toEqual(["error", "denied", "ok", "incomplete"]);
        // A call the resolver could not describe carries no detail.
        expect(calls.map((c) => c.detail)).toEqual([
            undefined,
            undefined,
            "runs/r1/s2/output/summary.md",
            undefined,
        ]);
    });
});

describe("the thread stream closes the frame sink at turn-ended", () => {
    test("a frame applied after the turn settles is dropped, not applied to the finished message", async () => {
        // A frame after `turn-ended` can reach the hook only through a frame the adapter still applies. The
        // settled turn cleared its adapter state, so the straggler finds no message to land in.
        await run(
            fakeServer(
                done({ fallbackText: "done" }),
                (emit) => void emit({ type: "text-delta", text: "answer" }),
            ),
            "?",
        );

        const partsBefore = messages[1]?.parts.length ?? 0;
        applyServerFrame({
            type: "tool-started",
            source: ROOT,
            toolUseId: "late",
            name: "read_file",
        });

        // No new tool chip, the finished message is untouched.
        expect(messages[1]?.parts.length).toBe(partsBefore);
        expect(findPart(isToolCall)).toBeUndefined();
    });
});

// The chat-view contract: a display card streamed live and the same card replayed on reload land as the
// SAME harness part, and the renderer reads both through the same shared readers of `chat_printer`.
describe("display-card parts map identically live and on reload", () => {
    /** The store parts of a live turn that streams `emitted`, then of a reload whose replay holds `stored`. */
    async function liveThenReloaded(
        emitted: LoopEvent,
        stored: MessagePart,
    ): Promise<{ live: Part[]; reloaded: Part[] }> {
        await run(
            fakeServer(done(), (emit) => void emit(emitted)),
            "?",
        );
        const live = [...(messages[1]?.parts ?? [])];
        await mountReplay([{ id: "m1", role: "assistant", parts: [stored] }]);
        return { live, reloaded: [...(messages[0]?.parts ?? [])] };
    }

    test("a markdown presentation reads as the same inline body in both paths", async () => {
        const data: Omit<PresentationPart, "type"> = {
            id: "pres-1",
            title: "Finding",
            content: { kind: "markdown", body: "**TP53** up" },
        };
        const { live, reloaded } = await liveThenReloaded(
            { type: "data-presentation", source: ROOT, data },
            { type: "data-presentation", ...data },
        );

        expect(live).toEqual(reloaded);
        const [card] = live;
        expect(card?.type).toBe("data-presentation");
        if (card !== undefined && isKnownPart(card) && card.type === "data-presentation") {
            expect(readPresentation(card)).toEqual({
                shape: "inline",
                title: "Finding",
                body: { kind: "markdown", body: "**TP53** up" },
            });
        }
    });

    test("a file-reference gallery reads as the same openable card in both paths", async () => {
        const data: Omit<FileReferencePart, "type"> = {
            id: "pres-g",
            title: "Figures",
            files: [{ path: "runs/r/a.png" }, { path: "runs/r/b.png", caption: "heatmap" }],
        };
        const { live, reloaded } = await liveThenReloaded(
            { type: "data-file-reference", source: ROOT, data },
            { type: "data-file-reference", ...data },
        );

        expect(live).toEqual(reloaded);
        const [card] = reloaded;
        expect(card?.type).toBe("data-file-reference");
        if (card !== undefined && isKnownPart(card) && card.type === "data-file-reference") {
            const view = readFileReference(card);
            expect(view.entries.length).toBe(2);
            expect(view.folderPath).toBe("runs/r");
        }
        // The reloaded entries resolve against the analysis of the open workspace.
        expect(sessionOpenables(AID).map((o) => o.analysisId)).toEqual([AID, AID]);
    });

    test("a report-session spawn lands as the same part in both paths", async () => {
        const data = { threadId: "child-1", parentThreadId: SID, threadType: "report" };
        const { live, reloaded } = await liveThenReloaded(
            { type: "data-child-session-started", source: ROOT, data },
            { type: "data-child-session-started", ...data },
        );

        expect(live).toEqual(reloaded);
        expect(reloaded).toEqual([
            {
                type: "data-child-session-started",
                threadId: "child-1",
                parentThreadId: SID,
                threadType: "report",
            },
        ]);
    });

    test("an unknown replayed part still lands in the transcript on reload", async () => {
        // The renderer shows it as a tagged mention (`message_block.test.tsx`). A `data-*` part of a type that
        // the vocabulary of this build does not name is the case under test.
        await mountReplay([{ id: "m1", role: "assistant", parts: [{ type: "data-widget" }] }]);
        expect(messages[0]?.parts.map((p): string => p.type)).toEqual(["data-widget"]);
    });
});

describe("promptHistory", () => {
    // Seeded through the REAL load path rather than a hand-built store, so the reader is exercised over
    // the messages a thread replay actually produces (the replay keeps one text part for each stored text
    // part, which is what makes the multi-part join case reachable at all).
    type Turn = { role: "user" | "assistant"; texts: string[] };

    function seed(fixture: Turn[]): LoadOpts {
        return loadOf(
            fixture.map((t, i): ChatMessage => ({
                id: `id-${i}`,
                role: t.role,
                parts: t.texts.map((text): MessagePart => ({ type: "text", text })),
            })),
        );
    }

    const user = (...texts: string[]): Turn => ({ role: "user", texts });
    const assistant = (text: string): Turn => ({ role: "assistant", texts: [text] });

    async function historyFor(fixture: Turn[]): Promise<string[]> {
        await loadMessages(AID, SID, seed(fixture));
        return promptHistory();
    }

    test("an unloaded session has no history", () => {
        expect(promptHistory()).toEqual([]);
    });

    test("sent prompts come back newest first, with assistant turns excluded", async () => {
        expect(
            await historyFor([user("first"), assistant("a1"), user("second"), assistant("a2")]),
        ).toEqual(["second", "first"]);
    });

    test("a replayed turn's multiple text parts join in order", async () => {
        expect(await historyFor([user("line one", "line two"), assistant("a1")])).toEqual([
            "line one\nline two",
        ]);
    });

    test("a prompt re-sent right after a failed turn collapses to one entry", async () => {
        expect(
            await historyFor([
                user("retry me"),
                assistant("boom"),
                user("retry me"),
                assistant("ok"),
            ]),
        ).toEqual(["retry me"]);
    });

    test("identical prompts separated by another stay DISTINCT entries", async () => {
        // The non-adjacent-duplicate case the stored recall position exists for: searching this list for
        // the buffer's text would resolve both "A"s to index 0 and skip "B" entirely on the way back.
        expect(
            await historyFor([
                user("A"),
                assistant("a1"),
                user("B"),
                assistant("a2"),
                user("A"),
                assistant("a3"),
            ]),
        ).toEqual(["A", "B", "A"]);
    });

    test("a user turn carrying no text is skipped", async () => {
        expect(await historyFor([user(), assistant("a1"), user("real"), assistant("a2")])).toEqual([
            "real",
        ]);
    });

    test("a session with only assistant turns has no history", async () => {
        expect(await historyFor([assistant("greeting")])).toEqual([]);
    });
});

describe("hasPromptHistory", () => {
    // The cheap config-time counterpart the recall binding asks on every keystroke: it must agree with
    // `promptHistory().length > 0` in every case, while returning at the first qualifying turn rather than
    // building the list. These pin the agreement — a drift between them would either eat `up` in a session
    // with nothing to recall, or leave it unbound in one that has something.
    type Turn = { role: "user" | "assistant"; texts: string[] };

    function seed(fixture: Turn[]): LoadOpts {
        return loadOf(
            fixture.map((t, i): ChatMessage => ({
                id: `id-${i}`,
                role: t.role,
                parts: t.texts.map((text): MessagePart => ({ type: "text", text })),
            })),
        );
    }

    async function agreementFor(fixture: Turn[]): Promise<{ has: boolean; list: number }> {
        await loadMessages(AID, SID, seed(fixture));
        return { has: hasPromptHistory(), list: promptHistory().length };
    }

    const user = (...texts: string[]): Turn => ({ role: "user", texts });
    const assistant = (text: string): Turn => ({ role: "assistant", texts: [text] });

    test("an unloaded session has nothing to recall", () => {
        expect(hasPromptHistory()).toBe(false);
        expect(promptHistory().length).toBe(0);
    });

    test("a sent prompt makes it true, agreeing with the list", async () => {
        const { has, list } = await agreementFor([user("a prompt"), assistant("a1")]);
        expect(has).toBe(true);
        expect(list).toBe(1);
    });

    test("assistant-only turns leave it false", async () => {
        const { has, list } = await agreementFor([assistant("greeting"), assistant("more")]);
        expect(has).toBe(false);
        expect(list).toBe(0);
    });

    test("a text-less user turn does not count, matching the list's skip", async () => {
        const { has, list } = await agreementFor([user(), assistant("a1")]);
        expect(has).toBe(false);
        expect(list).toBe(0);
    });
});

// A different client (a second TUI, a CLI command, the GUI) can write to the open thread, and the server
// pushes nothing. The poll reads the stamp of the thread, and a send reads it too, thus the screen holds
// what the model reads before the next turn of this client.
describe("the stream of the thread is the one writer of the live state", () => {
    test("a turn of a different client renders live, with its user message, and ends idle", async () => {
        const server = fakeServer(done());
        void openThreadStream(AID, SID, server);
        await server.event({
            type: "turn-started",
            turnId: "turn-other",
            origin: "user",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });
        expect(chatStatus()).toBe("busy");
        await server.event({
            type: "frame",
            turnId: "turn-other",
            frame: {
                type: "message-start",
                messageId: "m-other",
                role: "user",
                text: "from the browser",
                author: "ada@example.com",
                source: ROUTE_SOURCE,
            },
            cursor: "c2",
        });
        await server.event({
            type: "frame",
            turnId: "turn-other",
            frame: {
                type: "message-start",
                messageId: "a-other",
                role: "assistant",
                source: ROUTE_SOURCE,
            },
            cursor: "c3",
        });
        await server.event({
            type: "frame",
            turnId: "turn-other",
            frame: { type: "text-delta", text: "Hi there.", source: ROUTE_SOURCE },
            cursor: "c4",
        });
        await server.event({
            type: "turn-ended",
            turnId: "turn-other",
            outcome: "done",
            cursor: "c5",
        });

        expect(messages.map((m) => [m.id, m.role])).toEqual([
            ["m-other", "user"],
            ["a-other", "assistant"],
        ]);
        const reply = messages[1]?.parts[0];
        expect(reply?.type === "text" ? reply.text : undefined).toBe("Hi there.");
        expect(messages[1]?.turnId).toBe("turn-other");
        expect(chatStatus()).toBe("idle");
    });

    test("a wake turn renders its notification and its reply with no send", async () => {
        const server = fakeServer(done());
        void openThreadStream(AID, SID, server);
        await server.event({
            type: "turn-started",
            turnId: "notify-1",
            origin: "notification",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });
        await server.event({
            type: "frame",
            turnId: "notify-1",
            frame: {
                type: "message-start",
                messageId: "call.done:c1",
                role: "user",
                text: "The call execute_command ended.",
                kind: "call.done",
                source: ROUTE_SOURCE,
            },
            cursor: "c2",
        });
        await server.event({
            type: "frame",
            turnId: "notify-1",
            frame: { type: "text-delta", text: "The run is done.", source: ROUTE_SOURCE },
            cursor: "c3",
        });
        await server.event({
            type: "turn-ended",
            turnId: "notify-1",
            outcome: "done",
            cursor: "c4",
        });

        expect(server.started).toEqual([]);
        expect(messages.map((m) => m.role)).toEqual(["system", "assistant"]);
        const reply = messages[1]?.parts[0];
        expect(reply?.type === "text" ? reply.text : undefined).toBe("The run is done.");
    });

    test("the stream opens after the load, from the cursor of the newest page", async () => {
        const afters: (string | null)[] = [];
        const base = fakeServer(done());
        const server: FakeServer = {
            ...base,
            streamThread: (analysisId, threadId, after, signal) => {
                afters.push(after);
                return base.streamThread(analysisId, threadId, after, signal);
            },
        };
        const load: LoadOpts = {
            fetchMessages: () =>
                okAsync({
                    ...messageList([
                        { id: "old", role: "user", parts: [{ type: "text", text: "earlier" }] },
                    ]),
                    cursor: "cursor-of-page",
                }),
        };
        void openConversation(AID, SID, { load, stream: server });
        await server.event({
            type: "turn-started",
            turnId: "turn-x",
            origin: "user",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });

        expect(afters).toEqual(["cursor-of-page"]);
        expect(messages[0]?.id).toBe("old");
        expect(chatStatus()).toBe("busy");
    });

    test("an open during a running turn rebuilds the turn from its frames, with no part two times", async () => {
        const base = fakeServer(done());
        const transcript: ChatMessage[] = [
            { id: "u1", role: "user", parts: [{ type: "text", text: "question" }] },
            { id: "a1", role: "assistant", parts: [{ type: "text", text: "partial" }] },
        ];
        void openConversation(AID, SID, {
            load: {
                fetchMessages: () =>
                    okAsync({ ...messageList(transcript), cursor: "before-the-turn" }),
            },
            stream: base,
        });
        await base.event({
            type: "turn-started",
            turnId: "turn-x",
            origin: "user",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });
        await base.event({
            type: "frame",
            turnId: "turn-x",
            frame: {
                type: "message-start",
                messageId: "u1",
                role: "user",
                text: "question",
                source: ROUTE_SOURCE,
            },
            cursor: "c2",
        });
        await base.event({
            type: "frame",
            turnId: "turn-x",
            frame: {
                type: "message-start",
                messageId: "a1",
                role: "assistant",
                source: ROUTE_SOURCE,
            },
            cursor: "c3",
        });
        await base.event({
            type: "frame",
            turnId: "turn-x",
            frame: { type: "text-delta", text: "partial and the rest", source: ROUTE_SOURCE },
            cursor: "c4",
        });
        await base.event({ type: "turn-ended", turnId: "turn-x", outcome: "done", cursor: "c5" });

        expect(messages.map((m) => m.id)).toEqual(["u1", "a1"]);
        expect(messages[1]?.parts).toHaveLength(1);
        const reply = messages[1]?.parts[0];
        expect(reply?.type === "text" ? reply.text : undefined).toBe("partial and the rest");
    });

    test("a load that a newer one superseded opens no stream", async () => {
        const afters: (string | null)[] = [];
        let releaseLoad!: () => void;
        const loadGate = new Promise<void>((resolve) => {
            releaseLoad = resolve;
        });
        const server: FakeServer = {
            ...fakeServer(done()),
            streamThread: (_analysisId, _threadId, after) => {
                afters.push(after);
                return okAsync(streamOf<Result<ThreadStreamEvent, ClientError>>([]));
            },
        };
        const opening = openConversation(AID, SID, {
            load: {
                fetchMessages: () =>
                    ResultAsync.fromSafePromise(loadGate.then(() => messageList([]))),
            },
            stream: server,
        });
        resetHotState();
        releaseLoad();
        await opening;
        expect(afters).toEqual([]);
    });

    test("a failed load keeps the stream, thus a later turn shows live", async () => {
        const server = fakeServer(done());
        void openConversation(AID, SID, {
            load: { fetchMessages: () => errAsync(PREPARE_FAILED) },
            stream: server,
        });
        await server.event({
            type: "turn-started",
            turnId: "turn-x",
            origin: "user",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });
        await server.event({
            type: "frame",
            turnId: "turn-x",
            frame: { type: "text-delta", text: "still live", source: ROUTE_SOURCE },
            cursor: "c2",
        });
        expect(messages.length).toBe(1);
        expect(streamText()).toBe("still live");
    });

    test("the assistant message of a wake turn names its origin", async () => {
        const server = fakeServer(done());
        void openThreadStream(AID, SID, server);
        await server.event({
            type: "turn-started",
            turnId: "notify-1",
            origin: "notification",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });
        await server.event({
            type: "frame",
            turnId: "notify-1",
            frame: { type: "text-delta", text: "Done.", source: ROUTE_SOURCE },
            cursor: "c2",
        });
        expect(messages[0]?.origin).toBe("notification");
    });

    test("a part of a background call is the activity line of its tool block", async () => {
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "tool-1",
                name: "execute_command",
            });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "tool-1",
                name: "execute_command",
                outcome: "backgrounded",
                backgroundCallId: "call-1",
            });
        });
        await run(server, "run it");
        await server.event({
            type: "call-part",
            callId: "call-1",
            part: {
                type: "data-tool-progress",
                id: "p1",
                toolUseId: "tool-1",
                text: "step 3 of 7",
                source: ROUTE_SOURCE,
            },
            cursor: "c9",
        });
        expect(requirePart(isToolCall).activity).toBe("step 3 of 7");
    });

    test("a progress note of an instance is the activity line of the call that sends to it, and a later note replaces it", async () => {
        const agents = [
            {
                handle: "analogy-1",
                kind: "analogy" as const,
                threadId: "analogy-1",
                state: "working" as const,
                generation: 0,
                lastActiveAt: "2026-12-01T09:00:00.000Z",
            },
            {
                handle: "planner-1",
                kind: "planner" as const,
                threadId: "planner-1",
                state: "working" as const,
                generation: 0,
                lastActiveAt: "2026-12-01T09:00:00.000Z",
            },
        ];
        const base = fakeServer(done(), async (emit) => {
            await emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "tool-plan",
                name: "start_agent",
                detail: "planner: Plan it.",
            });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "tool-plan",
                name: "start_agent",
                outcome: "backgrounded",
                backgroundCallId: "call-1",
            });
            await emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "tool-analogy",
                name: "start_agent",
                detail: "analogy: Find analogies.",
            });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "tool-analogy",
                name: "start_agent",
                outcome: "backgrounded",
                backgroundCallId: "call-2",
            });
        });
        const server: FakeServer = {
            ...base,
            fetchAgents: () => okAsync({ agents, total: 2, page: 0, perPage: 2, hasMore: false }),
        };
        await run(server, "plan it");
        setAgentInstances(agents);
        const progress = (text: string, cursor: string): ThreadStreamEvent => ({
            type: "item",
            itemId: "agent.progress:planner-1:1",
            kind: "agent.progress",
            source: "instance:planner-1",
            display: { title: "planner works", detail: text },
            state: "queued",
            cursor,
        });
        await server.event(progress("reads the data profile", "c9"));
        await server.event(progress("writes the plan", "c10"));
        const calls = messages.flatMap((m) => m.parts).filter(isToolCall);
        expect(calls.map((call) => [call.toolName, call.activity])).toEqual([
            ["start_agent", "writes the plan"],
            ["start_agent", undefined],
        ]);
    });

    test("a progress note after an answer goes to the call whose turn runs, not to the answer", async () => {
        const agents = [
            {
                handle: "planner-1",
                kind: "planner" as const,
                threadId: "planner-1",
                state: "working" as const,
                generation: 0,
                lastActiveAt: "2026-12-01T09:00:00.000Z",
            },
        ];
        const base = fakeServer(done(), async (emit) => {
            await emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "tool-ask",
                name: "start_agent",
                detail: "planner: Plan it.",
            });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "tool-ask",
                name: "start_agent",
                outcome: "backgrounded",
                backgroundCallId: "call-1",
            });
            // The answer to the question of the planner ends at once and starts no turn.
            await emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "tool-answer",
                name: "send_to_agent",
                detail: "planner-1: Mouse.",
            });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "tool-answer",
                name: "send_to_agent",
                outcome: "ok",
            });
        });
        const server: FakeServer = {
            ...base,
            fetchAgents: () => okAsync({ agents, total: 1, page: 0, perPage: 1, hasMore: false }),
        };
        await run(server, "plan it");
        setAgentInstances(agents);
        await server.event({
            type: "item",
            itemId: "agent.progress:planner-1:1",
            kind: "agent.progress",
            source: "instance:planner-1",
            display: { title: "planner works", detail: "writes the plan" },
            state: "queued",
            cursor: "c9",
        });
        const calls = messages.flatMap((m) => m.parts).filter(isToolCall);
        expect(calls.map((call) => [call.toolCallId, call.activity])).toEqual([
            ["tool-ask", "writes the plan"],
            ["tool-answer", undefined],
        ]);
    });

    test("an attention event names why the open thread waits, and null clears it", async () => {
        const server = fakeServer(done());
        void openThreadStream(AID, SID, server);
        const attention = {
            reason: "approval" as const,
            since: "2026-11-30T10:00:00.000Z",
            what: "Run a command",
        };
        await server.event({ type: "attention", attention, cursor: "c1" });
        expect(openThreadAttention()).toEqual(attention);
        await server.event({ type: "attention", attention: null, cursor: "c2" });
        expect(openThreadAttention()).toBeNull();
    });

    test("a queued message offers the send now after the delay, and the send now interrupts the live turn", async () => {
        __setSendNowDelayForTest(1);
        const interrupted: string[] = [];
        const server: FakeServer = {
            ...fakeServer(done()),
            postMessage: (_analysisId, _threadId, messageId) =>
                okAsync({ messageId, turnId: "turn-x", disposition: "queued" as const }),
        };
        void openThreadStream(AID, SID, server);
        await server.event({
            type: "turn-started",
            turnId: "turn-x",
            origin: "user",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });
        await send({ sessionId: SID, analysisId: AID, userText: "also this" }, server);
        expect(canSendNow()).toBe(false);
        await Bun.sleep(10);
        expect(canSendNow()).toBe(true);

        await sendNow({
            interruptTurn: (_analysisId, _threadId, turnId) => {
                interrupted.push(turnId);
                return okAsync({ turnId, outcome: "no_request" as const });
            },
        });
        expect(interrupted).toEqual(["turn-x"]);
        expect(currentNotice()?.text).toBe("The turn takes your message at its next step.");
        __setSendNowDelayForTest(SEND_NOW_DELAY_MS);
    });

    test("a background event writes the state of its call on the tool block, and the list of the panel", async () => {
        const server = fakeServer(done(), async (emit) => {
            await emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "tool-1",
                name: "execute_command",
            });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "tool-1",
                name: "execute_command",
                outcome: "backgrounded",
                backgroundCallId: "call-1",
            });
        });
        await run(server, "run it");
        await server.event({
            type: "background-item",
            item: {
                id: "call-1",
                shortId: "c1",
                kind: "call",
                state: "done",
                title: "execute_command",
                startedAt: "2026-11-30T10:00:00.000Z",
                endedAt: "2026-11-30T10:05:00.000Z",
                toolCallId: "tool-1",
                turnId: "turn-1",
                endedInTurnId: "notify-1",
                actions: [],
            },
            cursor: "c9",
        });

        const tool = requirePart(isToolCall);
        expect(tool.outcome).toBe("backgrounded");
        expect(tool.backgroundState).toBe("done");
        expect(tool.backgroundEndedInTurnId).toBe("notify-1");
        expect(backgroundItems().map((item) => [item.id, item.state])).toEqual([
            ["call-1", "done"],
        ]);
    });

    test("an item event moves the delivery state of a message of this client", async () => {
        const server: FakeServer = {
            ...fakeServer(done()),
            postMessage: (_analysisId, _threadId, messageId) =>
                okAsync({ messageId, turnId: "turn-other", disposition: "queued" as const }),
        };
        void openThreadStream(AID, SID, server);
        await send({ sessionId: SID, analysisId: AID, userText: "later" }, server);
        const id = present(messages[0]).id;

        await server.event({
            type: "item",
            itemId: id,
            kind: "user.message",
            source: "user",
            display: { title: "later" },
            state: "withdrawn",
            cursor: "c1",
        });
        expect(messages[0]?.delivery).toBe("not_delivered");
    });

    test("the poll of the open thread gives its row to the rail and reads no transcript", async () => {
        const row = conversationSummary({ id: SID, title: "Renamed" });
        await pollOpenThread(AID, SID, { fetchThread: () => okAsync(row) });
        expect(messages.length).toBe(0);
    });

    test("the open reads the agent list, and the end of a call to an instance reads it again", async () => {
        const planner = {
            handle: "planner-1",
            kind: "planner" as const,
            threadId: "planner-1",
            state: "working" as const,
            generation: 0,
            lastActiveAt: "2026-12-01T09:00:00.000Z",
        };
        const reads: string[] = [];
        const base = fakeServer(done(), async (emit) => {
            await emit({
                type: "tool-started",
                source: ROOT,
                toolUseId: "tool-plan",
                name: "start_agent",
                detail: "planner: Plan it.",
            });
            await emit({
                type: "tool-finished",
                source: ROOT,
                toolUseId: "tool-plan",
                name: "start_agent",
                outcome: "backgrounded",
                backgroundCallId: "call-1",
            });
        });
        const server: FakeServer = {
            ...base,
            fetchAgents: (_analysisId, threadId) => {
                reads.push(threadId);
                return okAsync({
                    agents: reads.length === 1 ? [] : [planner],
                    total: 0,
                    page: 0,
                    perPage: 0,
                    hasMore: false,
                });
            },
        };
        await run(server, "plan it");
        await Promise.sleep(0);
        expect(reads).toEqual([SID, SID]);
        expect(agentInstances()).toEqual([planner]);
    });

    test("a read of the agent list that a newer read outlived writes nothing", async () => {
        const planner = {
            handle: "planner",
            kind: "planner" as const,
            threadId: "planner-1",
            state: "asking" as const,
            generation: 0,
            lastActiveAt: "2026-12-01T09:00:00.000Z",
        };
        let releaseOld: () => void = () => undefined;
        const old = refreshAgentInstances(AID, SID, {
            fetchAgents: () =>
                ResultAsync.fromSafePromise(
                    new Promise<void>((resolve) => (releaseOld = resolve)),
                ).map(() => ({
                    agents: [],
                    total: 0,
                    page: 0,
                    perPage: 0,
                    hasMore: false,
                })),
        });
        await refreshAgentInstances(AID, SID, {
            fetchAgents: () =>
                okAsync({ agents: [planner], total: 1, page: 0, perPage: 1, hasMore: false }),
        });
        releaseOld();
        await old;
        expect(agentInstances()).toEqual([planner]);
    });

    test("an item from an instance reads the agent list again, and a swap drops a read of the old thread", async () => {
        const planner = {
            handle: "planner",
            kind: "planner" as const,
            threadId: "planner-1",
            state: "asking" as const,
            generation: 0,
            lastActiveAt: "2026-12-01T09:00:00.000Z",
        };
        const reads: string[] = [];
        const server: FakeServer = {
            ...fakeServer(done()),
            fetchAgents: (_analysisId, threadId) => {
                reads.push(threadId);
                return okAsync({
                    agents: [planner],
                    total: 1,
                    page: 0,
                    perPage: 1,
                    hasMore: false,
                });
            },
        };
        void openThreadStream(AID, SID, server);
        await server.event({
            type: "item",
            itemId: "agent.ask:1",
            kind: "agent.ask",
            source: "instance:planner-1",
            display: { title: "planner asks", detail: "Which organism?" },
            state: "queued",
            cursor: "c1",
        });
        // The open reads the list, and the item reads it again. Each read runs beside the stream, thus it lands one task later.
        await Promise.sleep(0);
        expect(reads).toEqual([SID, SID]);
        expect(agentInstances()).toEqual([planner]);

        let release: () => void = () => undefined;
        const late = refreshAgentInstances(AID, SID, {
            fetchAgents: () =>
                ResultAsync.fromSafePromise(
                    new Promise<void>((resolve) => (release = resolve)),
                ).map(() => ({
                    agents: [planner],
                    total: 1,
                    page: 0,
                    perPage: 1,
                    hasMore: false,
                })),
        });
        resetHotState();
        release();
        await late;
        expect(agentInstances()).toEqual([]);
    });

    test("a swap stops the stream, and a late event of the old thread writes nothing", async () => {
        const server = fakeServer(done());
        void openThreadStream(AID, SID, server);
        resetHotState();
        void server.event({
            type: "turn-started",
            turnId: "turn-late",
            origin: "user",
            openedAt: new Date().toISOString(),
            cursor: "c1",
        });
        await Bun.sleep(5);
        expect(chatStatus()).toBe("idle");
    });
});

describe("an error of the server state clears at the ready edge of the boot", () => {
    const READY: BootState = {
        phase: "ready",
        model: "m",
        connection: { provider: "anthropic", mode: "cliproxy" },
    };
    const DRAINING: ClientError = {
        type: "http",
        status: 503,
        body: {
            error: "draining",
            message: "The Inflexa server is stopping and starts no new chat turn.",
        },
    };
    const UNREACHABLE: ClientError = {
        type: "unreachable",
        reason: "connection_failed",
        baseUrl: "http://127.0.0.1:8436",
        cause: null,
    };

    let dispose: (() => void) | null = null;
    afterEach(() => {
        dispose?.();
        dispose = null;
        __resetBootForTest();
    });

    /** Mount the watch with the store ready, as the chat is before the server stops. */
    function mount(): void {
        __setBootStateForTest(READY);
        createRoot((d) => {
            dispose = d;
            watchServerStateErrors();
        });
    }

    test("a turn that a stopping server refused: the banner and the error state go when the new server is ready", async () => {
        mount();
        await send({ sessionId: SID, analysisId: AID, userText: "hi" }, refusingServer(DRAINING));
        expect(errorMsg()).toContain("draining");
        expect(chatStatus()).toBe("error");

        __setBootStateForTest({
            phase: "failed",
            message: "No Inflexa server answers.",
            recovery: "start_server",
        });
        __setBootStateForTest({ phase: "booting" });
        __setBootStateForTest(READY);

        expect(errorMsg()).toBeNull();
        expect(lastTurnFailure()).toBeNull();
        expect(chatStatus()).toBe("idle");
    });

    test("a turn that found no server: the banner and the error state go when a server is ready", async () => {
        mount();
        await send(
            { sessionId: SID, analysisId: AID, userText: "hi" },
            refusingServer(UNREACHABLE),
        );
        expect(chatStatus()).toBe("error");

        __setBootStateForTest({ phase: "booting" });
        __setBootStateForTest(READY);

        expect(errorMsg()).toBeNull();
        expect(chatStatus()).toBe("idle");
    });

    test("a turn that the model failed keeps its banner and its error state", async () => {
        mount();
        await run(
            fakeServer({
                status: "failed",
                opened: true,
                failure: { message: "The turn failed: overloaded", detailLines: [] },
            }),
            "hi",
        );

        __setBootStateForTest({ phase: "booting" });
        __setBootStateForTest(READY);

        expect(errorMsg()).toContain("overloaded");
        expect(chatStatus()).toBe("error");
    });
});
