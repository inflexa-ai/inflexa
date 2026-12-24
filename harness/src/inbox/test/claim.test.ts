/**
 * The claim and the release of a thread under parallel writers, the wake turn, the cap, and the credential read.
 *
 * A turn here is a loop in the process of the test: it takes the inbox at each boundary, waits a random time, and
 * tries to release. The claim and the release are the code under test.
 */

import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import { z } from "zod";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { claimThreadForUser, claimThreadForWake, holdWakeItem, holdWakeItems, releaseThread, wakeTurnIdOf } from "../claim.js";
import { putItem, takeItems, type InboxItemInput } from "../items.js";

setDefaultTimeout(600_000);

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("inbox-claim"));
});

afterEach(async () => {
    await drop();
});

let threads = 0;
async function newThread(): Promise<string> {
    const threadId = `t-${threads++}`;
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ($1, 'a-1', 'u-1')", [threadId]);
    return threadId;
}

const doneItem = (threadId: string, id: string): InboxItemInput => ({
    id,
    threadId,
    kind: "call.done",
    source: `call:${id}`,
    wake: true,
    priority: 1,
    payload: { callId: id },
});
const userItem = (threadId: string, id: string): InboxItemInput => ({
    id,
    threadId,
    kind: "user.message",
    source: "user",
    wake: true,
    priority: 0,
    payload: { messageId: id, text: id },
});

const holderOf = async (threadId: string): Promise<{ active_turn_id: string | null; waits_for_person_since: Date | null }> => {
    const { rows } = await pool.query<{ active_turn_id: string | null; waits_for_person_since: Date | null }>(
        "SELECT active_turn_id, waits_for_person_since FROM cortex_analysis_threads WHERE thread_id = $1",
        [threadId],
    );
    const row = rows[0];
    if (row === undefined) throw new Error("no thread");
    return row;
};

/** The turns of one thread: each item that each turn took, and the number of turns that run at one time. */
function createTurns(threadId: string) {
    const running = new Set<string>();
    const took = new Map<string, string[]>();
    const turns: Promise<void>[] = [];
    let overlap = 0;
    let maxOverlap = 0;
    const stillRuns = (turnId: string): Promise<boolean> => Promise.resolve(running.has(turnId));
    const run = (turnId: string): void => {
        running.add(turnId);
        overlap++;
        maxOverlap = Math.max(maxOverlap, overlap);
        turns.push(
            (async () => {
                for (let step = 0; ; step++) {
                    const items = unwrapOrThrow(await takeItems(pool, threadId, { turnId, step: String(step) }));
                    took.set(turnId, [...(took.get(turnId) ?? []), ...items.map((one) => one.id)]);
                    await sleep(Math.random() * 10);
                    overlap--;
                    if (unwrapOrThrow(await releaseThread(pool, threadId, turnId)) === "released") break;
                    overlap++;
                }
                running.delete(turnId);
            })(),
        );
    };
    return {
        stillRuns,
        run,
        took,
        settled: async (): Promise<void> => {
            for (let i = 0; i < turns.length; i++) await turns[i];
        },
        maxOverlap: () => maxOverlap,
    };
}

describe("the claim and the release of a thread", () => {
    it("loses no item, runs one turn at a time, and takes each item one time", async () => {
        const rounds = Number(process.env.INBOX_RACE_ROUNDS ?? "25");
        for (let round = 0; round < rounds; round++) {
            const threadId = await newThread();
            const turns = createTurns(threadId);
            const ids: string[] = [];
            const user = async (id: string): Promise<void> => {
                unwrapOrThrow(await putItem(pool, userItem(threadId, id)));
                const claim = unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: `user-${id}`, userId: "u1", stillRuns: turns.stillRuns }));
                if (claim.kind === "claimed") turns.run(claim.turnId);
            };
            const wake = async (id: string): Promise<void> => {
                unwrapOrThrow(await putItem(pool, doneItem(threadId, id)));
                const claim = unwrapOrThrow(
                    await claimThreadForWake(pool, { threadId, capPerHour: 1_000, hasCredential: () => true, stillRuns: turns.stillRuns }),
                );
                if (claim.kind === "claimed") turns.run(claim.turnId);
            };
            ids.push(`u-${round}-start`);
            await user(`u-${round}-start`);
            const writers: Promise<void>[] = [];
            for (let i = 0; i < 8; i++) {
                const id = `n-${round}-${i}`;
                ids.push(id);
                writers.push(sleep(Math.random() * 30).then(() => wake(id)));
            }
            for (let i = 0; i < 3; i++) {
                const id = `u-${round}-${i}`;
                ids.push(id);
                writers.push(sleep(Math.random() * 30).then(() => user(id)));
            }
            await Promise.all(writers);
            await turns.settled();

            expect((await holderOf(threadId)).active_turn_id).toBeNull();
            const states = await pool.query<{ item_id: string; state: string }>("SELECT item_id, state FROM cortex_inbox_items WHERE thread_id = $1", [
                threadId,
            ]);
            expect(states.rows.every((row) => row.state === "taken")).toBe(true);
            const taken = [...turns.took.values()].flat();
            expect(taken.sort()).toEqual([...ids].sort());
            expect(turns.maxOverlap()).toBe(1);
        }
    });

    it("gives a wake turn the id of the first wake item, and a second claim starts no turn", async () => {
        const threadId = await newThread();
        const running = new Set<string>();
        const stillRuns = (turnId: string): Promise<boolean> => Promise.resolve(running.has(turnId));
        unwrapOrThrow(await putItem(pool, { ...doneItem(threadId, "quiet"), wake: false }));
        expect(unwrapOrThrow(await claimThreadForWake(pool, { threadId, capPerHour: 20, hasCredential: () => true, stillRuns }))).toEqual({ kind: "idle" });
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c1")));
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c2")));
        const first = unwrapOrThrow(await claimThreadForWake(pool, { threadId, capPerHour: 20, hasCredential: () => true, stillRuns }));
        expect(first).toEqual({ kind: "claimed", turnId: wakeTurnIdOf("done:c1"), itemId: "done:c1" });
        running.add(wakeTurnIdOf("done:c1"));
        expect(unwrapOrThrow(await claimThreadForWake(pool, { threadId, capPerHour: 20, hasCredential: () => true, stillRuns }))).toEqual({
            kind: "held",
            turnId: wakeTurnIdOf("done:c1"),
        });
        expect(unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "user-1", userId: "u1", stillRuns }))).toEqual({
            kind: "held",
            turnId: wakeTurnIdOf("done:c1"),
        });
        // A holder that no longer runs gives way, after the grace of its start.
        running.clear();
        expect(unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "user-1", userId: "u1", stillRuns })).kind).toBe("held");
        await pool.query("UPDATE cortex_analysis_threads SET active_turn_claimed_at = active_turn_claimed_at - interval '2 minutes' WHERE thread_id = $1", [
            threadId,
        ]);
        expect(unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "user-1", userId: "u1", stillRuns }))).toEqual({
            kind: "claimed",
            turnId: "user-1",
        });
        expect(unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "user-1", userId: "u1", stillRuns }))).toEqual({
            kind: "claimed",
            turnId: "user-1",
        });
        expect(unwrapOrThrow(await claimThreadForUser(pool, { threadId: "absent", turnId: "user-2", userId: "u1", stillRuns }))).toEqual({ kind: "no_thread" });
    });

    it("caps the wake turns of the hour, and a user turn takes the held items", async () => {
        const threadId = await newThread();
        const stillRuns = (): Promise<boolean> => Promise.resolve(false);
        const claim = () => claimThreadForWake(pool, { threadId, capPerHour: 1, hasCredential: () => true, stillRuns });
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "b1")));
        const first = unwrapOrThrow(await claim());
        expect(first.kind).toBe("claimed");
        unwrapOrThrow(await takeItems(pool, threadId, { turnId: wakeTurnIdOf("b1"), step: "0" }));
        expect(unwrapOrThrow(await releaseThread(pool, threadId, wakeTurnIdOf("b1")))).toBe("released");

        const held = ["b2", "b3", "b4", "b5", "b6"];
        const claims = [];
        for (const id of held) {
            unwrapOrThrow(await putItem(pool, doneItem(threadId, id)));
            claims.push(unwrapOrThrow(await claim()).kind);
        }
        expect(claims).toEqual(["capped", "capped", "capped", "capped", "capped"]);
        expect((await holderOf(threadId)).active_turn_id).toBeNull();

        unwrapOrThrow(await putItem(pool, userItem(threadId, "m1")));
        expect(unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "user-m1", userId: "u1", stillRuns })).kind).toBe("claimed");
        const taken = unwrapOrThrow(await takeItems(pool, threadId, { turnId: "user-m1", step: "0" }));
        expect(taken.map((one) => one.id)).toEqual(["m1", ...held]);
        // A wake record older than an hour no longer counts.
        await pool.query("UPDATE cortex_thread_wakes SET claimed_at = claimed_at - interval '2 hours' WHERE thread_id = $1", [threadId]);
        expect(unwrapOrThrow(await releaseThread(pool, threadId, "user-m1"))).toBe("released");
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "b7")));
        expect(unwrapOrThrow(await claim())).toEqual({ kind: "claimed", turnId: wakeTurnIdOf("b7"), itemId: "b7" });
    });

    it("starts no wake turn for a thread with no credential, and marks that the thread waits for a person", async () => {
        const threadId = await newThread();
        const stillRuns = (): Promise<boolean> => Promise.resolve(false);
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c1")));
        expect(unwrapOrThrow(await claimThreadForWake(pool, { threadId, capPerHour: 20, hasCredential: () => false, stillRuns }))).toEqual({
            kind: "no_credential",
        });
        const waiting = await holderOf(threadId);
        expect(waiting.active_turn_id).toBeNull();
        expect(waiting.waits_for_person_since).not.toBeNull();
        const states = await pool.query<{ state: string }>("SELECT state FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        expect(states.rows).toEqual([{ state: "new" }]);

        unwrapOrThrow(await putItem(pool, userItem(threadId, "m1")));
        expect(unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "user-m1", userId: "u1", stillRuns })).kind).toBe("claimed");
        expect((await holderOf(threadId)).waits_for_person_since).toBeNull();
        const taken = unwrapOrThrow(await takeItems(pool, threadId, { turnId: "user-m1", step: "0" }));
        expect(taken.map((one) => one.id)).toEqual(["m1", "done:c1"]);
    });

    it("keeps the thread when a new item waits at the release", async () => {
        const threadId = await newThread();
        const stillRuns = (): Promise<boolean> => Promise.resolve(true);
        unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "turn-1", userId: "u1", stillRuns }));
        unwrapOrThrow(await putItem(pool, userItem(threadId, "m2")));
        expect(unwrapOrThrow(await releaseThread(pool, threadId, "turn-1"))).toBe("items_waiting");
        expect((await holderOf(threadId)).active_turn_id).toBe("turn-1");
        expect(unwrapOrThrow(await releaseThread(pool, threadId, "turn-other"))).toBe("released");
        expect((await holderOf(threadId)).active_turn_id).toBe("turn-1");
    });
});

describe("the id of a wake turn", () => {
    it("has one length and no text of the item id, thus no id continues the id of another turn", () => {
        const ids = ["a", "a-b", "%", "_", "\\", "", "call.done:turn:call", "x".repeat(500)].map(wakeTurnIdOf);
        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(ids.map((id) => id.length)).size).toBe(1);
        expect(ids.every((id) => id.startsWith("notify-") && z.hash("sha256").safeParse(id.slice("notify-".length)).success)).toBe(true);
        expect(wakeTurnIdOf("a")).toBe(wakeTurnIdOf("a"));
    });
});

describe("the hold of a wake item", () => {
    const waitsAndWakes = async (threadId: string): Promise<{ waits: boolean; wake: boolean[] }> => {
        const { rows } = await pool.query<{ wake: boolean }>("SELECT wake FROM cortex_inbox_items WHERE thread_id = $1", [threadId]);
        return { waits: (await holderOf(threadId)).waits_for_person_since !== null, wake: rows.map((row) => row.wake) };
    };

    it("holds a new item of its thread, and the thread waits for a person", async () => {
        const threadId = await newThread();
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c1")));
        unwrapOrThrow(await holdWakeItem(pool, threadId, "done:c1"));
        expect(await waitsAndWakes(threadId)).toEqual({ waits: true, wake: [false] });
    });

    it("holds each item of a thread for the turn that holds it, and changes nothing for a turn that lost the thread", async () => {
        const threadId = await newThread();
        const stillRuns = (): Promise<boolean> => Promise.resolve(true);
        unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "turn-2", userId: "u1", stillRuns }));
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c1")));
        unwrapOrThrow(await holdWakeItems(pool, threadId, "turn-1"));
        expect(await waitsAndWakes(threadId)).toEqual({ waits: false, wake: [true] });
        unwrapOrThrow(await holdWakeItems(pool, threadId, "turn-2"));
        expect(await waitsAndWakes(threadId)).toEqual({ waits: true, wake: [false] });
    });

    it("changes nothing for an item that a turn took, and for an item of a different thread", async () => {
        const threadId = await newThread();
        const other = await newThread();
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:taken")));
        unwrapOrThrow(await takeItems(pool, threadId, { turnId: "turn-1", step: "0" }));
        unwrapOrThrow(await putItem(pool, doneItem(other, "done:other")));
        unwrapOrThrow(await holdWakeItem(pool, threadId, "done:taken"));
        unwrapOrThrow(await holdWakeItem(pool, threadId, "done:other"));
        expect(await waitsAndWakes(threadId)).toEqual({ waits: false, wake: [true] });
        expect(await waitsAndWakes(other)).toEqual({ waits: false, wake: [true] });
    });

    it("sets no new mark for an item that is held already, after a person took the thread", async () => {
        const threadId = await newThread();
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c1")));
        unwrapOrThrow(await holdWakeItem(pool, threadId, "done:c1"));
        const stillRuns = (): Promise<boolean> => Promise.resolve(false);
        unwrapOrThrow(await claimThreadForUser(pool, { threadId, turnId: "user-1", userId: "u1", stillRuns }));
        unwrapOrThrow(await holdWakeItem(pool, threadId, "done:c1"));
        expect(await waitsAndWakes(threadId)).toEqual({ waits: false, wake: [false] });
    });
});

/** The database of an earlier release, whose wake turns have the id `notify-<item id>`. */
describe("a wake turn of an earlier release", () => {
    const OLD_TURN = "notify-done:c1";
    const claim = (threadId: string, running: readonly string[]) =>
        claimThreadForWake(pool, { threadId, capPerHour: 20, hasCredential: () => true, stillRuns: (turnId) => Promise.resolve(running.includes(turnId)) });
    /** A thread with one new item, and the claim of the old turn, older than the grace of a claim. */
    async function heldByOldTurn(): Promise<string> {
        const threadId = await newThread();
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c1")));
        await pool.query("UPDATE cortex_analysis_threads SET active_turn_id = $2, active_turn_claimed_at = now() - interval '1 hour' WHERE thread_id = $1", [
            threadId,
            OLD_TURN,
        ]);
        return threadId;
    }

    it("keeps its thread while it runs, takes its item one time, and leaves nothing to wake", async () => {
        const threadId = await heldByOldTurn();
        expect(unwrapOrThrow(await claim(threadId, [OLD_TURN]))).toEqual({ kind: "held", turnId: OLD_TURN });

        expect(unwrapOrThrow(await takeItems(pool, threadId, { turnId: OLD_TURN, step: "0" })).map((item) => item.id)).toEqual(["done:c1"]);
        expect(unwrapOrThrow(await releaseThread(pool, threadId, OLD_TURN))).toBe("released");
        expect(unwrapOrThrow(await claim(threadId, []))).toEqual({ kind: "idle" });
    });

    it("gives way when it does not run, and its new item starts one turn", async () => {
        const threadId = await heldByOldTurn();
        const turnId = wakeTurnIdOf("done:c1");
        expect(unwrapOrThrow(await claim(threadId, []))).toEqual({ kind: "claimed", turnId, itemId: "done:c1" });
        expect(unwrapOrThrow(await claim(threadId, [turnId]))).toEqual({ kind: "held", turnId });

        expect(unwrapOrThrow(await takeItems(pool, threadId, { turnId, step: "0" })).map((item) => item.id)).toEqual(["done:c1"]);
        expect(unwrapOrThrow(await takeItems(pool, threadId, { turnId: OLD_TURN, step: "0" }))).toEqual([]);
        expect(unwrapOrThrow(await releaseThread(pool, threadId, turnId))).toBe("released");
        expect(unwrapOrThrow(await claim(threadId, []))).toEqual({ kind: "idle" });
    });

    it("leaves its held item for the turn of a person", async () => {
        const threadId = await newThread();
        unwrapOrThrow(await putItem(pool, doneItem(threadId, "done:c1")));
        unwrapOrThrow(await holdWakeItem(pool, threadId, "done:c1"));

        expect(unwrapOrThrow(await claim(threadId, []))).toEqual({ kind: "idle" });
        expect(unwrapOrThrow(await takeItems(pool, threadId, { turnId: "user-1", step: "0" })).map((item) => item.id)).toEqual(["done:c1"]);
    });
});
