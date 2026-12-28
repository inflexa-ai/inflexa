/**
 * The migration that gives a chat to a person who wrote in it (`20261228110000_give_a_chat_to_a_person_who_wrote_in_it`),
 * run on the schema of the release before it, with messages that the thread history wrote.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Kysely, PostgresDialect } from "kysely";
import type { Pool } from "pg";

import type { OwnDatabase } from "../../__tests__/setup/own-database.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { LogFields } from "../../lib/logger.js";
import { presentFirst } from "../../lib/present.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { conversationRecordTurn, createThreadHistory } from "../../memory/thread-history.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { initCortexState } from "../init.js";
import { cortexMigrations } from "../migrations/index.js";
import { readThreadMandate, setThreadMandate, type ThreadMandate } from "../thread-mandate.js";
import { databaseAt, migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261228100000_keep_the_models_of_a_step";
const MIGRATION = "20261228110000_give_a_chat_to_a_person_who_wrote_in_it";
const OWNER_MIGRATION = "20261209120000_give_each_thread_an_owner";
const DAY_MS = 86_400_000;

let database: OwnDatabase;
let pool: Pool;
let beforeCutoff: Date;
let cutoff: Date;
let afterCutoff: Date;

beforeEach(async () => {
    database = await databaseAt(PREVIOUS);
    pool = database.pool;
    const { rows } = await pool.query<{ timestamp: string }>("SELECT timestamp FROM cortex_migration WHERE name = $1", [OWNER_MIGRATION]);
    cutoff = new Date(presentFirst(rows, "the owner migration record").timestamp);
    beforeCutoff = new Date(cutoff.getTime() - DAY_MS);
    afterCutoff = new Date(cutoff.getTime() + DAY_MS);
});

afterEach(async () => {
    await database.drop();
});

async function thread(threadId: string, userId: string, parent?: string): Promise<void> {
    const lineage = parent === undefined ? {} : { parentThreadId: parent, parentSeq: 0 };
    (await createThreadStore(pool).createThread({ threadId, analysisId: "a1", userId, ...lineage }))._unsafeUnwrap();
}

/** One user message of a turn. With no author, it is a turn whose host named no sender. */
async function say(threadId: string, author?: string, at = beforeCutoff): Promise<void> {
    const sender = author === undefined ? {} : { author };
    (
        await createThreadHistory(pool).appendTurn(threadId, { modelMessages: [{ role: "user", content: "hello" }], displayMessages: [], ...sender })
    )._unsafeUnwrap();
    await pool.query("UPDATE messages SET created_at = $2 WHERE thread_id = $1 AND seq = (SELECT max(seq) FROM messages WHERE thread_id = $1)", [threadId, at]);
}

/** A record of the host, which no person sent. */
async function record(threadId: string): Promise<void> {
    (await createThreadHistory(pool).appendTurn(threadId, conversationRecordTurn("a run ended")))._unsafeUnwrap();
}

async function owners(): Promise<Record<string, string>> {
    const { rows } = await pool.query<{ thread_id: string; user_id: string }>("SELECT thread_id, user_id FROM cortex_analysis_threads");
    return Object.fromEntries(rows.map((row) => [row.thread_id, row.user_id]));
}

describe("the migration that gives a chat to a person who wrote in it", () => {
    it("gives a chat whose owner wrote nothing to the author of its first message with an author", async () => {
        await thread("chat", "colleague");
        await record("chat");
        await say("chat", "u1");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ chat: "u1" });
    });

    it("gives a chat whose owner wrote only after the cutoff to its first author", async () => {
        await thread("chat", "u2");
        await say("chat", "u1");
        await say("chat", "u2", afterCutoff);

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ chat: "u1" });
    });

    it.each(["u2", "u3"])("gives the chat to the earlier author when %s wrote after the cutoff at a lower seq", async (author) => {
        await thread("chat", "u2");
        await say("chat", author, afterCutoff);
        await say("chat", "u1");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ chat: "u1" });
    });

    it("keeps a chat whose owner wrote before the cutoff, also as the second author", async () => {
        await thread("alone", "u1");
        await say("alone", "u1");
        await thread("second", "u2");
        await say("second", "u1");
        await say("second", "u2");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ alone: "u1", second: "u2" });
    });

    it("gives a chat of two authors, neither of them the owner, to the first", async () => {
        await thread("chat", "colleague");
        await say("chat", "u1");
        await say("chat", "u2");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ chat: "u1" });
    });

    it("keeps newer chats with two authors, even when neither is the owner", async () => {
        await thread("second", "u2");
        await say("second", "u1", afterCutoff);
        await say("second", "u2", afterCutoff);
        await thread("neither", "u3");
        await say("neither", "u1", afterCutoff);
        await say("neither", "u2", afterCutoff);

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ second: "u2", neither: "u3" });
    });

    it("excludes messages at the cutoff from each side of the owner check", async () => {
        await thread("owner-at-cutoff", "u2");
        await say("owner-at-cutoff", "u1");
        await say("owner-at-cutoff", "u2", cutoff);
        await thread("other-at-cutoff", "u2");
        await say("other-at-cutoff", "u1", cutoff);

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ "owner-at-cutoff": "u1", "other-at-cutoff": "u2" });
    });

    it("counts all messages when the owner migration has no record", async () => {
        await thread("wrong", "u2");
        await say("wrong", "u1", afterCutoff);
        await thread("right", "u2");
        await say("right", "u1");
        await say("right", "u2", afterCutoff);
        await pool.query("DELETE FROM cortex_migration WHERE name = $1", [OWNER_MIGRATION]);

        const repair = cortexMigrations(createNoopLogger())[MIGRATION];
        if (repair === undefined) throw new Error("the repair migration is missing");
        const db = new Kysely<unknown>({
            dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
        });
        try {
            await db.transaction().execute((tx) => repair.up(tx));
        } finally {
            await db.destroy();
        }

        expect(await owners()).toStrictEqual({ wrong: "u1", right: "u2" });
    });

    it("keeps a chat that holds no author", async () => {
        await thread("empty", "colleague");
        await thread("unnamed", "colleague");
        await say("unnamed");
        await record("unnamed");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ empty: "colleague", unnamed: "colleague" });
    });

    it("gives the child and the grandchild of a repaired chat its owner", async () => {
        await thread("chat", "colleague");
        await say("chat", "u1");
        await thread("child", "colleague", "chat");
        await record("child");
        await thread("grandchild", "colleague", "child");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ chat: "u1", child: "u1", grandchild: "u1" });
    });

    it("repairs a child made after the cutoff when no person wrote in it", async () => {
        await thread("chat", "colleague");
        await say("chat", "u1");
        await thread("child", "colleague", "chat");
        await pool.query("UPDATE cortex_analysis_threads SET created_at = $1 WHERE thread_id = 'child'", [afterCutoff]);
        await record("child");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ chat: "u1", child: "u1" });
    });

    it("judges a child with its own authors by those authors only", async () => {
        await thread("chat", "colleague");
        await say("chat", "u1");
        await thread("right", "colleague", "chat");
        await say("right", "colleague");
        await thread("below-right", "colleague", "right");
        await thread("wrong", "colleague", "chat");
        await say("wrong", "u2");
        await thread("below-wrong", "colleague", "wrong");
        await thread("later", "colleague", "chat");
        await say("later", "colleague", afterCutoff);

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({
            chat: "u1",
            right: "colleague",
            "below-right": "colleague",
            wrong: "u2",
            "below-wrong": "u2",
            later: "colleague",
        });
    });

    it("keeps the child of a chat that was right", async () => {
        await thread("chat", "u1");
        await say("chat", "u1");
        await thread("child", "colleague", "chat");

        await migrateTo(pool, MIGRATION);

        expect(await owners()).toStrictEqual({ chat: "u1", child: "colleague" });
    });

    it("writes no row on a second run", async () => {
        await thread("chat", "colleague");
        await say("chat", "u1");
        await say("chat", "colleague", afterCutoff);
        await thread("child", "colleague", "chat");
        await migrateTo(pool, MIGRATION);
        const rows = async (): Promise<unknown[]> =>
            (
                await pool.query<Record<string, unknown>>(
                    "SELECT thread_id, user_id, updated_at, xmin::text AS version FROM cortex_analysis_threads ORDER BY thread_id",
                )
            ).rows;
        const first = await rows();

        await pool.query("DELETE FROM cortex_migration WHERE name = $1", [MIGRATION]);
        await migrateTo(pool, MIGRATION);

        expect(await rows()).toStrictEqual(first);
    });

    it("clears every mandate column of a repaired chat and its child and keeps the mandate of a right chat", async () => {
        await thread("chat", "u2");
        await say("chat", "u1");
        await thread("child", "u2", "chat");
        await thread("right", "u2");
        await say("right", "u2");
        const mandate: ThreadMandate = { mandateId: "m1", expiresAt: afterCutoff, orgId: "o1", subject: "u2" };
        unwrapOrThrow(await setThreadMandate(pool, "chat", mandate));
        unwrapOrThrow(await setThreadMandate(pool, "child", mandate));
        unwrapOrThrow(await setThreadMandate(pool, "right", mandate));

        await migrateTo(pool, MIGRATION);

        expect(unwrapOrThrow(await readThreadMandate(pool, "chat"))).toBeNull();
        expect(unwrapOrThrow(await readThreadMandate(pool, "child"))).toBeNull();
        expect(unwrapOrThrow(await readThreadMandate(pool, "right"))).toStrictEqual(mandate);
        const { rows } = await pool.query<{ thread_id: string; mandate_values: number }>(
            `SELECT thread_id, num_nonnulls(thread_mandate_id, thread_mandate_expires_at, thread_mandate_org_id, thread_mandate_subject) AS mandate_values
             FROM cortex_analysis_threads WHERE thread_id IN ('chat', 'child') ORDER BY thread_id`,
        );
        expect(rows).toStrictEqual([
            { thread_id: "chat", mandate_values: 0 },
            { thread_id: "child", mandate_values: 0 },
        ]);
    });

    it("matches the read-only count and owner details to the repair", async () => {
        await thread("two-authors", "colleague");
        await say("two-authors", "u1");
        await say("two-authors", "u2");
        await thread("child", "colleague", "two-authors");
        await thread("child-with-the-new-owner", "u1", "two-authors");
        await thread("grandchild", "colleague", "child-with-the-new-owner");
        await thread("owner-wrote-later", "colleague");
        await say("owner-wrote-later", "u3");
        await say("owner-wrote-later", "u1", new Date(beforeCutoff.getTime() - DAY_MS));
        await say("owner-wrote-later", "colleague", afterCutoff);
        await say("owner-wrote-later", "colleague", new Date(afterCutoff.getTime() + DAY_MS));
        await thread("owner-at-cutoff", "u3");
        await record("owner-at-cutoff");
        await say("owner-at-cutoff", "u2", afterCutoff);
        await say("owner-at-cutoff", "u1");
        await say("owner-at-cutoff", "u3", cutoff);
        await thread("right", "u1");
        await say("right", "u1");
        await thread("unnamed", "colleague");
        await say("unnamed");

        const countQuery = await Bun.file(new URL("./__fixtures__/count-owner.sql", import.meta.url)).text();
        const detailsQuery = await Bun.file(new URL("./__fixtures__/owner-wrote-later.sql", import.meta.url)).text();
        const before = await owners();
        const client = await pool.connect();
        let rows: Record<string, number>[];
        let details: Record<string, string | Date>[];
        try {
            await client.query("BEGIN READ ONLY");
            ({ rows } = await client.query<Record<string, number>>(countQuery));
            ({ rows: details } = await client.query<Record<string, string | Date>>(detailsQuery));
        } finally {
            await client.query("ROLLBACK").finally(() => client.release());
        }
        expect(await owners()).toStrictEqual(before);
        expect(details).toStrictEqual([
            {
                thread_id: "owner-at-cutoff",
                owner_now: "u3",
                owner_after: "u1",
                owner_now_first_message_at: cutoff,
                owner_after_first_message_at: beforeCutoff,
                old_migration_at: cutoff,
            },
            {
                thread_id: "owner-wrote-later",
                owner_now: "colleague",
                owner_after: "u3",
                owner_now_first_message_at: afterCutoff,
                owner_after_first_message_at: beforeCutoff,
                old_migration_at: cutoff,
            },
        ]);
        expect(presentFirst(rows, "the owner counts").owner_wrote_later).toBe(details.length);
        const log: { message: string; fields?: LogFields }[] = [];

        await initCortexState(pool, {
            ...createNoopLogger(),
            named() {
                return this;
            },
            info(message, fields) {
                if (message !== "migration applied") log.push({ message, fields });
            },
        });

        const after = await owners();
        const changed = Object.keys(after).filter((id) => after[id] !== before[id]);
        expect(changed.sort()).toStrictEqual(["child", "grandchild", "owner-at-cutoff", "owner-wrote-later", "two-authors"]);
        expect(after).toMatchObject({ "owner-at-cutoff": "u1", "owner-wrote-later": "u3" });
        const counts = { owner_never_wrote: 1, owner_wrote_later: 2, children_that_follow: 2 };
        expect(rows).toStrictEqual([{ threads: 8, ...counts }]);
        expect(log).toStrictEqual([{ message: "chat owners repaired", fields: counts }]);
    });
});
