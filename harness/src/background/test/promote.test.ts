/**
 * The runner of the background calls with no workflow: the promote, the time limit, and the wake after the end.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { callKeyOf } from "../../provenance/event-id.js";
import { createToolOutputStore } from "../../state/tool-outputs.js";
import { refuseCommits } from "../../state/test/__fixtures__/act-notes.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { insertCall } from "../call-rows.js";
import { createBackgroundCalls } from "../promote.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("background-promote"));
});

afterEach(async () => {
    await drop();
});

async function until(check: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error("the condition did not hold in time");
        await Bun.sleep(20);
    }
}

describe("the runner of the background calls", () => {
    it("sweeps a database with no promoted child, and asks DBOS nothing", async () => {
        const calls = createBackgroundCalls({ pool, registry: defaultKindRegistry(), identity: () => ({ executorId: "host-a", incarnation: "first" }) });

        expect(await calls.sweep()).toBe(0);
    });

    it("cancels a call that passes its time limit, puts an item that wakes, and wakes the thread after the commit", async () => {
        const woken: string[] = [];
        const calls = createBackgroundCalls({
            pool,
            registry: defaultKindRegistry(),
            identity: () => ({ executorId: "host-a", incarnation: "first" }),
            deadlineMs: 200,
            wake: async (threadId) => {
                const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
                woken.push(`${threadId}:${rows[0]?.n ?? 0}`);
            },
        });
        let aborted = false;
        calls.promotes.promote("turn-1");
        const settled = await calls.settle({
            turn: { turnId: "turn-1", threadId: "t1", rootSource: { agentId: "agent", callPath: ["agent"] } },
            tool: "slow",
            toolCallId: "c1",
            ctx: { ...makeToolContext().ctx, invocationId: "c1" },
            work: (ctx) =>
                new Promise<{ readonly done: boolean }>((resolve) =>
                    ctx.signal.addEventListener(
                        "abort",
                        () => {
                            aborted = true;
                            resolve({ done: false });
                        },
                        { once: true },
                    ),
                ),
            endOf: () => Promise.resolve({ outcome: "ok", summary: { text: "never" } }),
        });

        expect(settled).toMatchObject({ kind: "backgrounded", callId: "turn-1:c1" });
        await until(async () => (await pool.query("SELECT 1 FROM cortex_inbox_items WHERE kind = 'call.canceled'")).rowCount === 1);
        expect(aborted).toBe(true);
        const items = await pool.query<{ wake: boolean; payload: { reason: string } }>("SELECT wake, payload FROM cortex_inbox_items");
        expect(items.rows.map((row) => [row.wake, row.payload.reason])).toEqual([[true, "deadline"]]);
        const rows = await pool.query<{ state: string; ended_reason: string }>("SELECT state, ended_reason FROM cortex_background_calls");
        expect(rows.rows).toEqual([{ state: "canceled", ended_reason: "deadline" }]);
        await until(() => Promise.resolve(woken.length === 1));
        expect(woken).toEqual(["t1:1"]);
    });

    it("keeps a call in its turn when no promote comes, and gives its usage to the turn", async () => {
        const calls = createBackgroundCalls({ pool, registry: defaultKindRegistry(), identity: () => ({ executorId: "host-a", incarnation: "first" }) });
        const turnUsage = {};
        const settled = await calls.settle({
            turn: { turnId: "turn-2", threadId: "t2", rootSource: { agentId: "agent", callPath: ["agent"] } },
            tool: "quick",
            toolCallId: "q1",
            ctx: { ...makeToolContext().ctx, invocationId: "q1", turnUsage },
            work: (ctx) => {
                Object.assign(ctx.turnUsage ?? {}, { inputTokens: 10 });
                return Promise.resolve({ answer: 42 });
            },
            endOf: () => Promise.resolve({ outcome: "ok", summary: { text: "42" } }),
        });

        expect(settled).toEqual({ answer: 42 });
        expect(turnUsage).toMatchObject({ inputTokens: 10 });
        expect((await pool.query("SELECT 1 FROM cortex_background_calls")).rowCount).toBe(0);
    });
});

describe("a background call that lost its process, for the provenance log", () => {
    const ANALYSIS = "aaaaaaaa-0000-4000-8000-000000000001";
    const lost = { executorId: "host-a", incarnation: "first" };
    const runner = () =>
        createBackgroundCalls({
            pool,
            registry: defaultKindRegistry(),
            identity: () => ({ executorId: "host-a", incarnation: "second" }),
            provRecorder: keepingRecorder(pool),
        });
    const statesOfCalls = async (): Promise<unknown[]> =>
        (await pool.query<{ state: string }>("SELECT state FROM cortex_background_calls ORDER BY tool")).rows.map(({ state }) => state);

    beforeEach(async () => {
        (await createThreadStore(pool).createThread({ threadId: "t-1", analysisId: ANALYSIS, userId: "u-1" }))._unsafeUnwrap();
        for (const tool of ["lookup", "write_file"]) {
            const call = { callId: `turn-1:${tool}`, threadId: "t-1", turnId: "turn-1", toolCallId: tool, tool, identity: lost, leaseMs: 60_000 };
            (await insertCall(pool, call))._unsafeUnwrap();
        }
    });

    it("is a gap with the turn and the call when its tool writes files, and a lookup is none (scenario: A lookup whose process stopped)", async () => {
        expect(await runner().sweep()).toBe(2);
        expect(await runner().sweep()).toBe(0);

        expect(await statesOfCalls()).toEqual(["interrupted", "interrupted"]);
        const eventId = `call:${callKeyOf({ turnId: "turn-1", callId: "write_file" })}/interrupted`;
        expect(await keptFacts(pool, ANALYSIS)).toEqual([{ eventId, gap: "interrupted", delta: null }]);
    });

    it("is no gap when the transaction of its end rolls back", async () => {
        await refuseCommits(pool, "cortex_background_calls");

        expect(await runner().sweep()).toBe(0);

        expect(await statesOfCalls()).toEqual(["running", "running"]);
        expect(await keptFacts(pool, ANALYSIS)).toEqual([]);
    });

    async function endAfterDrain(tool: string, provRecorder: ReturnType<typeof keepingRecorder> | undefined): Promise<string | undefined> {
        const ending = Promise.withResolvers<{ readonly done: boolean }>();
        const first = createBackgroundCalls({ pool, registry: defaultKindRegistry(), identity: () => lost, provRecorder });
        const settled = await first.settle({
            turn: { turnId: "turn-2", threadId: "t-1", rootSource: { agentId: "agent", callPath: ["agent"] } },
            tool,
            toolCallId: "w1",
            ctx: { ...makeToolContext().ctx, invocationId: "w1" },
            startsInBackground: true,
            work: () => ending.promise,
            // The end of a long output keeps its text first, as the loop does.
            endOf: async () => {
                const kept = { analysisId: ANALYSIS, ref: "long", toolName: tool, toolCallId: "w1", threadId: "t-1", content: "written", totalLength: 7 };
                (await createToolOutputStore(pool).put(kept))._unsafeUnwrap();
                return { outcome: "ok", summary: { text: "written", ref: "long" } };
            },
        });
        expect(settled).toMatchObject({ kind: "backgrounded", callId: "turn-2:w1" });

        await first.drain(10);
        ending.resolve({ done: true });
        // The call has no live work after this, thus an end of it has landed.
        await first.drain(5_000);
        return stateOfLate();
    }
    const stateOfLate = async (): Promise<string | undefined> =>
        (await pool.query<{ state: string }>("SELECT state FROM cortex_background_calls WHERE call_id = 'turn-2:w1'")).rows[0]?.state;

    const keptText = async (): Promise<string | undefined> => (await createToolOutputStore(pool).get(ANALYSIS, "long"))._unsafeUnwrap()?.content;

    it("gets no end and keeps no text after the drain when it writes files, and the next sweep gives its gap", async () => {
        expect(await endAfterDrain("write_file", keepingRecorder(pool))).toBe("running");
        expect(await keptText()).toBeUndefined();
        await runner().sweep();
        expect(await stateOfLate()).toBe("interrupted");
        expect((await keptFacts(pool, ANALYSIS)).map(({ eventId }) => eventId)).toContain(`call:${callKeyOf({ turnId: "turn-2", callId: "w1" })}/interrupted`);
    });

    it("says in the log of the host that it threw, also after the drain", async () => {
        const failing = Promise.withResolvers<never>();
        const logger = createCapturingLogger();
        const first = createBackgroundCalls({ pool, registry: defaultKindRegistry(), identity: () => lost, provRecorder: keepingRecorder(pool), logger });
        await first.settle({
            turn: { turnId: "turn-2", threadId: "t-1", rootSource: { agentId: "agent", callPath: ["agent"] } },
            tool: "write_file",
            toolCallId: "w1",
            ctx: { ...makeToolContext().ctx, invocationId: "w1" },
            startsInBackground: true,
            work: () => failing.promise,
            endOf: () => Promise.reject(new Error("the call gave no result")),
        });

        await first.drain(10);
        failing.reject(new Error("the disk is full"));
        await first.drain(5_000);

        expect(logger.records.map(({ msg }) => msg).join("\n")).toContain("a background call threw");
        expect(await stateOfLate()).toBe("running");
    });

    it("gets its end after the drain when it writes no file, and on a host with no log", async () => {
        expect(await endAfterDrain("lookup", keepingRecorder(pool))).toBe("done");
        expect(await keptText()).toBe("written");
        await pool.query("DELETE FROM cortex_background_calls");
        expect(await endAfterDrain("write_file", undefined)).toBe("done");
    });
});
