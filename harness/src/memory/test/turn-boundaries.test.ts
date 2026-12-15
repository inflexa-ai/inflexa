/**
 * The turn boundaries of a stored thread with the turn-start marker: a turn that holds a later user message, a wake
 * turn, and a thread stored before the marker existed. The paging, the token window, and the retract read the same rule.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ModelMessage } from "ai";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { putItem, returnUnstoredItems, takeItems } from "../../inbox/items.js";
import { inboxItemMessage, inboxItemOf, isSyntheticUserMessage, turnStartOf, withTurnStart } from "../ai-sdk-message-storage.js";
import { summaryMarkerMessage, dropMarkerMessage } from "./legacy-markers.js";
import { storedMessagesToChat } from "../conversation-display-replay.js";
import { createConversationDisplayRecorder } from "../conversation-display-recorder.js";
import { turnStarts } from "../conversation-view.js";
import { createThreadHistory, type ConversationTurn, type ThreadHistory } from "../thread-history.js";

let pool: Pool;
let drop: () => Promise<void>;
let history: ThreadHistory;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("turn-boundaries"));
    history = createThreadHistory(pool);
});

afterEach(async () => {
    await drop();
});

const user = (text: string): ModelMessage => ({ role: "user", content: text });
const assistant = (text: string): ModelMessage => ({ role: "assistant", content: [{ type: "text", text }] });
const group = (...modelMessages: ModelMessage[]): ConversationTurn => ({ modelMessages, displayMessages: [] });

const laterMessage = (id: string, text: string, author: string): ModelMessage =>
    inboxItemMessage({ marker: { kind: "user.message", id, title: text }, text, synthetic: false, author });
const doneItem = (id: string): ModelMessage =>
    inboxItemMessage({
        marker: { kind: "call.done", id, title: "lookup finished", detail: "1284 variants" },
        text: "This is a system notification, not a message of the user.\n[call c-1 done] lookup finished.",
        synthetic: true,
    });

const textOf = (message: ModelMessage): string =>
    typeof message.content === "string" ? message.content : message.content.map((part) => ("text" in part ? part.text : part.type)).join("");

async function turnsOfPage(threadId: string): Promise<string[][]> {
    const page = (await history.loadPage(threadId, { limit: 10 }))._unsafeUnwrap();
    return page.turns.map((turn) => turn.map((row) => textOf(row.message)));
}

/** A new thread: one turn that holds a second user message, then a second turn. */
async function seedTwoUserRows(threadId: string): Promise<void> {
    (
        await history.writeTurn(threadId, {
            opening: group(withTurnStart(user("u1"), "user")),
            rounds: [group(assistant("a1")), group(laterMessage("m2", "u2", "bob"), assistant("a2"))],
            close: { status: "done" },
        })
    )._unsafeUnwrap();
    (
        await history.writeTurn(threadId, { opening: group(withTurnStart(user("u3"), "user")), rounds: [group(assistant("a3"))], close: { status: "done" } })
    )._unsafeUnwrap();
}

/** A closed user turn, then a wake turn that an item started. */
async function seedWakeTurn(threadId: string): Promise<void> {
    (
        await history.writeTurn(threadId, { opening: group(withTurnStart(user("u1"), "user")), rounds: [group(assistant("a1"))], close: { status: "done" } })
    )._unsafeUnwrap();
    (
        await history.writeTurn(threadId, {
            opening: group(withTurnStart(doneItem("done:c1"), "notification")),
            rounds: [group(assistant("the lookup found 1284 variants"))],
            close: { status: "done" },
        })
    )._unsafeUnwrap();
}

/** A thread from before the marker: three genuine user rows with no marker. */
async function seedOldThread(threadId: string): Promise<void> {
    for (const n of [1, 2, 3]) (await history.appendTurn(threadId, group(user(`u${n}`), assistant(`a${n}`))))._unsafeUnwrap();
}

describe("the turn boundaries with the turn-start marker", () => {
    it("pages a later user message inside its turn, and retracts the turn whole", async () => {
        await seedTwoUserRows("t-new");
        expect(await turnsOfPage("t-new")).toEqual([
            ["u1", "a1", "u2", "a2"],
            ["u3", "a3"],
        ]);

        expect((await history.retractLastTurn("t-new"))._unsafeUnwrap()).toEqual({ kind: "retracted", messages: 2 });
        expect((await history.retractLastTurn("t-new"))._unsafeUnwrap()).toEqual({ kind: "retracted", messages: 4 });
        expect((await history.loadAll("t-new"))._unsafeUnwrap()).toEqual([]);
    });

    it("keeps whole turns in the token window on each of the three threads", async () => {
        const keep = (threadId: string, keptTurns: number) =>
            history.appendTurn(threadId, group(dropMarkerMessage({ kind: "drop", id: `d-${threadId}`, tokensBefore: 1_000, durationMs: 1, keptTurns })));
        await seedTwoUserRows("t-window");
        (await keep("t-window", 2))._unsafeUnwrap();
        await seedWakeTurn("t-window-wake");
        (await keep("t-window-wake", 1))._unsafeUnwrap();
        await seedOldThread("t-window-old");
        (await keep("t-window-old", 2))._unsafeUnwrap();

        expect((await history.loadRecent("t-window"))._unsafeUnwrap().map(textOf)).toEqual(["u1", "a1", "u2", "a2", "u3", "a3"]);
        expect((await history.loadRecent("t-window-wake"))._unsafeUnwrap().map(textOf)).toEqual([
            textOf(doneItem("done:c1")),
            "the lookup found 1284 variants",
        ]);
        expect((await history.loadRecent("t-window-old"))._unsafeUnwrap().map(textOf)).toEqual(["u2", "a2", "u3", "a3"]);
    });

    it("reads a later user message as no turn start in a view that a summary cut before its opening", async () => {
        const summary = summaryMarkerMessage("the summary", { kind: "summary", id: "s1", tokensBefore: 1_000, durationMs: 1 });
        (
            await history.writeTurn("t-summary", {
                opening: group(withTurnStart(user("u1"), "user")),
                rounds: [group(assistant("a1")), group(summary), group(laterMessage("m2", "u2", "bob"), assistant("a2"))],
                close: { status: "done" },
            })
        )._unsafeUnwrap();

        const view = (await history.loadRecent("t-summary"))._unsafeUnwrap();
        expect(view.map(textOf)).toEqual(["[Conversation Summary]\nthe summary", "u2", "a2"]);
        expect(turnStarts(view)).toEqual([false, false, false]);
        expect(await turnsOfPage("t-summary")).toHaveLength(1);
    });

    it("reads a wake turn as its own turn, and retracts only the wake turn", async () => {
        await seedWakeTurn("t-wake");
        const page = await turnsOfPage("t-wake");
        expect(page).toHaveLength(2);
        expect(page[1]?.[1]).toBe("the lookup found 1284 variants");
        expect((await history.countUserTurnsAfter("t-wake", -1))._unsafeUnwrap()).toBe(1);

        expect((await history.retractLastTurn("t-wake"))._unsafeUnwrap()).toEqual({ kind: "retracted", messages: 2 });
        expect(await turnsOfPage("t-wake")).toEqual([["u1", "a1"]]);
    });

    it("keeps the boundaries of a thread stored before the marker", async () => {
        await seedOldThread("t-old");
        expect(await turnsOfPage("t-old")).toEqual([
            ["u1", "a1"],
            ["u2", "a2"],
            ["u3", "a3"],
        ]);
        expect((await history.countUserTurnsAfter("t-old", -1))._unsafeUnwrap()).toBe(3);
        expect((await history.retractLastTurn("t-old"))._unsafeUnwrap()).toEqual({ kind: "retracted", messages: 2 });
        expect(await turnsOfPage("t-old")).toHaveLength(2);
    });

    it("reads an old turn as a turn before the first marked turn of the thread", async () => {
        await seedOldThread("t-mixed");
        await seedTwoUserRows("t-mixed");
        expect(await turnsOfPage("t-mixed")).toEqual([
            ["u1", "a1"],
            ["u2", "a2"],
            ["u3", "a3"],
            ["u1", "a1", "u2", "a2"],
            ["u3", "a3"],
        ]);
        expect((await history.countUserTurnsAfter("t-mixed", -1))._unsafeUnwrap()).toBe(5);
    });
});

describe("the rows of a later user message and of an item", () => {
    it("stores each as a row of its round, and the display read shows the message and the notification", async () => {
        const recorder = createConversationDisplayRecorder({ userText: "u1", agentId: "agent", sink: () => undefined });
        const opening: ConversationTurn = { modelMessages: [withTurnStart(user("u1"), "user")], displayMessages: recorder.takeOpening(), author: "ann" };
        const first = [assistant("a1")];
        const firstDisplay = recorder.takeRound(first);
        const firstAssistant = recorder.assistantMessageId();
        const taken = [laterMessage("m2", "u2", "bob"), doneItem("done:c1")];
        const starts = recorder.takeLater(taken);
        expect(starts.map((event) => (event.type === "message-start" ? [event.role, event.messageId] : [event.type]))).toEqual([
            ["user", "m2"],
            ["user", "done:c1"],
            ["assistant", recorder.assistantMessageId()],
        ]);
        expect(recorder.assistantMessageId()).not.toBe(firstAssistant);
        expect(recorder.takeLater(taken)).toEqual([]);
        const second = [...taken, assistant("a2")];
        (
            await history.writeTurn("t-rows", {
                opening,
                rounds: [
                    { modelMessages: first, displayMessages: firstDisplay },
                    { modelMessages: second, displayMessages: recorder.takeRound(second) },
                ],
                close: { status: "done" },
            })
        )._unsafeUnwrap();

        const rows = (await history.loadAll("t-rows"))._unsafeUnwrap().flat();
        expect(rows.map((row) => [row.message.role, turnStartOf(row.message) ?? null, inboxItemOf(row.message)?.kind ?? null, row.author ?? null])).toEqual([
            ["user", "user", null, "ann"],
            ["assistant", null, null, null],
            ["user", null, "user.message", "bob"],
            ["user", null, "call.done", null],
            ["assistant", null, null, null],
        ]);
        expect(isSyntheticUserMessage(rows[2]?.message ?? user(""))).toBe(false);
        expect(isSyntheticUserMessage(rows[3]?.message ?? user(""))).toBe(true);
        expect(inboxItemOf(rows[3]?.message ?? user(""))?.id).toBe("done:c1");

        const chat = storedMessagesToChat(rows);
        expect(chat.map((message) => [message.role, message.parts.map((part) => (part.type === "text" ? part.text : part.type)).join("")])).toEqual([
            ["user", "u1"],
            ["assistant", "a1"],
            ["user", "u2"],
            ["system", "lookup finished\n1284 variants"],
            ["assistant", "a2"],
        ]);
        expect(chat[0]?.author).toBe("ann");
        expect(chat[2]).toMatchObject({ id: "m2", author: "bob" });
        expect(chat[3]).toMatchObject({ id: "done:c1", notification: { kind: "call.done", itemId: "done:c1" } });
        expect(new Set(chat.map((message) => message.id)).size).toBe(chat.length);
    });
});

describe("the items of a turn in its writes", () => {
    const itemOf = (id: string) => ({
        id,
        threadId: "items-thread",
        kind: "call.done",
        source: `call:${id}`,
        wake: true,
        priority: 1,
        payload: { callId: id },
    });
    const statesOf = async (): Promise<string[][]> =>
        (
            await pool.query<{ item_id: string; state: string; stored: boolean }>(
                "SELECT item_id, state, stored_at IS NOT NULL AS stored FROM cortex_inbox_items ORDER BY seq",
            )
        ).rows.map((row) => [row.item_id, row.state, String(row.stored)]);

    it("stores no row for an item that a stop returned first, and a return keeps an item that a write stored", async () => {
        for (const id of ["kept", "late"]) (await putItem(pool, itemOf(id)))._unsafeUnwrap();
        (await takeItems(pool, "items-thread", { turnId: "turn-1", step: "opening" }))._unsafeUnwrap();
        // The turn stores the item `kept`. Then a stop returns the rest, and then a late write of the same turn holds `late`.
        const opening = group(withTurnStart(doneItem("kept"), "notification"), assistant("one"));
        (await history.writeTurn("items-thread", { opening, rounds: [], items: { turnId: "turn-1" } }))._unsafeUnwrap();
        (await returnUnstoredItems(pool, "items-thread", "turn-1"))._unsafeUnwrap();
        (
            await history.writeTurn("items-thread", { startSeq: 0, rounds: [group(doneItem("late"), assistant("two"))], items: { turnId: "turn-1" } })
        )._unsafeUnwrap();

        expect(await statesOf()).toEqual([
            ["kept", "taken", "true"],
            ["late", "new", "false"],
        ]);
        const stored = (await history.loadAll("items-thread"))._unsafeUnwrap().flat();
        expect(stored.flatMap((row) => inboxItemOf(row.message)?.id ?? [])).toEqual(["kept"]);
        expect(stored.map((row) => textOf(row.message))).toContain("two");
    });

    it("stores nothing for a turn whose opening message a stop returned before the first write", async () => {
        (await putItem(pool, { ...itemOf("opener"), kind: "user.message", source: "user" }))._unsafeUnwrap();
        (await takeItems(pool, "items-thread", { turnId: "turn-2", step: "opening" }))._unsafeUnwrap();
        (await returnUnstoredItems(pool, "items-thread", "turn-2"))._unsafeUnwrap();

        const written = (
            await history.writeTurn("items-thread", {
                opening: group(withTurnStart(user("the opening message"), "user"), assistant("late")),
                rounds: [],
                items: { turnId: "turn-2", openingItemId: "opener" },
            })
        )._unsafeUnwrap();

        expect(written).toEqual({ kind: "turn_gone" });
        expect((await history.loadAll("items-thread"))._unsafeUnwrap().flat()).toEqual([]);
        expect((await pool.query("SELECT 1 FROM cortex_thread_turns WHERE thread_id = 'items-thread'")).rowCount).toBe(0);
        expect(await statesOf()).toEqual([["opener", "new", "false"]]);
    });
});
