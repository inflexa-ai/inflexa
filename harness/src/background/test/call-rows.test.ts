/**
 * The rows of the background calls: the end of a call with its item in one transaction, the sweep, and a late end.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { endCall, insertCall, renewLease, shortIdOf, sweepInterrupted, type ProcessIdentity } from "../call-rows.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("background-call-rows"));
});

afterEach(async () => {
    await drop();
});

const kinds = defaultKindRegistry();
const first: ProcessIdentity = { executorId: "host-a", incarnation: "first" };

async function newCall(callId: string, identity = first, leaseMs = 60_000): Promise<string> {
    return unwrapOrThrow(await insertCall(pool, { callId, threadId: "t1", turnId: "turn-1", toolCallId: callId, tool: "lookup", identity, leaseMs }));
}

const doneItem = (callId: string) =>
    kinds.itemOf("call.done", { threadId: "t1", source: `call:${callId}`, payload: { callId, shortId: shortIdOf(callId), tool: "lookup", summary: "ok" } });

describe("the rows of the background calls", () => {
    it("never shows a terminal row without its item to a reader between the writes", async () => {
        const ids = Array.from({ length: 40 }, (_, n) => `call-${n}`);
        for (const id of ids) await newCall(id);
        const done = new AbortController();
        let orphans = 0;
        const reader = (async () => {
            while (!done.signal.aborted) {
                const { rows } = await pool.query<{ n: number }>(
                    `SELECT count(*)::int AS n FROM cortex_background_calls c
                      WHERE c.state <> 'running' AND NOT EXISTS (SELECT 1 FROM cortex_inbox_items i WHERE i.item_id = 'call.done:' || c.call_id)`,
                );
                orphans += rows[0]?.n ?? 0;
            }
        })();
        await Promise.all(ids.map(async (id) => unwrapOrThrow(await endCall(pool, { callId: id, incarnation: "first", state: "done", item: doneItem(id) }))));
        done.abort();
        await reader;
        expect(orphans).toBe(0);
        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_inbox_items WHERE kind = 'call.done'");
        expect(rows[0]?.n).toBe(ids.length);
    });

    it("sweeps the calls of an earlier incarnation and of an expired lease, one item each, and a late end writes nothing", async () => {
        await newCall("restarted");
        await newCall("expired", { executorId: "host-b", incarnation: "other" }, -1_000);
        await newCall("alive", { executorId: "host-b", incarnation: "other" });
        const later: ProcessIdentity = { executorId: "host-a", incarnation: "second" };
        const itemOf = (call: { callId: string; threadId: string; shortId: string; tool: string }) =>
            kinds.itemOf("call.interrupted", {
                threadId: call.threadId,
                source: `call:${call.callId}`,
                payload: { callId: call.callId, shortId: call.shortId, tool: call.tool },
            });

        const swept = unwrapOrThrow(await sweepInterrupted(pool, later, itemOf));
        expect(swept.map((call) => call.callId).sort()).toEqual(["expired", "restarted"]);
        expect(unwrapOrThrow(await sweepInterrupted(pool, later, itemOf))).toEqual([]);
        const items = await pool.query<{ item_id: string; wake: boolean }>("SELECT item_id, wake FROM cortex_inbox_items ORDER BY item_id");
        expect(items.rows).toEqual([
            { item_id: "call.interrupted:expired", wake: false },
            { item_id: "call.interrupted:restarted", wake: false },
        ]);

        expect(unwrapOrThrow(await renewLease(pool, "restarted", "first", 60_000))).toBe(false);
        expect(unwrapOrThrow(await endCall(pool, { callId: "restarted", incarnation: "first", state: "done", item: doneItem("restarted") }))).toBe(false);
        const states = await pool.query<{ call_id: string; state: string }>("SELECT call_id, state FROM cortex_background_calls ORDER BY call_id");
        expect(states.rows).toEqual([
            { call_id: "alive", state: "running" },
            { call_id: "expired", state: "interrupted" },
            { call_id: "restarted", state: "interrupted" },
        ]);
        expect((await pool.query("SELECT 1 FROM cortex_inbox_items WHERE kind = 'call.done'")).rowCount).toBe(0);
    });

    it("gives a short id of the call, and a longer one when the short id is taken in the thread", async () => {
        const short = await newCall("call-a");
        expect(short).toBe(shortIdOf("call-a"));
        await pool.query("UPDATE cortex_background_calls SET short_id = $1 WHERE call_id = 'call-a'", [shortIdOf("call-b")]);
        expect(await newCall("call-b")).toBe(shortIdOf("call-b", 12));
    });
});
