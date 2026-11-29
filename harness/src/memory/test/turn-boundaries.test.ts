/**
 * The turn boundaries of a stored thread with the turn-start mark: a turn that holds a later user message, a wake
 * turn, and a thread stored before the mark existed. The paging, the token window, and the retract read the same rule.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ModelMessage } from "ai";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { dropMarkerMessage, inboxItemMessage, inboxItemOf, isSyntheticUserMessage, turnStartOf, withTurnStart } from "../ai-sdk-message-storage.js";
import { storedMessagesToChat } from "../conversation-display-replay.js";
import { createConversationDisplayRecorder } from "../conversation-display-recorder.js";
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
    inboxItemMessage({ mark: { kind: "user.message", id, title: text }, text, synthetic: false, author });
const doneItem = (id: string): ModelMessage =>
    inboxItemMessage({
        mark: { kind: "call.done", id, title: "lookup finished", detail: "1284 variants" },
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

/** A thread from before the mark: three genuine user rows with no mark. */
async function seedOldThread(threadId: string): Promise<void> {
    for (const n of [1, 2, 3]) (await history.appendTurn(threadId, group(user(`u${n}`), assistant(`a${n}`))))._unsafeUnwrap();
}

describe("the turn boundaries with the turn-start mark", () => {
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

    it("keeps whole turns in the token window, with the later user message in its turn", async () => {
        await seedTwoUserRows("t-window");
        (
            await history.appendTurn("t-window", group(dropMarkerMessage({ kind: "drop", id: "d1", tokensBefore: 1_000, durationMs: 1, keptTurns: 2 })))
        )._unsafeUnwrap();

        const view = (await history.loadRecent("t-window"))._unsafeUnwrap();
        expect(view.map(textOf)).toEqual(["u1", "a1", "u2", "a2", "u3", "a3"]);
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

    it("keeps the boundaries of a thread stored before the mark", async () => {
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
        const second = [laterMessage("m2", "u2", "bob"), doneItem("done:c1"), assistant("a2")];
        (
            await history.writeTurn("t-rows", {
                opening,
                rounds: [
                    { modelMessages: first, displayMessages: recorder.takeRound(first) },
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
