/**
 * The thread stream over recorded turn streams: a reconnect after a recovery ran the model step of the shown text again,
 * and the turn that a cursor names.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import type { DurableStreamRecord } from "@dbos-inc/vercel-ai";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { chunkOfFrame, type ChatStreamSource } from "../../loop/chat-stream.js";
import type { RunAgentTurnInput } from "../../agents/run-agent-turn.js";
import type { SandboxStepInput } from "../../workflows/sandbox-step.js";
import type { ChatTurnInput } from "../chat-turn-workflow.js";
import { createThreadWatches, decodeThreadCursor, encodeThreadCursor, readThread, type ThreadCursor, type ThreadEvent } from "../thread-stream.js";

let pool: Pool;
let drop: () => Promise<void>;

const THREAD = "t-recorded";
const TURN = "turn-recorded";
const ROOT = { agentId: "conversation-agent", callPath: ["conversation-agent"] };

beforeEach(async () => {
    ({ pool, drop } = await withSchema("thread-stream-recorded"));
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, 'a-1', 'u-1')", [THREAD]);
});

afterEach(async () => {
    await drop();
});

const claim = (turnId: string | null) => pool.query("UPDATE cortex_analysis_threads SET active_turn_id = $2 WHERE thread_id = $1", [THREAD, turnId]);

const record = (threadId: string, turnId: string, startSeq: number) =>
    pool.query(
        "INSERT INTO cortex_thread_turns (thread_id, start_seq, status, origin, turn_id, opened_at) VALUES ($1, $2::bigint, 'done', 'user', $3, to_timestamp($2::bigint))",
        [threadId, startSeq, turnId],
    );

const attemptText = (attempt: string, delta: string): DurableStreamRecord => ({
    kind: "model",
    step: 3,
    attempt,
    parts: [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta },
        { type: "text-end", id: "t" },
    ],
});

/** The stored records of one turn, and a turn workflow that ended. */
function recorded(records: readonly DurableStreamRecord[]): ChatStreamSource {
    // The overload pair has the shape that the source declares, and TypeScript compares the two with the type parameter erased.
    function readStreamOffset<T>(workflowID: string, key: string, offset: number): Promise<T>;
    function readStreamOffset(workflowID: string, key: string, offset: number): Promise<DurableStreamRecord> {
        const record = records[offset];
        return record === undefined ? Promise.reject(new DBOSErrors.DBOSStreamTimeoutError(workflowID, key, 0)) : Promise.resolve(record);
    }
    function readStream<T>(workflowID: string, key: string, options?: { offset?: number }): AsyncGenerator<T, void, unknown>;
    async function* readStream(_workflowID: string, _key: string, options?: { offset?: number }): AsyncGenerator<DurableStreamRecord, void, unknown> {
        for (const record of records.slice(options?.offset ?? 0)) yield await Promise.resolve(record);
    }
    return { readStreamOffset, readStream, retrieveWorkflow: () => ({ getStatus: () => Promise.resolve({ status: "SUCCESS", createdAt: 0 }) }) };
}

describe("a read of a thread from a cursor inside a turn", () => {
    it("removes the shown text of a model step that a recovery ran again before the reconnect", async () => {
        await record(THREAD, TURN, 1);
        const records: DurableStreamRecord[] = [
            {
                kind: "ui",
                chunks: [chunkOfFrame({ type: "message-start", messageId: "00000000-0000-4000-8000-000000000001", role: "assistant", source: ROOT })],
            },
            attemptText("A", "ab"),
            attemptText("B", "xyz"),
            { kind: "end", finishReason: "stop" },
        ];
        const controller = new AbortController();
        const events: ThreadEvent[] = [];
        const read = readThread({ pool, kinds: defaultKindRegistry(), watches: createThreadWatches(), client: recorded(records), fallbackMs: 50 }, THREAD, {
            after: { turnId: TURN, frameOffset: 1, frameIndex: 0, shownChars: 2, itemSeq: 0, callSeq: 0, partSeq: 0 },
            signal: controller.signal,
        });
        for await (const event of read) {
            events.push(event);
            if (event.type === "turn-ended") controller.abort();
        }

        const frames = events.flatMap((event) => (event.type === "frame" ? [event.frame] : []));
        expect(
            frames.map((frame) => (frame.type === "text-delta" ? `+${frame.text}` : frame.type === "text-superseded" ? `-${frame.length}` : frame.type)),
        ).toEqual(["-2", "+xyz"]);
        expect(events.some((event) => event.type === "turn-started")).toBe(false);
        expect(events.at(-1)).toMatchObject({ type: "turn-ended", turnId: TURN, outcome: "done" });
    });
});

type RecordedTurn = { readonly text: string; readonly createdAt: number; readonly status?: string; readonly input?: unknown };

/** The stored streams of some turns, each with one text between its start and its end. A turn that is not in the map has no workflow. */
function recordedTurns(turns: ReadonlyMap<string, RecordedTurn>, statusReads: Map<string, number>): ChatStreamSource {
    const sourceOf = (turnId: string): ChatStreamSource =>
        recorded([
            {
                kind: "ui",
                chunks: [chunkOfFrame({ type: "message-start", messageId: "00000000-0000-4000-8000-000000000002", role: "assistant", source: ROOT })],
            },
            attemptText(turnId, turns.get(turnId)?.text ?? ""),
            { kind: "end", finishReason: "stop" },
        ]);
    return {
        readStreamOffset: (workflowID, key, offset, options) => sourceOf(workflowID).readStreamOffset(workflowID, key, offset, options),
        readStream: (workflowID, key, options) => sourceOf(workflowID).readStream(workflowID, key, options),
        retrieveWorkflow: (workflowID) => ({
            getStatus: () => {
                statusReads.set(workflowID, (statusReads.get(workflowID) ?? 0) + 1);
                const turn = turns.get(workflowID);
                return Promise.resolve(turn === undefined ? null : { status: turn.status ?? "SUCCESS", createdAt: turn.createdAt, input: turn.input });
            },
        }),
    };
}

describe("the turn that a cursor names", () => {
    const OTHER_THREAD = "t-other";
    const OTHER_TURN = "turn-other";
    const turnInput = (threadId: string, turnId: string, analysisId = "a-1") => [
        { threadId, turnId, analysisId } satisfies Pick<ChatTurnInput, "threadId" | "turnId" | "analysisId"> & RunAgentTurnInput,
    ];
    const turns = new Map<string, RecordedTurn>();
    const statusReads = new Map<string, number>();

    /** Wait until the reader read the status of a turn `times` times. */
    async function statusRead(turnId: string, times: number): Promise<void> {
        const deadline = Date.now() + 4_000;
        while ((statusReads.get(turnId) ?? 0) < times) {
            if (Date.now() > deadline) throw new Error(`the reader did not read the status of ${turnId} ${times} times`);
            await Bun.sleep(5);
        }
    }

    const inside = (turnId: string): ThreadCursor => ({ turnId, frameOffset: 1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 });
    const atEnd = (turnId: string): ThreadCursor => ({ ...inside(turnId), frameOffset: -1 });

    /** The events of a read of the thread from a cursor, up to the first event that `last` takes. */
    async function readFrom(after: ThreadCursor | undefined, last: (event: ThreadEvent) => boolean): Promise<ThreadEvent[]> {
        const controller = new AbortController();
        // A read that never gives the last event ends here, and the assertion of the test shows what it gave.
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]);
        const events: ThreadEvent[] = [];
        const deps = { pool, kinds: defaultKindRegistry(), watches: createThreadWatches(), client: recordedTurns(turns, statusReads), fallbackMs: 20 };
        for await (const event of readThread(deps, THREAD, { after, signal })) {
            events.push(event);
            if (last(event)) controller.abort();
        }
        return events;
    }

    const endOf = (turnId: string) => (event: ThreadEvent) => event.type === "turn-ended" && event.turnId === turnId;

    /** The events of the turns as text: the start, each text, and the end. */
    const turnEventsOf = (events: readonly ThreadEvent[]): string[] =>
        events.flatMap((event) => {
            if (event.type === "turn-started") return [`start ${event.turnId}`];
            if (event.type === "turn-ended") return [`end ${event.turnId}`];
            return event.type === "frame" && event.frame.type === "text-delta" ? [event.frame.text] : [];
        });

    beforeEach(async () => {
        turns.clear();
        statusReads.clear();
        turns.set("turn-1", { text: "one", createdAt: 1_000, input: turnInput(THREAD, "turn-1") });
        turns.set("turn-2", { text: "two", createdAt: 2_000, input: turnInput(THREAD, "turn-2") });
        turns.set(OTHER_TURN, { text: "other", createdAt: 1_500, input: turnInput(OTHER_THREAD, OTHER_TURN) });
        await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, 'a-1', 'u-1')", [OTHER_THREAD]);
        await record(OTHER_THREAD, OTHER_TURN, 1);
    });

    const ALL_TURNS = ["start turn-1", "one", "end turn-1", "start turn-2", "two", "end turn-2"];

    for (const [place, cursor] of [
        ["inside", inside(OTHER_TURN)],
        ["at the end of", atEnd(OTHER_TURN)],
    ] as const) {
        it(`gives the turns of the thread from the first, and nothing of the turn, for a cursor ${place} a turn of a different thread`, async () => {
            await record(THREAD, "turn-1", 1);
            await record(THREAD, "turn-2", 2);

            const events = await readFrom(cursor, endOf("turn-2"));

            expect(turnEventsOf(events)).toEqual(ALL_TURNS);
            expect(JSON.stringify(events)).not.toContain(OTHER_TURN);
        });
    }

    it("keeps the item, call, and part sequences of a cursor of a turn of a different thread", async () => {
        await record(THREAD, "turn-1", 1);

        const events = await readFrom({ ...inside(OTHER_TURN), itemSeq: 7, callSeq: 8, partSeq: 9 }, endOf("turn-1"));

        expect(events[0]).toMatchObject({ type: "turn-started", cursor: { turnId: "turn-1", frameOffset: 0, itemSeq: 7, callSeq: 8, partSeq: 9 } });
    });

    it("stays open with no turn event on a thread with no turn, and gives the next turn from its start", async () => {
        const read = readFrom(inside(OTHER_TURN), endOf("turn-1"));
        await statusRead(OTHER_TURN, 1);
        await claim("turn-1");

        expect(turnEventsOf(await read)).toEqual(ALL_TURNS.slice(0, 3));
    });

    it("treats a workflow that only carries the thread as no turn of the thread", async () => {
        turns.set("work-1", { text: "work", createdAt: 1_500, input: [{ threadId: THREAD, analysisId: "a-1" }] });
        // A step of a different thread whose run agent is the thread, and a child of a turn whose scope is the thread.
        turns.set("work-2", { text: "work", createdAt: 1_500, input: [{ analysisId: "a-1", instance: { threadId: OTHER_THREAD, runThreadId: THREAD } }] });
        turns.set("work-3", {
            text: "work",
            createdAt: 1_500,
            input: [{ scope: { threadId: THREAD, analysisId: "a-1" }, payload: { instanceThreadId: OTHER_THREAD } }],
        });
        await record(THREAD, "turn-1", 1);

        for (const workId of ["work-1", "work-2", "work-3"]) {
            expect(turnEventsOf(await readFrom(inside(workId), endOf("turn-1")))).toEqual(ALL_TURNS.slice(0, 3));
        }
    });

    it("continues inside a turn with a record in the thread", async () => {
        turns.set("turn-1", { text: "one", createdAt: 1_000 });
        await record(THREAD, "turn-1", 1);
        await record(THREAD, "turn-2", 2);

        expect(turnEventsOf(await readFrom(inside("turn-1"), endOf("turn-2")))).toEqual(ALL_TURNS.slice(1));
    });

    it("continues inside the claimed turn with no record", async () => {
        await record(THREAD, "turn-1", 1);
        await claim("turn-2");

        expect(turnEventsOf(await readFrom(inside("turn-2"), endOf("turn-2")))).toEqual(["two", "end turn-2"]);
    });

    for (const [place, cursor] of [
        ["inside", inside("turn-waits")],
        ["at the end of", atEnd("turn-waits")],
    ] as const) {
        it(`starts before the first turn for a cursor ${place} the claimed turn with no workflow, and gives that turn from its start`, async () => {
            await record(THREAD, "turn-1", 1);
            await claim("turn-waits");

            const read = readFrom(cursor, endOf("turn-waits"));
            await statusRead("turn-waits", 1);
            turns.set("turn-waits", { text: "waited", createdAt: 2_000, input: turnInput(THREAD, "turn-waits") });

            expect(turnEventsOf(await read)).toEqual([...ALL_TURNS.slice(0, 3), "start turn-waits", "waited", "end turn-waits"]);
        });
    }

    it("gives the later turn first for a cursor at the end of a turn that ended with no record and whose claim is gone", async () => {
        turns.set("turn-no-record", { text: "", createdAt: 1_500, input: turnInput(THREAD, "turn-no-record") });
        await record(THREAD, "turn-1", 1);
        await record(THREAD, "turn-2", 2);

        expect(turnEventsOf(await readFrom(atEnd("turn-no-record"), endOf("turn-2")))).toEqual(ALL_TURNS.slice(3));
    });

    it("gives the end of the turn of a step that ended with no record and whose claim is gone", async () => {
        const input = { analysisId: "a-1", instance: { threadId: THREAD, runThreadId: OTHER_THREAD, latitude: "fixed" } } satisfies Pick<
            SandboxStepInput,
            "analysisId" | "instance"
        >;
        turns.set("run-1-0", { text: "step", createdAt: 1_500, input: [input] });

        expect(turnEventsOf(await readFrom(inside("run-1-0"), endOf("run-1-0")))).toEqual(["step", "end run-1-0"]);
    });

    for (const [start, after] of [
        ["a cursor of that turn", inside(OTHER_TURN)],
        ["a cursor with no turn", { ...inside(OTHER_TURN), turnId: null, frameOffset: -1 }],
        ["no cursor", undefined],
    ] as const) {
        it(`gives nothing of a claimed turn whose workflow is of a different thread, for a read with ${start}`, async () => {
            turns.set(OTHER_TURN, { text: "other", createdAt: 1_500, status: "PENDING", input: turnInput(OTHER_THREAD, OTHER_TURN) });
            await claim(OTHER_TURN);

            const read = readFrom(after, endOf("turn-1"));
            // The read with no cursor reads the status the most: two times at its start, and two times at each look at the claim.
            await statusRead(OTHER_TURN, 5);
            await claim("turn-1");
            const events = await read;

            expect(turnEventsOf(events)).toEqual(ALL_TURNS.slice(0, 3));
            expect(JSON.stringify(events)).not.toContain(OTHER_TURN);
        });
    }

    it("gives nothing of a turn whose input names a different analysis than the thread", async () => {
        turns.set("turn-disagrees", { text: "disagrees", createdAt: 500, input: turnInput(THREAD, "turn-disagrees", "a-0") });

        const read = readFrom(inside("turn-disagrees"), endOf("turn-1"));
        await statusRead("turn-disagrees", 1);
        await claim("turn-1");

        expect(turnEventsOf(await read)).toEqual(ALL_TURNS.slice(0, 3));
    });

    for (const [state, sql] of [
        ["has no row", "DELETE FROM cortex_analysis_threads WHERE thread_id = $1"],
        ["is archived", "UPDATE cortex_analysis_threads SET deleted_at = NOW() WHERE thread_id = $1"],
    ] as const) {
        it(`gives nothing of a turn with no record whose thread ${state}`, async () => {
            await pool.query(sql, [THREAD]);

            const read = readFrom(inside("turn-1"), endOf("turn-2"));
            await statusRead("turn-1", 1);
            await record(THREAD, "turn-2", 2);

            expect(turnEventsOf(await read)).toEqual(ALL_TURNS.slice(3));
        });
    }

    it("decodes no cursor whose turn id holds a NUL", () => {
        expect(decodeThreadCursor(encodeThreadCursor(atEnd("turn-1")))).toEqual(atEnd("turn-1"));
        expect(decodeThreadCursor(encodeThreadCursor(atEnd("turn\0")))).toBeUndefined();
    });

    it("loses no later turn for a cursor of a turn that nothing shows to be of the thread", async () => {
        await record(THREAD, "turn-1", 1);
        await record(THREAD, "turn-2", 2);

        expect(turnEventsOf(await readFrom(atEnd("turn-gone"), endOf("turn-2")))).toEqual(ALL_TURNS);
    });
});
