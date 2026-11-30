/**
 * The runner of the background calls with no workflow: the promote, the time limit, and the wake after the end.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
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
