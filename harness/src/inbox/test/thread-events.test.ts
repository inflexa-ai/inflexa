/**
 * The events of a thread: each change sends one signal of its thread, and each change of an item or a call takes the
 * next value of the event sequence. The writer has its own pool, as another process would.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { endCall, insertCall, shortIdOf } from "../../background/call-rows.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { syntheticUserMessage, withTurnStart } from "../../memory/ai-sdk-message-storage.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { closeOpenTurnRecords } from "../../state/active-turns.js";
import { claimThreadForUser, releaseThread } from "../claim.js";
import { putItem, returnUnstoredItems, takeItems, withdrawItem, type InboxItemInput } from "../items.js";
import { defaultKindRegistry } from "../kinds.js";
import { createSignalListener, type SignalListener } from "../signals.js";
import { signalTargetOfThread } from "../thread-events.js";

let pool: Pool;
let writer: Pool;
let listener: SignalListener;
let drop: () => Promise<void>;

const THREAD = "t-events";

beforeEach(async () => {
    ({ pool, drop } = await withSchema("inbox-thread-events"));
    writer = new Pool(pool.options);
    listener = createSignalListener(pool, { fallbackMs: 200, reconnectMs: 50 });
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, 'a-1', 'u-1')", [THREAD]);
});

afterEach(async () => {
    await listener.close();
    await writer.end();
    await drop();
});

async function until(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await sleep(2);
    }
}

const userItem = (id: string): InboxItemInput => ({
    id,
    threadId: THREAD,
    kind: "user.message",
    source: "user",
    wake: true,
    priority: 0,
    payload: { messageId: id, text: id },
});

const kinds = defaultKindRegistry();

describe("the events of a thread", () => {
    it("send one signal of the thread for each change, from a second pool", async () => {
        const got: string[] = [];
        await listener.subscribe(signalTargetOfThread(THREAD), (signal) => got.push(signal.kind));
        const expected: string[] = [];
        const change = async (kind: string, run: () => Promise<unknown>): Promise<void> => {
            await run();
            expected.push(kind);
            await until(() => got.length === expected.length, `the signal of ${expected.length}`);
        };
        const stillRuns = () => Promise.resolve(true);
        const history = createThreadHistory(writer);

        await change("turn", async () => unwrapOrThrow(await claimThreadForUser(writer, { threadId: THREAD, turnId: "turn-1", userId: null, stillRuns })));
        await change("item", async () => unwrapOrThrow(await putItem(writer, userItem("m-1"))));
        await change("item", async () => unwrapOrThrow(await takeItems(writer, THREAD, { turnId: "turn-1", step: "0:0" })));
        await change("item", async () => unwrapOrThrow(await returnUnstoredItems(writer, THREAD, "turn-1")));
        await change("item", async () => unwrapOrThrow(await withdrawItem(writer, THREAD, "m-1", { cause: "host" })));
        await change("turn", async () =>
            unwrapOrThrow(
                await history.writeTurn(THREAD, {
                    opening: { modelMessages: [withTurnStart(syntheticUserMessage("hello"), "user")], displayMessages: [] },
                    rounds: [],
                    turnId: "turn-1",
                }),
            ),
        );
        await change("turn", async () => unwrapOrThrow(await closeOpenTurnRecords(writer, THREAD)));
        await change("call", async () =>
            unwrapOrThrow(
                await insertCall(writer, {
                    callId: "call-1",
                    threadId: THREAD,
                    turnId: "turn-1",
                    toolCallId: "tc-1",
                    tool: "lookup",
                    identity: { executorId: "host-a", incarnation: "first" },
                    leaseMs: 60_000,
                }),
            ),
        );
        // The end of a call puts its item in the same transaction, thus the change sends a signal of each.
        unwrapOrThrow(
            await endCall(writer, {
                callId: "call-1",
                incarnation: "first",
                state: "done",
                item: kinds.itemOf("call.done", {
                    threadId: THREAD,
                    source: "call:call-1",
                    payload: { callId: "call-1", shortId: shortIdOf("call-1"), tool: "lookup", summary: "ok" },
                }),
            }),
        );
        expected.push("item", "call");
        await until(() => got.length === expected.length, "the signals of the end of the call");
        await change("turn", async () => unwrapOrThrow(await releaseThread(writer, THREAD, "turn-1", "always")));

        // The fallback read runs again, and it gives no repeat.
        await sleep(400);
        expect(got).toEqual(expected);
    });

    it("sends no signal for a take that finds no new item, for a second take with the same key, and for a second claim", async () => {
        unwrapOrThrow(await putItem(writer, userItem("m-1")));
        unwrapOrThrow(await takeItems(writer, THREAD, { turnId: "turn-1", step: "0:0" }));
        const got: string[] = [];
        await listener.subscribe(signalTargetOfThread(THREAD), (signal) => got.push(signal.kind));

        const again = unwrapOrThrow(await takeItems(writer, THREAD, { turnId: "turn-1", step: "0:0" }));
        unwrapOrThrow(await takeItems(writer, THREAD, { turnId: "turn-1", step: "0:1" }));
        // A second claim of the turn that holds the thread changes no holder.
        await pool.query("UPDATE cortex_analysis_threads SET active_turn_id = 'turn-1', active_turn_claimed_at = clock_timestamp() WHERE thread_id = $1", [
            THREAD,
        ]);
        unwrapOrThrow(await claimThreadForUser(writer, { threadId: THREAD, turnId: "turn-1", userId: null, stillRuns: () => Promise.resolve(true) }));

        await sleep(400);
        expect(again.map((item) => item.id)).toEqual(["m-1"]);
        expect(got).toEqual([]);
    });

    it("gives each change of an item and a call the next value of the sequence, and a repeated take keeps its value", async () => {
        const seqOf = async (table: "cortex_inbox_items" | "cortex_background_calls", key: string, id: string): Promise<number> => {
            const { rows } = await pool.query<{ updated_seq: string }>(`SELECT updated_seq::text FROM ${table} WHERE ${key} = $1`, [id]);
            return Number(rows[0]?.updated_seq);
        };
        unwrapOrThrow(await putItem(writer, userItem("m-1")));
        const put = await seqOf("cortex_inbox_items", "item_id", "m-1");
        unwrapOrThrow(await takeItems(writer, THREAD, { turnId: "turn-1", step: "0:0" }));
        const taken = await seqOf("cortex_inbox_items", "item_id", "m-1");
        unwrapOrThrow(await takeItems(writer, THREAD, { turnId: "turn-1", step: "0:0" }));
        const retaken = await seqOf("cortex_inbox_items", "item_id", "m-1");
        unwrapOrThrow(
            await insertCall(writer, {
                callId: "call-1",
                threadId: THREAD,
                turnId: "turn-1",
                toolCallId: "tc-1",
                tool: "lookup",
                identity: { executorId: "host-a", incarnation: "first" },
                leaseMs: 60_000,
            }),
        );
        const call = await seqOf("cortex_background_calls", "call_id", "call-1");

        expect(taken).toBeGreaterThan(put);
        expect(retaken).toBe(taken);
        expect(call).toBeGreaterThan(taken);
    });
});

describe("the event columns of a thread", () => {
    it("exist with an index on the thread and the sequence for the items and the calls", async () => {
        const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
            `SELECT indexname, indexdef FROM pg_indexes
              WHERE schemaname = current_schema() AND indexname IN ('idx_cortex_inbox_items_events', 'idx_cortex_background_calls_events')
              ORDER BY indexname`,
        );
        expect(rows.map((row) => row.indexname)).toEqual(["idx_cortex_background_calls_events", "idx_cortex_inbox_items_events"]);
        for (const row of rows) expect(row.indexdef).toContain("(thread_id, updated_seq)");
    });
});
