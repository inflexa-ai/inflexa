/**
 * The signals across processes. The sender has its own pool, as another process would.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { createSignalListener, sendSignal, SIGNAL_CHANNEL, type SignalListener } from "../signals.js";

let pool: Pool;
let sender: Pool;
let listener: SignalListener;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("inbox-signals"));
    sender = new Pool(pool.options);
    listener = createSignalListener(pool, { fallbackMs: 500, reconnectMs: 50 });
});

afterEach(async () => {
    await listener.close();
    await sender.end();
    await drop();
});

async function until(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await sleep(2);
    }
}

describe("the signals", () => {
    it("reach a listener of another pool with a median delay under 50 ms", async () => {
        const received = new Map<number, number>();
        await listener.subscribe("turn:t1", (signal) => received.set(signal.seq, Date.now()));
        const delays: number[] = [];
        for (let i = 0; i < 20; i++) {
            const sentAt = Date.now();
            const seq = unwrapOrThrow(await sendSignal(sender, { target: "turn:t1", kind: "preempt", payload: { i } }));
            await until(() => received.has(seq), "the signal");
            delays.push((received.get(seq) ?? Infinity) - sentAt);
        }
        delays.sort((a, b) => a - b);
        // On a loaded runner a NOTIFY can arrive after the fallback sweep, thus the median measures the fast path, not the worst case.
        expect(delays[Math.floor(delays.length / 2)]).toBeLessThan(50);
    });

    it("gives each signal of a target one time, in order, and none from before the subscription", async () => {
        unwrapOrThrow(await sendSignal(sender, { target: "call:c1", kind: "old" }));
        const got: string[] = [];
        await listener.subscribe("call:c1", (signal) => got.push(signal.kind));
        await listener.subscribe("call:c2", () => got.push("wrong target"));
        for (const kind of ["a", "b", "c"]) unwrapOrThrow(await sendSignal(sender, { target: "call:c1", kind }));
        await until(() => got.length === 3, "the signals");
        // The fallback reads again, and it gives no repeat.
        await sleep(700);
        expect(got).toEqual(["a", "b", "c"]);
    });

    it("recovers three signals that a killed listener connection lost, and a row with no NOTIFY", async () => {
        const got: string[] = [];
        await listener.subscribe("call:c3", (signal) => got.push(signal.kind));
        await sender.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1", [`LISTEN ${SIGNAL_CHANNEL}`]);
        for (const kind of ["a", "b", "c"]) unwrapOrThrow(await sendSignal(sender, { target: "call:c3", kind }));
        await until(() => got.length === 3, "the read after the reconnect");
        expect(got).toEqual(["a", "b", "c"]);

        await sender.query("INSERT INTO cortex_signals (target, kind) VALUES ('call:c3', 'silent')");
        await until(() => got.length === 4, "the fallback read", 3_000);
        expect(got).toEqual(["a", "b", "c", "silent"]);
    });

    it("sends the NOTIFY only at the commit of the row", async () => {
        const got: string[] = [];
        await listener.subscribe("turn:t2", (signal) => got.push(signal.kind));
        const client = await sender.connect();
        try {
            await client.query("BEGIN");
            unwrapOrThrow(await sendSignal(client, { target: "turn:t2", kind: "wake" }));
            await sleep(100);
            expect(got).toEqual([]);
            await client.query("COMMIT");
        } finally {
            client.release();
        }
        await until(() => got.length === 1, "the signal after the commit");
    });
});
