/**
 * The background items of a thread: the running calls first, the calls that ended in the window, the cap, and the
 * facts of the end item.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { takeItems } from "../../inbox/items.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { endCall, endChildCall, insertCall, shortIdOf } from "../call-rows.js";
import { BACKGROUND_ITEMS_LIMIT, backgroundChangesAfter, backgroundOf } from "../descriptor.js";

let pool: Pool;
let drop: () => Promise<void>;

const THREAD = "t-background";
const identity = { executorId: "host-a", incarnation: "first" };
const kinds = defaultKindRegistry();

beforeEach(async () => {
    ({ pool, drop } = await withSchema("background-descriptor"));
});

afterEach(async () => {
    await drop();
});

async function newCall(callId: string, deadlineAt?: Date): Promise<void> {
    unwrapOrThrow(
        await insertCall(pool, {
            callId,
            threadId: THREAD,
            turnId: "turn-1",
            toolCallId: `tc-${callId}`,
            tool: "lookup",
            identity,
            leaseMs: 60_000,
            deadlineAt,
        }),
    );
}

async function endDone(callId: string, summary: string): Promise<void> {
    unwrapOrThrow(
        await endCall(pool, {
            callId,
            incarnation: identity.incarnation,
            state: "done",
            item: kinds.itemOf("call.done", {
                threadId: THREAD,
                source: `call:${callId}`,
                payload: { callId, shortId: shortIdOf(callId), tool: "lookup", summary },
            }),
        }),
    );
}

async function startedAgo(callId: string, minutes: number): Promise<void> {
    await pool.query("UPDATE cortex_background_calls SET started_at = clock_timestamp() - make_interval(mins => $2) WHERE call_id = $1", [callId, minutes]);
}

describe("the background items of a thread", () => {
    it("gives the running calls first, then a call that ended an hour ago with its summary and the turn that took its end", async () => {
        const deadline = new Date(Date.now() + 3_600_000);
        await newCall("run-old", deadline);
        await newCall("run-new");
        await newCall("ended");
        await newCall("long-ago");
        await startedAgo("run-old", 30);
        await startedAgo("ended", 10);
        await endDone("ended", "TP53 is a tumor suppressor.");
        await pool.query("UPDATE cortex_background_calls SET ended_at = clock_timestamp() - interval '1 hour' WHERE call_id = 'ended'");
        unwrapOrThrow(await takeItems(pool, THREAD, { turnId: "turn-2", step: "opening" }));
        await endDone("long-ago", "old");
        await pool.query("UPDATE cortex_background_calls SET ended_at = clock_timestamp() - interval '2 days' WHERE call_id = 'long-ago'");
        // A sub-agent that ended before any promote never ran in the background.
        unwrapOrThrow(
            await endChildCall(pool, {
                call: {
                    callId: "direct",
                    threadId: THREAD,
                    turnId: "turn-1",
                    toolCallId: "tc-direct",
                    tool: "research",
                    childWorkflowId: "w-1",
                    executorId: "host-a",
                },
                state: "done",
                item: kinds.itemOf("call.done", {
                    threadId: THREAD,
                    source: "call:direct",
                    payload: { callId: "direct", shortId: "c-0", tool: "research", summary: "x" },
                }),
            }),
        );

        const items = unwrapOrThrow(await backgroundOf(pool, THREAD));

        expect(items.map((item) => [item.id, item.state, item.actions])).toEqual([
            ["run-new", "running", ["stop"]],
            ["run-old", "running", ["stop"]],
            ["ended", "done", []],
        ]);
        expect(items[1]).toMatchObject({ shortId: shortIdOf("run-old"), kind: "call", title: "lookup", toolCallId: "tc-run-old", turnId: "turn-1" });
        expect(items[1]?.deadlineAt).toBe(deadline.toISOString());
        expect(items[0]?.deadlineAt).toBeUndefined();
        expect(items[2]).toMatchObject({ detail: "TP53 is a tumor suppressor.", endedInTurnId: "turn-2" });
        expect(items[2]?.endedAt).toBeDefined();
    });

    it("gives at most the cap of items", async () => {
        for (let n = 0; n < BACKGROUND_ITEMS_LIMIT + 5; n++) await newCall(`c-${n}`);

        expect(unwrapOrThrow(await backgroundOf(pool, THREAD))).toHaveLength(BACKGROUND_ITEMS_LIMIT);
    });

    it("gives the changes after a value of the sequence, in its order", async () => {
        await newCall("a");
        await newCall("b");
        const [first] = unwrapOrThrow(await backgroundChangesAfter(pool, THREAD, 0, 10));
        await endDone("a", "done");

        const changes = unwrapOrThrow(await backgroundChangesAfter(pool, THREAD, first?.seq ?? 0, 10));

        expect(changes.map((change) => [change.item.id, change.item.state])).toEqual([
            ["b", "running"],
            ["a", "done"],
        ]);
    });
});
