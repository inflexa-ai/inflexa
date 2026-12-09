/**
 * The thread stream over a recorded turn stream: a reconnect after a recovery ran the model step of the shown text again.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import type { DurableStreamRecord } from "@dbos-inc/vercel-ai";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { chunkOfFrame, type ChatStreamSource } from "../../loop/chat-stream.js";
import { createThreadWatches, readThread, type ThreadEvent } from "../thread-stream.js";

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
