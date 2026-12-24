/**
 * The signals across processes. The sender has its own pool, as another process would.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool, type PoolClient } from "pg";

import { loseAnswer } from "../../__tests__/setup/lost-answer.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { startSilentPostgres } from "../../lib/test/silent-server.js";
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

/** Give each LISTEN of the pool to `handle`. */
function onListen(listening: Pool, handle: (send: () => Promise<unknown>, client: PoolClient) => Promise<unknown>): void {
    listening.on("connect", (client) => {
        const query = client.query.bind(client);
        const send = (...args: unknown[]): Promise<unknown> => Promise.resolve(Reflect.apply(query, client, args));
        Object.assign(client, {
            query: (...args: unknown[]): unknown =>
                args[0] === `LISTEN ${SIGNAL_CHANNEL}` ? handle(() => send(...args), client) : Reflect.apply(query, client, args),
        });
    });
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

    it("connects again when the connection is lost before the LISTEN completes", async () => {
        const server = await startSilentPostgres("closes");
        const lossy = new Pool({ host: "127.0.0.1", port: server.port, database: "d", user: "u", password: "p" });
        const retrying = createSignalListener(lossy, { reconnectMs: 5 });
        try {
            await until(() => server.statements() >= 3, "the third LISTEN");
        } finally {
            await retrying.close();
            await lossy.end();
            await server.close();
        }
    });

    it("gives no connection that still listens to the next caller of the pool", async () => {
        const two = new Pool({ ...pool.options, password: pool.options.password, max: 2 });
        loseAnswer(two, "UNLISTEN", "did not run");
        const closing = createSignalListener(two);
        try {
            await closing.subscribe("call:c5", () => undefined);
            await closing.close();

            const next = await Promise.all([two.connect(), two.connect()]);
            const channels = await Promise.all(next.map((client) => client.query<{ channel: string }>("SELECT pg_listening_channels() AS channel")));
            for (const client of next) client.release();
            expect(channels.flatMap(({ rows }) => rows.map((row) => row.channel))).toEqual([]);
        } finally {
            await two.end();
        }
    });

    it("closes at once while its LISTEN gets no answer", async () => {
        const server = await startSilentPostgres();
        const lossy = new Pool({ host: "127.0.0.1", port: server.port, database: "d", user: "u", password: "p" });
        const waiting = createSignalListener(lossy);
        try {
            await server.statement;
            const closed = waiting.close().then(() => "closed");

            expect(await Promise.race([closed, sleep(2_000, "waits")])).toBe("closed");
            expect(lossy.totalCount).toBe(0);
        } finally {
            await server.close();
            await lossy.end();
        }
    });

    it("keeps no connection when it closes during a reconnect", async () => {
        const two = new Pool({ ...pool.options, password: pool.options.password, max: 2, application_name: "closes-in-a-reconnect" });
        const gate = Promise.withResolvers<undefined>();
        let listens = 0;
        onListen(two, async (send) => {
            listens++;
            if (listens === 2) await gate.promise;
            return send();
        });
        const reconnecting = createSignalListener(two, { reconnectMs: 5 });
        try {
            await reconnecting.subscribe("call:c6", () => undefined);
            await sender.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND query = $2", [
                "closes-in-a-reconnect",
                `LISTEN ${SIGNAL_CHANNEL}`,
            ]);
            await until(() => listens === 2, "the second LISTEN");
            await reconnecting.close();
            gate.resolve(undefined);

            await until(() => two.totalCount === two.idleCount, "no connection in use");
        } finally {
            gate.resolve(undefined);
            await reconnecting.close();
            await two.end();
        }
    });

    it("connects again when the connection is lost right after the LISTEN", async () => {
        const two = new Pool({ ...pool.options, password: pool.options.password, max: 2 });
        let listens = 0;
        onListen(two, async (send, client) => {
            const listened = await send();
            listens++;
            if (listens === 1) client.emit("error", new Error("the connection is lost"));
            return listened;
        });
        // A long fallback, thus only a NOTIFY on the second connection can give the signal in time.
        const reconnecting = createSignalListener(two, { reconnectMs: 5, fallbackMs: 60_000 });
        try {
            const got: string[] = [];
            await reconnecting.subscribe("call:c7", (signal) => got.push(signal.kind));
            expect(listens).toBe(2);
            unwrapOrThrow(await sendSignal(sender, { target: "call:c7", kind: "a" }));
            await until(() => got.length === 1, "the signal");

            await reconnecting.close();
            await until(() => two.totalCount === two.idleCount, "no connection in use");
        } finally {
            await reconnecting.close();
            await two.end();
        }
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
