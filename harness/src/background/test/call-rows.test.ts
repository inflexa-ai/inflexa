/**
 * The rows of the background calls: the end of a call with its item in one transaction, the sweep, and a late end.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import type { TransactionQuerier } from "../../lib/db-result.js";
import { presentAt } from "../../lib/present.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { countOf, makeNotes, notesOf, REFUSED, refuseCommits, transactionsOf, writeNote, writeNoteAndFail } from "../../state/test/__fixtures__/act-notes.js";
import { endCall, insertCall, renewLease, shortIdOf, sweepInterrupted, type EndedCall, type ProcessIdentity } from "../call-rows.js";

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

/** A later run of the process of {@link first}, thus its sweep takes each live call of `first`. */
const later: ProcessIdentity = { executorId: "host-a", incarnation: "second" };

const itemOf = (call: { callId: string; threadId: string; shortId: string; tool: string }) =>
    kinds.itemOf("call.interrupted", {
        threadId: call.threadId,
        source: `call:${call.callId}`,
        payload: { callId: call.callId, shortId: call.shortId, tool: call.tool },
    });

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

/** A thread of each kind that holds calls, and the analysis of its row. The last one has no row. */
const THREADS = [
    ["t-chat", "conversation", "analysis-1"],
    ["t-report", "report", "analysis-2"],
    ["t-gone", undefined, null],
] as const;

/** One live call in each thread, with ids that differ from each other. */
async function callInEachThread(): Promise<EndedCall[]> {
    const calls: EndedCall[] = [];
    for (const [threadId, type, analysisId] of THREADS) {
        if (type !== undefined)
            await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, thread_type, user_id) VALUES ($1, $2, $3, 'u1')", [
                threadId,
                analysisId,
                type,
            ]);
        const ids = { callId: `call-${threadId}`, threadId, turnId: `turn-${threadId}`, toolCallId: `toolu-${threadId}`, tool: "write_file" };
        const shortId = unwrapOrThrow(await insertCall(pool, { ...ids, identity: first, leaseMs: 60_000 }));
        calls.push({ ...ids, shortId, analysisId });
    }
    return calls;
}

const byCallId = (calls: readonly EndedCall[]): EndedCall[] => [...calls].sort((a, b) => (a.callId < b.callId ? -1 : 1));

const statesOf = async (): Promise<string[]> => {
    const { rows } = await pool.query<{ state: string }>("SELECT DISTINCT state FROM cortex_background_calls");
    return rows.map((row) => row.state);
};

describe("a function that the end of a call runs in its transaction", () => {
    const sweep = (also?: Parameters<typeof sweepInterrupted>[3]) => sweepInterrupted(pool, later, itemOf, also);
    const end = ({ callId, threadId, shortId, tool }: EndedCall, also?: Parameters<typeof endCall>[2]) =>
        endCall(pool, { callId, incarnation: "first", state: "canceled", reason: "user", item: itemOf({ callId, threadId, shortId, tool }) }, also);

    beforeEach(async () => {
        await makeNotes(pool);
    });

    it("gets each call of the sweep with its turn, its tool call, and the analysis of its thread, and commits with the sweep", async () => {
        const live = await callInEachThread();
        const given: (readonly EndedCall[])[] = [];

        const swept = unwrapOrThrow(
            await sweep((client, calls) => {
                given.push(calls);
                return writeNote(client, "swept");
            }),
        );

        expect(given.map(byCallId)).toEqual([byCallId(live)]);
        expect(byCallId(swept)).toEqual(byCallId(live));
        expect(await statesOf()).toEqual(["interrupted"]);
        expect(await countOf(pool, "cortex_inbox_items")).toBe(live.length);
        expect(await notesOf(pool)).toEqual(["swept"]);
        expect(await transactionsOf(pool, ["cortex_background_calls", "cortex_inbox_items", "notes"])).toBe(1);
    });

    it("gets the one call of an end with the same facts, and commits with the end", async () => {
        for (const call of await callInEachThread()) {
            const given: (readonly EndedCall[])[] = [];

            const ended = unwrapOrThrow(
                await end(call, (client, calls) => {
                    given.push(calls);
                    return writeNote(client, call.callId);
                }),
            );

            expect(ended).toBe(true);
            expect(given).toEqual([[call]]);
            expect(
                await transactionsOf(pool, [
                    `(SELECT xmin FROM cortex_background_calls WHERE call_id = '${call.callId}') AS call`,
                    `(SELECT xmin FROM cortex_inbox_items WHERE thread_id = '${call.threadId}') AS item`,
                    `(SELECT xmin FROM notes WHERE note = '${call.callId}') AS note`,
                ]),
            ).toBe(1);
        }
        expect(await notesOf(pool)).toHaveLength(THREADS.length);
    });

    it("rolls the act back when it fails, and the act gives its error", async () => {
        const call = presentAt(await callInEachThread(), 0);

        expect((await sweep((client) => writeNoteAndFail(client, "swept")))._unsafeUnwrapErr()).toBe(REFUSED);
        expect((await end(call, (client) => writeNoteAndFail(client, "ended")))._unsafeUnwrapErr()).toBe(REFUSED);

        expect(await statesOf()).toEqual(["running"]);
        for (const table of ["cortex_inbox_items", "cortex_inbox_item_ids", "notes"]) expect(await countOf(pool, table)).toBe(0);
    });

    it("leaves nothing when the act fails after it", async () => {
        const call = presentAt(await callInEachThread(), 0);
        await refuseCommits(pool, "cortex_background_calls");
        const ran: string[] = [];
        const note = (name: string) => (client: TransactionQuerier) => {
            ran.push(name);
            return writeNote(client, name);
        };

        expect((await sweep(note("sweep")))._unsafeUnwrapErr().op).toBe("background.sweep:commit");
        expect((await end(call, note("end")))._unsafeUnwrapErr().op).toBe("background.endCall:commit");

        expect(ran).toEqual(["sweep", "end"]);
        expect(await statesOf()).toEqual(["running"]);
        for (const table of ["cortex_inbox_items", "notes"]) expect(await countOf(pool, table)).toBe(0);
    });

    it("does not run when another writer ended the calls first", async () => {
        const call = presentAt(await callInEachThread(), 0);
        unwrapOrThrow(await sweep((client) => writeNote(client, "first")));

        expect(unwrapOrThrow(await sweep((client) => writeNote(client, "second")))).toEqual([]);
        expect(unwrapOrThrow(await end(call, (client) => writeNote(client, "late")))).toBe(false);

        expect(await notesOf(pool)).toEqual(["first"]);
    });
});
