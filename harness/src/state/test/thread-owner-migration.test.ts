import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Kysely, PostgresDialect } from "kysely";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { giveEachThreadAnOwner } from "../migrations/20261209120000_give_each_thread_an_owner.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("thread-owner-migration"));
    // The state of a database before the migration: the owner column takes no value, and a profile names its person.
    await pool.query("ALTER TABLE cortex_analysis_state ADD COLUMN data_profile_user_id TEXT");
    await pool.query("ALTER TABLE cortex_analysis_threads ALTER COLUMN user_id DROP NOT NULL");
});

afterEach(async () => {
    await drop();
});

async function thread(threadId: string, parent: string | null = null, activeTurnUser: string | null = null): Promise<void> {
    await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, parent_thread_id, active_turn_user_id) VALUES ($1, 'a1', $2, $3)", [
        threadId,
        parent,
        activeTurnUser,
    ]);
}

/** One user message of a turn, written as the harness writes it. */
async function say(threadId: string, author: string): Promise<void> {
    (
        await createThreadHistory(pool).appendTurn(threadId, { modelMessages: [{ role: "user", content: "hello" }], displayMessages: [], author })
    )._unsafeUnwrap();
}

async function ownerOf(threadId: string): Promise<string | null | undefined> {
    const { rows } = await pool.query<{ user_id: string | null }>("SELECT user_id FROM cortex_analysis_threads WHERE thread_id = $1", [threadId]);
    return rows[0]?.user_id;
}

describe("the migration that gives each thread an owner", () => {
    it("takes the author of the first message with an author, then the owner of the parent, then the person of the active turn", async () => {
        await thread("chat");
        await say("chat", "u-first");
        await say("chat", "u-later");
        await pool.query(
            `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at, user_id)
             VALUES ('r1', 'a1', 'execute-analysis', 'completed', now()::text, 'u-colleague')`,
        );
        await thread("report", "chat");
        await thread("child-of-report", "report");
        await thread("busy", null, "u-busy");

        const db = new Kysely<unknown>({
            dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
        });
        try {
            await giveEachThreadAnOwner().up(db);
        } finally {
            await db.destroy();
        }

        expect(await ownerOf("chat")).toBe("u-first");
        expect(await ownerOf("report")).toBe("u-first");
        expect(await ownerOf("child-of-report")).toBe("u-first");
        expect(await ownerOf("busy")).toBe("u-busy");
        await expect(pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id) VALUES ('new', 'a1')")).rejects.toThrow("user_id");
    });

    it("stops with the id of each thread that no source names, and leaves the column nullable", async () => {
        await thread("orphan");

        const db = new Kysely<unknown>({
            dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
        });
        try {
            await expect(giveEachThreadAnOwner().up(db)).rejects.toThrow("1 threads have no source that names an owner: orphan.");
        } finally {
            await db.destroy();
        }

        expect(await ownerOf("orphan")).toBeNull();
    });
    it("gives the owner of the host to each thread that no source names, and makes the owner required", async () => {
        await thread("orphan");
        await thread("child-of-orphan", "orphan");

        const db = new Kysely<unknown>({
            dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
        });
        try {
            await giveEachThreadAnOwner("local").up(db);
        } finally {
            await db.destroy();
        }

        expect(await ownerOf("orphan")).toBe("local");
        expect(await ownerOf("child-of-orphan")).toBe("local");
        await expect(pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id) VALUES ('new', 'a1')")).rejects.toThrow("user_id");
    });
});
