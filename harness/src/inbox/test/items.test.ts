/**
 * The put, the coalesce, the take, and the kind registry of the inbox.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { putItem, readItemState, returnUnstoredItems, takeItems, withdrawItem, type InboxItemInput, type ItemPayload } from "../items.js";
import { createKindRegistry, defaultKindRegistry, NOTIFICATION_ENVELOPE, renderItems } from "../kinds.js";

const str = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("inbox-items"));
});

afterEach(async () => {
    await drop();
});

const item = (id: string, fields: Partial<InboxItemInput> = {}): InboxItemInput => ({
    id,
    threadId: "t1",
    kind: "call.done",
    source: "call:c1",
    wake: true,
    priority: 1,
    payload: { callId: id },
    ...fields,
});

type Row = {
    item_id: string;
    kind: string;
    source: string;
    wake: boolean;
    priority: number;
    payload: unknown;
    payload_ref: string | null;
    count: number;
    state: string;
};
const rowsOf = async (): Promise<Row[]> =>
    (await pool.query<Row>("SELECT item_id, kind, source, wake, priority, payload, payload_ref, count, state FROM cortex_inbox_items ORDER BY seq")).rows;

describe("the put of an item", () => {
    it("keeps each field, with the state new", async () => {
        expect(unwrapOrThrow(await putItem(pool, item("done:c1", { payloadRef: "output:c1" })))).toBe("new");
        expect(await rowsOf()).toEqual([
            {
                item_id: "done:c1",
                kind: "call.done",
                source: "call:c1",
                wake: true,
                priority: 1,
                payload: { callId: "done:c1" },
                payload_ref: "output:c1",
                count: 1,
                state: "new",
            },
        ]);
    });

    it("keeps an item whose text holds a NUL, without the NUL", async () => {
        expect(unwrapOrThrow(await putItem(pool, item("nul", { payload: { summary: "RNA\u0000-seq" } })))).toBe("new");
        expect((await rowsOf()).map((row) => row.payload)).toEqual([{ summary: "RNA-seq" }]);
    });

    it("makes no row for a duplicate id, also after a take", async () => {
        unwrapOrThrow(await putItem(pool, item("done:c1")));
        expect(unwrapOrThrow(await putItem(pool, item("done:c1")))).toBe("duplicate");
        unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "0" }));
        expect(unwrapOrThrow(await putItem(pool, item("done:c1")))).toBe("duplicate");
        expect((await rowsOf()).map((row) => [row.item_id, row.state])).toEqual([["done:c1", "taken"]]);
    });

    it("puts an item again with the id that the withdraw of a failed open freed, and keeps the id of a withdraw by a stop", async () => {
        unwrapOrThrow(await putItem(pool, item("m-1")));
        unwrapOrThrow(await withdrawItem(pool, "t1", "m-1", { cause: "failed_open", freeId: true }));
        unwrapOrThrow(await putItem(pool, item("m-2")));
        unwrapOrThrow(await withdrawItem(pool, "t1", "m-2", { cause: "stop" }));

        expect(unwrapOrThrow(await putItem(pool, item("m-1")))).toBe("new");
        expect(unwrapOrThrow(await putItem(pool, item("m-2")))).toBe("duplicate");
        expect((await rowsOf()).map((row) => [row.item_id, row.state])).toEqual([
            ["m-1", "new"],
            ["m-2", "withdrawn"],
        ]);
    });

    it("merges a burst with one coalesce key into one item with its count", async () => {
        const burst = ["f1", "f2", "f3"].map((id) => item(id, { kind: "run.step-failed", coalesceKey: "run:r1:step-failed", wake: false }));
        const outcomes = [];
        for (const one of burst) outcomes.push(unwrapOrThrow(await putItem(pool, one)));
        expect(outcomes).toEqual(["new", "merged", "merged"]);
        expect(unwrapOrThrow(await putItem(pool, burst[1] ?? item("none")))).toBe("duplicate");
        expect((await rowsOf()).map((row) => [row.item_id, row.count, row.payload])).toEqual([["f1", 3, { callId: "f3" }]]);

        // A taken item leaves the coalesce key: the next put makes a new item.
        unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "0" }));
        expect(unwrapOrThrow(await putItem(pool, item("f4", { kind: "run.step-failed", coalesceKey: "run:r1:step-failed" })))).toBe("new");
    });
});

describe("the take of the items", () => {
    it("gives the items by priority, then by arrival, and the same items again for the same key", async () => {
        unwrapOrThrow(await putItem(pool, item("low-1", { priority: 3 })));
        unwrapOrThrow(await putItem(pool, item("high", { priority: 0 })));
        unwrapOrThrow(await putItem(pool, item("low-2", { priority: 3 })));
        unwrapOrThrow(await putItem(pool, item("other-thread", { threadId: "t2" })));

        const taken = unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "0" }));
        expect(taken.map((one) => one.id)).toEqual(["high", "low-1", "low-2"]);

        unwrapOrThrow(await putItem(pool, item("later", { priority: 0 })));
        const again = unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "0" }));
        expect(again.map((one) => one.id)).toEqual(["high", "later", "low-1", "low-2"]);

        const next = unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "1" }));
        expect(next).toEqual([]);
        const states = await pool.query<{ item_id: string; taken_by_turn: string | null; taken_at_step: string | null }>(
            "SELECT item_id, taken_by_turn, taken_at_step FROM cortex_inbox_items WHERE thread_id = 't1' ORDER BY item_id",
        );
        expect(states.rows.every((row) => row.taken_by_turn === "turn-1" && row.taken_at_step === "0")).toBe(true);
    });
});

describe("the return of the items of a canceled turn", () => {
    it("returns each item that no write of the turn stored, as an item that wakes nothing", async () => {
        unwrapOrThrow(await putItem(pool, item("stored")));
        unwrapOrThrow(await putItem(pool, item("unstored")));
        unwrapOrThrow(await putItem(pool, item("message", { kind: "user.message", source: "user" })));
        unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "opening" }));
        await pool.query("UPDATE cortex_inbox_items SET stored_at = clock_timestamp() WHERE item_id = 'stored'");

        unwrapOrThrow(await returnUnstoredItems(pool, "t1", "turn-1"));

        expect((await rowsOf()).map((row) => [row.item_id, row.state, row.wake])).toEqual([
            ["stored", "taken", true],
            ["unstored", "new", false],
            ["message", "new", false],
        ]);
    });
});

describe("the kind registry", () => {
    it("opens each notification with the envelope that asks for an answer in proportion", () => {
        expect(NOTIFICATION_ENVELOPE).toBe(
            "This is a system notification, not a message of the user. Answer in proportion to the conversation. If the result needs nothing more, say so in one or two sentences. Do not start new work that nobody asked for. When something stopped, end with what you can do about it, or with what the person can give. When in doubt, do less.",
        );
    });

    it("renders each item through its entry, with the envelope for a notification and the count of a merged item", async () => {
        const registry = defaultKindRegistry();
        registry.register("run.step-failed", {
            audience: "notification",
            idOf: (payload) => `${str(payload.runId)}:${str(payload.stepId)}:failed`,
            coalesceKeyOf: (payload) => `run:${str(payload.runId)}:step-failed`,
            priority: 2,
            wakes: () => false,
            render: (one) => `[run ${str(one.payload.runId)}] a step failed: ${str(one.payload.stepId)}`,
            display: () => ({ title: "A step failed" }),
        });
        const message = registry.itemOf("user.message", { threadId: "t1", source: "user", payload: { messageId: "m1", text: "Compare the groups." } });
        expect(message).toMatchObject({ id: "m1", wake: true, priority: 0 });
        for (const stepId of ["s1", "s2"]) {
            unwrapOrThrow(await putItem(pool, registry.itemOf("run.step-failed", { threadId: "t1", source: "run:r1", payload: { runId: "r1", stepId } })));
        }
        unwrapOrThrow(await putItem(pool, message));
        unwrapOrThrow(await putItem(pool, item("x1", { kind: "budget.alert", priority: 5, payload: { used: "80%" } })));

        const taken = unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "0" }));
        expect(renderItems(registry, taken)).toEqual([
            { itemId: "m1", kind: "user.message", text: "Compare the groups.", synthetic: false, display: { title: "Compare the groups." } },
            {
                itemId: "r1:s1:failed",
                kind: "run.step-failed",
                text: `${NOTIFICATION_ENVELOPE}\n[run r1] a step failed: s2\n(This notification occurred 2 times.)`,
                synthetic: true,
                display: { title: "A step failed" },
            },
            {
                itemId: "x1",
                kind: "budget.alert",
                text: `${NOTIFICATION_ENVELOPE}\n[budget.alert] {"used":"80%"}`,
                synthetic: true,
                display: { title: "budget.alert" },
            },
        ]);
    });

    it("refuses to make an item of a kind with no entry", () => {
        expect(() => createKindRegistry().itemOf("call.done", { threadId: "t1", source: "call:c1", payload: {} })).toThrow(
            'The inbox kind "call.done" has no entry',
        );
    });
});

describe("the references of a message in its item state", () => {
    const references: ItemPayload[string] = [
        { kind: "file", path: "data/inputs/f1/counts.csv", label: "counts", selection: { columns: ["gene"], rows: [1, { from: 3, to: 5 }] } },
        { kind: "run", runId: "r-1" },
        { kind: "step", runId: "r-1", stepId: "s-1", label: "QC" },
        { kind: "finding", findingId: "f-1", runId: "r-1" },
    ];

    const putMessage = async (messageId: string, extra: ItemPayload = {}): Promise<void> => {
        const message = defaultKindRegistry().itemOf("user.message", {
            threadId: "t1",
            source: "user",
            payload: { messageId, text: "Look at this", ...extra },
        });
        expect(unwrapOrThrow(await putItem(pool, message))).toBe("new");
    };

    it("gives the stored references of a message, in their order and with each field", async () => {
        await putMessage("m-refs", { references });

        const state = unwrapOrThrow(await readItemState(pool, "m-refs"));
        expect(state).toMatchObject({ threadId: "t1", kind: "user.message", text: "Look at this" });
        expect(state?.references).toEqual(references);
    });

    it("gives no references for a message whose payload has none", async () => {
        await putMessage("m-plain");

        const state = unwrapOrThrow(await readItemState(pool, "m-plain"));
        expect(state).toMatchObject({ threadId: "t1", kind: "user.message", text: "Look at this" });
        expect(state?.references).toBeUndefined();
    });

    it("gives no references for a message whose payload holds a null in their place", async () => {
        await putMessage("m-null", { references: null });

        const state = unwrapOrThrow(await readItemState(pool, "m-null"));
        expect(state).toMatchObject({ threadId: "t1", kind: "user.message", text: "Look at this" });
        expect(state?.references).toBeUndefined();
    });
});
