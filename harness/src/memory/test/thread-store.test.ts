import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sleep } from "../../lib/async-utils.js";
import type { Pool } from "pg";

import { createReportSessionRuntime } from "../../app/report-session-runtime.js";
import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { createThreadStore, type ThreadStore, type ThreadType } from "../thread-store.js";
import { conversationRecordTurn, createThreadHistory } from "../thread-history.js";
import { archiveThreadRow } from "../__fixtures__/archive-thread.js";
import { tryQuery } from "../../lib/db-result.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { createReportSessionStateStore } from "../../state/report-session-state.js";
import { createReportVersionStore } from "../../state/report-versions.js";
import { countOf, makeNotes, notesOf, REFUSED, refuseCommits, writeNote, writeNoteAndFail } from "../../state/test/__fixtures__/act-notes.js";
import { citedSnapshot, validDocument, validDraftDocument } from "../../state/test/__fixtures__/report-docs.js";
import type { ReportView } from "../../contracts/report-view.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";

const emptyView: ReportView = { version: 1, document: validDocument, values: {}, citations: {}, sources: [], markers: {} };

const ANALYSIS_A = "analysis-a";
const ANALYSIS_B = "analysis-b";

/**
 * A local mirror of the store's closed type set, which the store keeps private.
 * The conditional below is what keeps the mirror honest: a member added to
 * `ThreadType` and not listed here resolves the alias to `never`, and the
 * declaration under it stops compiling — so "every type round-trips" cannot
 * quietly come to mean "every type this file happens to remember".
 */
const THREAD_TYPES = ["conversation", "report", "planner", "analogy", "run", "step"] as const satisfies readonly ThreadType[];
type _AllThreadTypesCovered = ThreadType extends (typeof THREAD_TYPES)[number] ? true : never;
const _allThreadTypesCovered: _AllThreadTypesCovered = true;

let pool: Pool;
let drop: () => Promise<void>;
let store: ThreadStore;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("thread-store"));
    store = createThreadStore(pool);
});

afterEach(async () => {
    await drop();
});

// --- storage probes ---------------------------------------------------------
// These read the raw rows, past the filters of the store's own reads.

async function threadRowCount(threadId: string): Promise<number> {
    const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_analysis_threads WHERE thread_id = $1", [threadId]);
    return Number(presentAt(rows, 0).count);
}

/**
 * The type and parent edge straight off the row, or `null` for an absent one.
 * Read raw because the store's own projection sits between a caller and these
 * three columns: a value the insert never wrote and a value `toThread` invented
 * are indistinguishable through `getThread`. `parent_seq` stays text here for
 * the reason the store projects it that way — it is a bigint, and the driver's
 * number parsing is not what this assertion is about.
 */
async function readRow(threadId: string): Promise<{ threadType: string; parentThreadId: string | null; parentSeq: string | null } | null> {
    const { rows } = await pool.query<{ thread_type: string; parent_thread_id: string | null; parent_seq: string | null }>(
        "SELECT thread_type, parent_thread_id, parent_seq::text AS parent_seq FROM cortex_analysis_threads WHERE thread_id = $1",
        [threadId],
    );
    const row = rows[0];
    return row ? { threadType: row.thread_type, parentThreadId: row.parent_thread_id, parentSeq: row.parent_seq } : null;
}

async function storedThread(threadId: string) {
    const stored = (await store.getThread(threadId))._unsafeUnwrap();
    if (stored === null) throw new Error(`the thread "${threadId}" is absent`);
    return stored;
}

/**
 * A thread's timestamps, read twice over for two different jobs. The text
 * copies detect a write at all — the driver parses `timestamptz` at millisecond
 * resolution, so a stamp rewritten within the same tick reads back as the value
 * it replaced. The `Date` copy of `updated_at` is what the store's own parsed
 * `updatedAt` can be compared against, both truncated from the same underlying
 * value.
 */
async function readStamps(threadId: string): Promise<{ createdAt: string; updatedAt: string; updatedAtDate: Date; deletedAt: string | null }> {
    const { rows } = await pool.query<{ created_at: string; updated_at: string; updated_at_date: Date; deleted_at: string | null }>(
        `SELECT created_at::text AS created_at, updated_at::text AS updated_at, updated_at AS updated_at_date, deleted_at::text AS deleted_at
     FROM cortex_analysis_threads WHERE thread_id = $1`,
        [threadId],
    );
    const row = presentAt(rows, 0);
    return { createdAt: row.created_at, updatedAt: row.updated_at, updatedAtDate: row.updated_at_date, deletedAt: row.deleted_at };
}

describe("createThread + getThread", () => {
    it("round-trips a thread by id (2.1)", async () => {
        const { thread: created } = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Run PCA" }))._unsafeUnwrap();
        expect(created.threadId).toBe("t1");
        expect(created.analysisId).toBe(ANALYSIS_A);
        expect(created.title).toBe("Run PCA");

        const read = (await store.getThread("t1"))._unsafeUnwrap();
        expect(read).not.toBeNull();
        expect(read?.analysisId).toBe(ANALYSIS_A);
        expect(read?.title).toBe("Run PCA");
        expect(read?.createdAt).toBeInstanceOf(Date);
        expect(read?.updatedAt).toBeInstanceOf(Date);
    });

    it("returns null for an absent thread", async () => {
        expect((await store.getThread("missing"))._unsafeUnwrap()).toBeNull();
    });

    it("is idempotent on thread_id and preserves created_at (2.2)", async () => {
        const { thread: first } = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Original" }))._unsafeUnwrap();

        const { thread: second } = (
            await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Different title" })
        )._unsafeUnwrap();

        // No duplicate, no overwrite — original row preserved.
        expect(second.title).toBe("Original");
        expect(second.createdAt.getTime()).toBe(first.createdAt.getTime());

        const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_analysis_threads WHERE thread_id = $1", ["t1"]);
        expect(Number(presentAt(rows, 0).count)).toBe(1);
    });
});

describe("createThread says which call wrote the row", () => {
    it.each([
        ["with no first turn", undefined],
        ["with a first turn", conversationRecordTurn("The brief.")],
    ])("gives created to one of two makes at the same time, %s", async (_name, firstTurn) => {
        const input = { threadId: "t-race", analysisId: ANALYSIS_A, userId: "u1", firstTurn };

        const made = await Promise.all([0, 1].map(async () => (await store.createThread(input))._unsafeUnwrap()));

        expect(made.map(({ thread }) => thread.threadId)).toEqual(["t-race", "t-race"]);
        expect(made.filter(({ created }) => created)).toHaveLength(1);
    });
});

describe.each([
    ["with no first turn", undefined, 0],
    ["with a first turn", conversationRecordTurn("The brief."), 1],
])("a function that a create runs in its transaction, %s", (_name, firstTurn, messages) => {
    const input = { threadId: "t-also", analysisId: ANALYSIS_A, userId: "u1", type: "report", firstTurn };

    beforeEach(async () => {
        await makeNotes(pool);
    });

    it("gets the written thread after its first turn, and commits with it", async () => {
        const { thread, created } = (
            await store.createThread({
                ...input,
                also: (client, made) =>
                    tryQuery("test.messages", async () => {
                        const { rows } = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM messages WHERE thread_id = $1", [
                            made.threadId,
                        ]);
                        expect(presentAt(rows, 0).count).toBe(messages);
                        // Another connection sees no row yet, thus the create has not committed.
                        expect(await countOf(pool, "cortex_analysis_threads")).toBe(0);
                    }).andThen(() => writeNote(client, `${made.threadId} of ${made.userId} at ${made.createdAt.toISOString()}`)),
            })
        )._unsafeUnwrap();

        expect(created).toBe(true);
        expect(await notesOf(pool)).toEqual([`t-also of u1 at ${thread.createdAt.toISOString()}`]);
        expect(await countOf(pool, "messages")).toBe(messages);
    });

    it("rolls the create back when it fails, and the create gives its error", async () => {
        const made = await store.createThread({ ...input, also: (client) => writeNoteAndFail(client, "made") });

        expect(made._unsafeUnwrapErr()).toBe(REFUSED);
        for (const table of ["cortex_analysis_threads", "messages", "notes"]) expect(await countOf(pool, table)).toBe(0);
    });

    it("leaves nothing when the create fails after it", async () => {
        await refuseCommits(pool, "cortex_analysis_threads");
        let ran = 0;
        const made = await store.createThread({
            ...input,
            also: (client) => {
                ran += 1;
                return writeNote(client, "made");
            },
        });

        expect(made._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", op: "thread-store.createThread:commit" });
        expect(ran).toBe(1);
        for (const table of ["cortex_analysis_threads", "messages", "notes"]) expect(await countOf(pool, table)).toBe(0);
    });

    it("runs only in the create that wrote the row, also for two creates at the same time", async () => {
        const create = async (note: string) => (await store.createThread({ ...input, also: (client) => writeNote(client, note) }))._unsafeUnwrap();

        const made = await Promise.all([create("one of two"), create("one of two")]);
        const later = await create("later");

        expect(made.filter(({ created }) => created)).toHaveLength(1);
        expect(later.created).toBe(false);
        expect(await notesOf(pool)).toEqual(["one of two"]);
        expect(await countOf(pool, "messages")).toBe(messages);
    });
});

describe("the person of a thread", () => {
    it("gives the user of the make on the created row and on a later read", async () => {
        const { thread: created } = (await store.createThread({ threadId: "t-u1", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();

        expect(created.userId).toBe("u1");
        expect((await store.getThread("t-u1"))._unsafeUnwrap()?.userId).toBe("u1");
    });

    it("keeps the first person when a second make names the same thread with another user", async () => {
        (await store.createThread({ threadId: "t-keep", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();

        const { thread: second } = (await store.createThread({ threadId: "t-keep", analysisId: ANALYSIS_A, userId: "u2" }))._unsafeUnwrap();

        expect(second.userId).toBe("u1");
        const { rows } = await pool.query<{ user_id: string | null }>("SELECT user_id FROM cortex_analysis_threads WHERE thread_id = 't-keep'");
        expect(rows).toEqual([{ user_id: "u1" }]);
    });
});

describe("updateTitle", () => {
    it("changes only the title and bumps updated_at (2.2)", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Old" }))._unsafeUnwrap();
        const before = await readStamps("t1");
        expect(before.deletedAt).toBeNull();

        const updated = (await store.updateTitle("t1", "New title"))._unsafeUnwrap();
        expect(updated).not.toBeNull();
        expect(updated?.title).toBe("New title");
        expect(updated?.analysisId).toBe(ANALYSIS_A);

        const read = (await store.getThread("t1"))._unsafeUnwrap();
        expect(read?.title).toBe("New title");

        // Read the row raw so the claim covers every column, not just the two the
        // store projects: the activity clock has to have moved, and nothing else
        // the row holds may have been rewritten alongside the title.
        const after = await readStamps("t1");
        expect(after.updatedAt).not.toBe(before.updatedAt);
        expect(after.createdAt).toBe(before.createdAt);
        expect(after.deletedAt).toBeNull();
        // The returned row is the post-update row, not the one that was read to
        // find it — its stamp is the one now on disk.
        expect(updated?.updatedAt.getTime()).toBe(after.updatedAtDate.getTime());
    });

    it("leaves a stamp fresher than its own clock unmoved while still renaming", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Old" }))._unsafeUnwrap();
        // Put the row's activity clock an hour past anything this statement can
        // read, standing in for the fresher stamp a turn append leaves behind when
        // it commits between this rename's start and its write. A bump that
        // assigns the current time rewinds the row by that hour.
        await pool.query("UPDATE cortex_analysis_threads SET updated_at = NOW() + interval '1 hour' WHERE thread_id = $1", ["t1"]);
        const before = await readStamps("t1");

        const updated = (await store.updateTitle("t1", "Renamed"))._unsafeUnwrap();

        // The rename lands...
        expect(updated).not.toBeNull();
        expect(updated?.title).toBe("Renamed");
        expect((await storedThread("t1")).title).toBe("Renamed");
        // ...and the fresher stamp survives it, byte-identical on disk and in the
        // row the call hands back.
        const after = await readStamps("t1");
        expect(after.updatedAt).toBe(before.updatedAt);
        expect(updated?.updatedAt.getTime()).toBe(before.updatedAtDate.getTime());
    });

    it("is a no-op on a missing or archived thread", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Report 1" }))._unsafeUnwrap();
        await archiveThreadRow(pool, "t1");

        expect((await store.updateTitle("missing", "x"))._unsafeUnwrap()).toBeNull();
        expect((await store.updateTitle("t1", "x"))._unsafeUnwrap()).toBeNull();
        const { rows } = await pool.query<{ title: string | null }>("SELECT title FROM cortex_analysis_threads WHERE thread_id = $1", ["t1"]);
        expect(presentAt(rows, 0).title).toBe("Report 1");
    });
});

describe("setAutoTitle", () => {
    it("sets the title, and a later automatic title replaces it", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Report 1" }))._unsafeUnwrap();

        expect((await store.setAutoTitle("t1", "Working title"))._unsafeUnwrap()?.title).toBe("Working title");
        expect((await store.setAutoTitle("t1", "Findings"))._unsafeUnwrap()?.title).toBe("Findings");
    });

    it("changes nothing after a person renames the thread", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Report 1" }))._unsafeUnwrap();
        (await store.updateTitle("t1", "QC summary"))._unsafeUnwrap();

        expect((await store.setAutoTitle("t1", "Findings"))._unsafeUnwrap()).toBeNull();
        expect((await storedThread("t1")).title).toBe("QC summary");
    });

    it("is a no-op on a missing or archived thread", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Report 1" }))._unsafeUnwrap();
        await archiveThreadRow(pool, "t1");

        expect((await store.setAutoTitle("missing", "Findings"))._unsafeUnwrap()).toBeNull();
        expect((await store.setAutoTitle("t1", "Findings"))._unsafeUnwrap()).toBeNull();
    });
});

describe("setModel", () => {
    it("starts a thread on the model of the host", async () => {
        const { thread: created } = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A }))._unsafeUnwrap();

        expect(created.model).toBeNull();
    });

    it("sets the model and leaves the activity clock", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        const before = await readStamps("t1");

        expect((await store.setModel("t1", "claude-opus-5"))._unsafeUnwrap()?.model).toBe("claude-opus-5");

        expect((await store.getThread("t1"))._unsafeUnwrap()?.model).toBe("claude-opus-5");
        expect((await readStamps("t1")).updatedAt).toBe(before.updatedAt);
    });

    it("clears the model with null", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        (await store.setModel("t1", "claude-opus-5"))._unsafeUnwrap();

        (await store.setModel("t1", null))._unsafeUnwrap();

        expect((await store.getThread("t1"))._unsafeUnwrap()?.model).toBeNull();
    });

    it("changes no missing or archived thread", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        await archiveThreadRow(pool, "t1");

        expect((await store.setModel("missing", "claude-opus-5"))._unsafeUnwrap()).toBeNull();
        expect((await store.setModel("t1", "claude-opus-5"))._unsafeUnwrap()).toBeNull();
        const { rows } = await pool.query<{ model: string | null }>("SELECT model FROM cortex_analysis_threads WHERE thread_id = $1", ["t1"]);
        expect(presentAt(rows, 0).model).toBeNull();
    });
});

describe("listThreads", () => {
    it("is scoped to one analysis, newest-updated first (2.3)", async () => {
        (await store.createThread({ userId: "u-1", threadId: "a1", analysisId: ANALYSIS_A, title: "A1" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "a2", analysisId: ANALYSIS_A, title: "A2" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "b1", analysisId: ANALYSIS_B, title: "B1" }))._unsafeUnwrap();

        // Touch a1 last so it sorts first.
        (await store.updateTitle("a1", "A1 updated"))._unsafeUnwrap();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        expect(page.total).toBe(2);
        expect(page.threads.map((t) => t.threadId)).toEqual(["a1", "a2"]);
        // No analysis B thread leaks in.
        expect(page.threads.every((t) => t.analysisId === ANALYSIS_A)).toBe(true);
    });

    it("reorders on an appended turn, listing the freshly-active thread first", async () => {
        const history = createThreadHistory(pool);
        (await store.createThread({ userId: "u-1", threadId: "a1", analysisId: ANALYSIS_A, title: "A1" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "a2", analysisId: ANALYSIS_A, title: "A2" }))._unsafeUnwrap();

        // Creation order puts a2 on top; only activity on a1 can flip that.
        const before = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        expect(before.threads.map((t) => t.threadId)).toEqual(["a2", "a1"]);

        (
            await history.appendTurn("a1", {
                modelMessages: [
                    { role: "user", content: [{ type: "text", text: "hi" }] },
                    { role: "assistant", content: [{ type: "text", text: "hello" }] },
                ],
                displayMessages: [],
            })
        )._unsafeUnwrap();

        const after = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        expect(after.threads.map((t) => t.threadId)).toEqual(["a1", "a2"]);
    });

    it("paginates with total and hasMore (2.3)", async () => {
        for (let i = 0; i < 5; i++) {
            (await store.createThread({ userId: "u-1", threadId: `t${i}`, analysisId: ANALYSIS_A, title: `T${i}` }))._unsafeUnwrap();
        }

        const first = (await store.listThreads({ analysisId: ANALYSIS_A, page: 0, perPage: 2 }))._unsafeUnwrap();
        expect(first.total).toBe(5);
        expect(first.threads).toHaveLength(2);
        expect(first.hasMore).toBe(true);

        const last = (await store.listThreads({ analysisId: ANALYSIS_A, page: 2, perPage: 2 }))._unsafeUnwrap();
        expect(last.threads).toHaveLength(1);
        expect(last.hasMore).toBe(false);
    });
});

describe("listThreads narrowed to one person", () => {
    it("narrows the count and the page to the threads of the person", async () => {
        (await store.createThread({ threadId: "own-1", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "own-2", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "other", analysisId: ANALYSIS_A, userId: "u2" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "nobody", analysisId: ANALYSIS_A }))._unsafeUnwrap();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        const unfiltered = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();

        expect(page.threads.map((t) => t.threadId).sort()).toEqual(["own-1", "own-2"]);
        expect(page.total).toBe(2);
        expect(page.hasMore).toBe(false);
        expect(unfiltered.total).toBe(4);
    });

    it("pages inside the narrowed set", async () => {
        for (let i = 0; i < 3; i++) (await store.createThread({ threadId: `mine-${i}`, analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "theirs", analysisId: ANALYSIS_A, userId: "u2" }))._unsafeUnwrap();

        const first = (await store.listThreads({ analysisId: ANALYSIS_A, userId: "u1", perPage: 2 }))._unsafeUnwrap();

        expect(first.threads).toHaveLength(2);
        expect(first.total).toBe(3);
        expect(first.hasMore).toBe(true);
    });
});

describe("listRecentThreads", () => {
    async function seedAt(threadId: string, analysisId: string, updatedAt: string, type: ThreadType = "conversation", userId = "u-1"): Promise<void> {
        (await store.createThread({ threadId, analysisId, title: threadId, type, userId }))._unsafeUnwrap();
        await pool.query("UPDATE cortex_analysis_threads SET updated_at = $2 WHERE thread_id = $1", [threadId, updatedAt]);
    }

    it("has a partial index on the update time of the live rows after the migrations", async () => {
        const { rows } = await pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_cortex_analysis_threads_recent'",
        );
        expect(rows).toHaveLength(1);
        expect(presentAt(rows, 0).indexdef).toContain("(updated_at DESC, thread_id)");
        expect(presentAt(rows, 0).indexdef).toContain("WHERE (deleted_at IS NULL)");
    });

    it("gives the threads of two analyses in update order, with the fields of a listed thread", async () => {
        await seedAt("a-early", ANALYSIS_A, "2026-10-01T10:00:00.000Z");
        await seedAt("a-late", ANALYSIS_A, "2026-10-01T12:00:00.000Z");
        await seedAt("b-mid", ANALYSIS_B, "2026-10-01T11:00:00.000Z");

        const threads = (await store.listRecentThreads({ limit: 2 }))._unsafeUnwrap();

        expect(threads.map((t) => t.threadId)).toEqual(["a-late", "b-mid"]);
        const listed = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap().threads.find((t) => t.threadId === "a-late");
        if (listed === undefined) throw new Error("the listed thread is absent");
        // Only the listing of one analysis reads the page state of a report.
        const { reportPage, ...fields } = listed;
        expect(reportPage).toBeNull();
        expect(threads[0]).toEqual(fields);
    });

    it("breaks a tie of the update time with the thread id, ascending", async () => {
        await seedAt("tie-b", ANALYSIS_A, "2026-10-01T10:00:00.000Z");
        await seedAt("tie-a", ANALYSIS_B, "2026-10-01T10:00:00.000Z");

        const threads = (await store.listRecentThreads({ limit: 10 }))._unsafeUnwrap();

        expect(threads.map((t) => t.threadId)).toEqual(["tie-a", "tie-b"]);
    });

    it("narrows to one type, and an omitted type narrows nothing", async () => {
        await seedAt("conv", ANALYSIS_A, "2026-10-01T10:00:00.000Z");
        await seedAt("report", ANALYSIS_A, "2026-10-01T12:00:00.000Z", "report");

        const conversations = (await store.listRecentThreads({ limit: 10, type: "conversation" }))._unsafeUnwrap();
        const all = (await store.listRecentThreads({ limit: 10 }))._unsafeUnwrap();

        expect(conversations.map((t) => t.threadId)).toEqual(["conv"]);
        expect(all.map((t) => t.threadId)).toEqual(["report", "conv"]);
    });

    it("clamps the limit to 1 to 200", async () => {
        for (let i = 0; i < 3; i++) await seedAt(`clamp-${i}`, ANALYSIS_A, `2026-10-01T1${i}:00:00.000Z`);

        expect((await store.listRecentThreads({ limit: 0 }))._unsafeUnwrap()).toHaveLength(1);
        expect((await store.listRecentThreads({ limit: -5 }))._unsafeUnwrap()).toHaveLength(1);
        expect((await store.listRecentThreads({ limit: 1000 }))._unsafeUnwrap()).toHaveLength(3);
    });

    it("has a partial index on the user and the update time of the live rows after the migrations", async () => {
        const { rows } = await pool.query<{ indexdef: string }>(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'cortex_analysis_threads' AND indexdef LIKE '%(user_id, updated_at DESC, thread_id)%'",
        );
        expect(rows).toHaveLength(1);
        expect(presentAt(rows, 0).indexdef).toContain("WHERE (deleted_at IS NULL)");
    });

    it("narrows to the threads of a list of analyses, and an omitted list narrows nothing", async () => {
        await seedAt("in-a", ANALYSIS_A, "2026-10-01T10:00:00.000Z");
        await seedAt("in-b", ANALYSIS_B, "2026-10-01T11:00:00.000Z");
        await seedAt("in-c", "analysis-c", "2026-10-01T12:00:00.000Z");

        const narrowed = (await store.listRecentThreads({ limit: 10, analysisIds: [ANALYSIS_A, ANALYSIS_B] }))._unsafeUnwrap();
        const all = (await store.listRecentThreads({ limit: 10 }))._unsafeUnwrap();

        expect(narrowed.map((t) => t.threadId)).toEqual(["in-b", "in-a"]);
        expect(all.map((t) => t.threadId)).toEqual(["in-c", "in-b", "in-a"]);
    });

    it("gives the recent sessions of one person in a list of analyses", async () => {
        await seedAt("p-a-u1", ANALYSIS_A, "2026-10-01T10:00:00.000Z", "conversation", "u1");
        await seedAt("p-a-u2", ANALYSIS_A, "2026-10-01T11:00:00.000Z", "conversation", "u2");
        await seedAt("p-a-none", ANALYSIS_A, "2026-10-01T11:30:00.000Z");
        await seedAt("p-c-u1", "analysis-c", "2026-10-01T12:00:00.000Z", "conversation", "u1");

        const threads = (await store.listRecentThreads({ limit: 10, analysisIds: [ANALYSIS_A], userId: "u1" }))._unsafeUnwrap();
        const ofPerson = (await store.listRecentThreads({ limit: 10, userId: "u1" }))._unsafeUnwrap();

        expect(threads.map((t) => t.threadId)).toEqual(["p-a-u1"]);
        expect(ofPerson.map((t) => t.threadId)).toEqual(["p-c-u1", "p-a-u1"]);
    });

    it("gives an empty result and sends no query for an empty list of analyses", async () => {
        await seedAt("empty-a", ANALYSIS_A, "2026-10-01T10:00:00.000Z");
        const counted = countingQuerier(pool);
        const countingPool = { ...counted.querier, connect: () => pool.connect() };

        const threads = (await createThreadStore(countingPool).listRecentThreads({ limit: 10, analysisIds: [] }))._unsafeUnwrap();

        expect(threads).toEqual([]);
        expect(counted.calls()).toBe(0);
    });

    it("sends one query for the list of 20 analyses and a person", async () => {
        const ids = Array.from({ length: 20 }, (_, i) => `analysis-person-${i}`);
        for (const [i, id] of ids.entries()) await seedAt(`person-${i}`, id, "2026-10-01T10:00:00.000Z", "conversation", "u1");
        const counted = countingQuerier(pool);
        const countingPool = { ...counted.querier, connect: () => pool.connect() };

        const threads = (await createThreadStore(countingPool).listRecentThreads({ limit: 50, analysisIds: ids, userId: "u1" }))._unsafeUnwrap();

        expect(threads).toHaveLength(20);
        expect(counted.calls()).toBe(1);
    });

    it("sends one query for threads of 20 analyses", async () => {
        for (let i = 0; i < 20; i++) await seedAt(`many-${i}`, `analysis-many-${i}`, "2026-10-01T10:00:00.000Z");
        // The wrapper forwards every `query` to the pool, and the store reads only through `query`.
        const counted = countingQuerier(pool);
        const countingPool = { ...counted.querier, connect: () => pool.connect() };

        const threads = (await createThreadStore(countingPool).listRecentThreads({ limit: 50 }))._unsafeUnwrap();

        expect(threads).toHaveLength(20);
        expect(counted.calls()).toBe(1);
    });
});

describe("a stored row with deleted_at", () => {
    it("is in no listing, and getThread gives null", async () => {
        (await store.createThread({ userId: "u-1", threadId: "live", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "archived", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        await archiveThreadRow(pool, "archived");

        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        const recent = (await store.listRecentThreads({ limit: 10 }))._unsafeUnwrap();

        expect(page.threads.map((t) => t.threadId)).toEqual(["live"]);
        expect(page.total).toBe(1);
        expect(recent.map((t) => t.threadId)).toEqual(["live"]);
        expect((await store.getThread("archived"))._unsafeUnwrap()).toBeNull();
    });
});

describe("createThread type and parent edge", () => {
    it("defaults an unqualified create to a conversation standing on its own", async () => {
        const { thread: created } = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Plain" }))._unsafeUnwrap();

        expect(created.threadType).toBe("conversation");
        expect(created.parentThreadId).toBeNull();
        expect(created.parentSeq).toBeNull();

        const read = (await store.getThread("t1"))._unsafeUnwrap();
        expect(read?.threadType).toBe("conversation");
        expect(read?.parentThreadId).toBeNull();
        expect(read?.parentSeq).toBeNull();
    });

    it("round-trips a type, a parent and its anchor", async () => {
        (await store.createThread({ userId: "u-1", threadId: "root", analysisId: ANALYSIS_A, title: "Root" }))._unsafeUnwrap();

        const { thread: created } = (
            await store.createThread({
                userId: "u-1",
                threadId: "spawned",
                analysisId: ANALYSIS_A,
                title: "Spawned report",
                type: "report",
                parentThreadId: "root",
                parentSeq: 12,
            })
        )._unsafeUnwrap();

        expect(created.threadType).toBe("report");
        expect(created.parentThreadId).toBe("root");
        expect(created.parentSeq).toBe(12);

        const read = (await store.getThread("spawned"))._unsafeUnwrap();
        expect(read?.threadType).toBe("report");
        expect(read?.parentThreadId).toBe("root");
        // The column is a bigint the driver hands back as text, and the store is
        // the single place it becomes a number — a caller comparing the anchor
        // against a `messages.seq` needs it to have made that crossing.
        expect(read?.parentSeq).toBe(12);
        expect(typeof read?.parentSeq).toBe("number");
    });

    it("round-trips every member of the closed type set", async () => {
        for (const threadType of THREAD_TYPES) {
            (await store.createThread({ userId: "u-1", threadId: `t-${threadType}`, analysisId: ANALYSIS_A, type: threadType }))._unsafeUnwrap();

            expect((await storedThread(`t-${threadType}`)).threadType).toBe(threadType);
            const row = await readRow(`t-${threadType}`);
            if (row === null) throw new Error(`the stored row of "${threadType}" is absent`);
            expect(row.threadType).toBe(threadType);
        }
    });
});

describe("createThread integrity rules", () => {
    it("refuses a parent belonging to another analysis", async () => {
        (await store.createThread({ userId: "u-1", threadId: "b-root", analysisId: ANALYSIS_B, title: "Other analysis" }))._unsafeUnwrap();

        const failed = (
            await store.createThread({ userId: "u-1", threadId: "child", analysisId: ANALYSIS_A, parentThreadId: "b-root", parentSeq: 1 })
        )._unsafeUnwrapErr();

        expect(failed).toEqual({
            type: "parent_analysis_mismatch",
            op: "thread-store.createThread",
            threadId: "child",
            analysisId: ANALYSIS_A,
            parentThreadId: "b-root",
            parentAnalysisId: ANALYSIS_B,
        });
        // Refused before the insert, not rolled back after it: a cascade must never
        // cross into another analysis.
        expect(await threadRowCount("child")).toBe(0);
    });

    it("refuses a parent supplied without its anchor", async () => {
        (await store.createThread({ userId: "u-1", threadId: "root", analysisId: ANALYSIS_A, title: "Root" }))._unsafeUnwrap();

        const failed = (await store.createThread({ userId: "u-1", threadId: "child", analysisId: ANALYSIS_A, parentThreadId: "root" }))._unsafeUnwrapErr();

        expect(failed).toEqual({
            type: "parent_anchor_unpaired",
            op: "thread-store.createThread",
            threadId: "child",
            parentThreadId: "root",
            parentSeq: null,
        });
        expect(await threadRowCount("child")).toBe(0);
    });

    it("refuses an anchor supplied without its parent", async () => {
        const failed = (await store.createThread({ userId: "u-1", threadId: "child", analysisId: ANALYSIS_A, parentSeq: 7 }))._unsafeUnwrapErr();

        expect(failed).toEqual({
            type: "parent_anchor_unpaired",
            op: "thread-store.createThread",
            threadId: "child",
            parentThreadId: null,
            parentSeq: 7,
        });
        expect(await threadRowCount("child")).toBe(0);
    });

    it("refuses a type outside the closed set", async () => {
        // The check under test is for a value that reached the store from
        // outside this package's type graph — across a package boundary, out of
        // a JSON body — where the compile-time union never applied. The input
        // type admits that caller, and the store refuses the value itself.
        const outOfSet: string = "chronicle";

        const failed = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, type: outOfSet }))._unsafeUnwrapErr();

        expect(failed).toEqual({
            type: "unknown_thread_type",
            op: "thread-store.createThread",
            threadId: "t1",
            threadType: "chronicle",
        });
        expect(await threadRowCount("t1")).toBe(0);
    });

    it("surfaces a parent that names no row as a constraint violation", async () => {
        const failed = (
            await store.createThread({ userId: "u-1", threadId: "child", analysisId: ANALYSIS_A, parentThreadId: "ghost", parentSeq: 1 })
        )._unsafeUnwrapErr();
        if (failed.type !== "constraint_violation") throw new Error(`the insert refused as ${failed.type}`);

        // Absence is the foreign key's verdict, not a rule the store pre-empts
        // with a read — so the refusal arrives from the insert, naming the edge
        // that refused it rather than the primary key.
        expect(failed).toMatchObject({ type: "constraint_violation", op: "thread-store.createThread.insert" });
        expect(failed.constraint).toContain("parent_thread_id");
        expect(await threadRowCount("child")).toBe(0);
    });

    it("accepts an archived parent in the same analysis", async () => {
        (await store.createThread({ userId: "u-1", threadId: "root", analysisId: ANALYSIS_A, title: "Root" }))._unsafeUnwrap();
        await archiveThreadRow(pool, "root");

        const { thread: created } = (
            await store.createThread({ userId: "u-1", threadId: "spawned", analysisId: ANALYSIS_A, parentThreadId: "root", parentSeq: 3 })
        )._unsafeUnwrap();

        // An archived parent is a real row holding a real transcript, so the
        // anchor still describes a place — the scope lookup must not filter on
        // the tombstone.
        expect(created.parentThreadId).toBe("root");
        expect(await readRow("spawned")).toEqual({ threadType: "conversation", parentThreadId: "root", parentSeq: "3" });
    });

    it("writes a create naming neither a parent nor an anchor untouched", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Plain" }))._unsafeUnwrap();

        // Every rule this suite covers is gated on a value being supplied, so a
        // create naming neither half of the edge reaches none of them and lands
        // the row a thread with no lineage carries.
        expect(await readRow("t1")).toEqual({ threadType: "conversation", parentThreadId: null, parentSeq: null });
        expect(await threadRowCount("t1")).toBe(1);
    });
});

describe("createThread idempotency over the parent edge", () => {
    it("returns the existing row when a repeat create names a parent that does not exist", async () => {
        const first = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Original" }))._unsafeUnwrap();

        // `ON CONFLICT DO NOTHING` short-circuits before any constraint is
        // evaluated and reads none of what was supplied, so the foreign key
        // never sees the parent that would have refused a first create.
        // Idempotency outranks every rule the insert would otherwise face.
        const second = (
            await store.createThread({
                userId: "u-1",
                threadId: "t1",
                analysisId: ANALYSIS_A,
                title: "Ignored",
                type: "report",
                parentThreadId: "ghost",
                parentSeq: 7,
            })
        )._unsafeUnwrap();

        expect(second).toEqual({ thread: first.thread, created: false });
        expect(await readRow("t1")).toEqual({ threadType: "conversation", parentThreadId: null, parentSeq: null });
        expect(await threadRowCount("t1")).toBe(1);
        expect(await threadRowCount("ghost")).toBe(0);
    });
});

describe("listThreads type and parent filters", () => {
    /**
     * Both types at both depths under one analysis. The grandchild is what makes
     * the parent filter's exactness observable — a filter that walked the
     * subtree would return it too.
     */
    async function seedMixedTypes(): Promise<void> {
        (await store.createThread({ userId: "u-1", threadId: "root", analysisId: ANALYSIS_A, title: "Root" }))._unsafeUnwrap();
        (
            await store.createThread({ userId: "u-1", threadId: "root-report", analysisId: ANALYSIS_A, title: "Standalone report", type: "report" })
        )._unsafeUnwrap();
        (
            await store.createThread({
                userId: "u-1",
                threadId: "child-report",
                analysisId: ANALYSIS_A,
                title: "Spawned report",
                type: "report",
                parentThreadId: "root",
                parentSeq: 2,
            })
        )._unsafeUnwrap();
        (
            await store.createThread({
                userId: "u-1",
                threadId: "child-convo",
                analysisId: ANALYSIS_A,
                title: "Spawned conversation",
                parentThreadId: "root",
                parentSeq: 4,
            })
        )._unsafeUnwrap();
        (
            await store.createThread({
                userId: "u-1",
                threadId: "grandchild",
                analysisId: ANALYSIS_A,
                title: "Grandchild",
                parentThreadId: "child-convo",
                parentSeq: 6,
            })
        )._unsafeUnwrap();
    }

    it("returns every type when nothing narrows it", async () => {
        await seedMixedTypes();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();

        // A session picker asks for no type and expects to reach a report
        // session directly: omitting the filter narrows nothing.
        expect(page.total).toBe(5);
        expect(page.threads.map((t) => t.threadId).sort()).toEqual(["child-convo", "child-report", "grandchild", "root", "root-report"]);
    });

    it("narrows to one type, counting only that type", async () => {
        await seedMixedTypes();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap();

        expect(page.total).toBe(2);
        expect(page.threads.map((t) => t.threadId).sort()).toEqual(["child-report", "root-report"]);
        expect(page.threads.every((t) => t.threadType === "report")).toBe(true);

        // A page past the first is what proves the count and the page were drawn
        // from one scope: a filter pushes LIMIT/OFFSET onto later placeholders,
        // and a page bound to the wrong ones runs dry or reports a size nothing
        // can page to.
        const second = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report", page: 1, perPage: 1 }))._unsafeUnwrap();
        expect(second.total).toBe(2);
        expect(second.threads).toHaveLength(1);
        expect(presentAt(second.threads, 0).threadType).toBe("report");
        expect(second.hasMore).toBe(false);
    });

    it("narrows to one thread's direct children", async () => {
        await seedMixedTypes();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A, parentThreadId: "root" }))._unsafeUnwrap();

        expect(page.total).toBe(2);
        expect(page.threads.map((t) => t.threadId).sort()).toEqual(["child-convo", "child-report"]);
    });

    it("narrows to one row when both filters apply", async () => {
        await seedMixedTypes();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report", parentThreadId: "root" }))._unsafeUnwrap();

        expect(page.total).toBe(1);
        expect(page.threads.map((t) => t.threadId)).toEqual(["child-report"]);
    });
});

describe("listThreads gives the page state of each report", () => {
    const reports = () => createReportVersionStore({ pool });
    const sessions = () => createReportSessionStateStore({ pool });

    async function seedReport(threadId: string): Promise<void> {
        (await store.createThread({ userId: "u-1", threadId, analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap();
    }

    beforeEach(async () => {
        (await upsertAnalysis(pool, ANALYSIS_A))._unsafeUnwrap();
    });

    it("a report with no page, a report with a draft, a draft with a rendered page, a pinned report with no draft, a recorded report, and a conversation", async () => {
        (await store.createThread({ userId: "u-1", threadId: "conv", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        await seedReport("r-none");
        await seedReport("r-draft");
        await seedReport("r-rendered");
        await seedReport("r-pinned");
        await seedReport("r-recorded");
        (await sessions().writeSnapshot({ threadId: "r-draft", analysisId: ANALYSIS_A, snapshot: citedSnapshot }))._unsafeUnwrap();
        expect((await sessions().persistDocument({ threadId: "r-draft", document: validDraftDocument, expected: null }))._unsafeUnwrap()).toBe("persisted");
        (await sessions().writeSnapshot({ threadId: "r-rendered", analysisId: ANALYSIS_A, snapshot: citedSnapshot }))._unsafeUnwrap();
        expect((await sessions().persistDocument({ threadId: "r-rendered", document: validDraftDocument, expected: null }))._unsafeUnwrap()).toBe("persisted");
        // The gateway is the one that `preview_report` stamps through.
        expect(
            await createReportSessionRuntime({ pool, readAccess: refusingReadAccess }).gateway.saveRenderedView(
                "r-rendered",
                { hash: "sha256:rendered", view: emptyView },
                validDraftDocument,
            ),
        ).toEqual({
            outcome: "stamped",
        });
        (await sessions().writeSnapshot({ threadId: "r-pinned", analysisId: ANALYSIS_A, snapshot: citedSnapshot }))._unsafeUnwrap();
        (await sessions().writeSnapshot({ threadId: "r-recorded", analysisId: ANALYSIS_A, snapshot: citedSnapshot }))._unsafeUnwrap();
        expect((await sessions().persistDocument({ threadId: "r-recorded", document: validDraftDocument, expected: null }))._unsafeUnwrap()).toBe("persisted");
        const version = (
            await reports().record({
                document: validDocument,
                snapshot: citedSnapshot,
                view: emptyView,
                analysisId: ANALYSIS_A,
                threadId: "r-recorded",
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        const recorded = (await reports().getThreadVersion("r-recorded"))._unsafeUnwrap();
        if (recorded === null) throw new Error("the version of r-recorded is absent");

        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        const stateOf = (threadId: string) => presentFind(page.threads, (thread) => thread.threadId === threadId).reportPage;

        expect(stateOf("conv")).toBeNull();
        expect(stateOf("r-none")).toEqual({ state: "none" });
        expect(stateOf("r-draft")).toEqual({ state: "draft", rendered: false });
        expect(stateOf("r-rendered")).toEqual({ state: "draft", rendered: true });
        expect(stateOf("r-pinned")).toEqual({ state: "none" });
        // A recorded report keeps its draft row, and the version wins over it.
        expect(stateOf("r-recorded")).toEqual({ state: "recorded", versionId: version.versionId, recordedAt: recorded.createdAt });
        const reportsOnly = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap();
        expect(reportsOnly.threads.map((thread) => [thread.threadId, thread.reportPage?.state])).toEqual(
            page.threads.filter((thread) => thread.threadType === "report").map((thread) => [thread.threadId, thread.reportPage?.state]),
        );
    });

    it("a draft that changed after its render stays rendered", async () => {
        await seedReport("r-changed");
        (await sessions().writeSnapshot({ threadId: "r-changed", analysisId: ANALYSIS_A, snapshot: citedSnapshot }))._unsafeUnwrap();
        expect((await sessions().persistDocument({ threadId: "r-changed", document: validDraftDocument, expected: null }))._unsafeUnwrap()).toBe("persisted");
        expect((await sessions().saveRenderedView("r-changed", { hash: "sha256:rendered", view: emptyView }, validDraftDocument))._unsafeUnwrap()).toBe(
            "stamped",
        );
        const changed = { ...validDraftDocument, title: "A changed title" };
        expect((await sessions().persistDocument({ threadId: "r-changed", document: changed, expected: validDraftDocument }))._unsafeUnwrap()).toBe(
            "persisted",
        );

        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();

        expect(presentAt(page.threads, 0).reportPage).toEqual({ state: "draft", rendered: true });
    });

    it("keeps the version id and gives the time of the newest record when a record replaces the version", async () => {
        await seedReport("r-amended");
        const first = (
            await reports().record({
                document: validDocument,
                snapshot: citedSnapshot,
                view: emptyView,
                analysisId: ANALYSIS_A,
                threadId: "r-amended",
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        // The first record lands at a fixed past time, thus the second record has a time that differs at any clock resolution.
        const past = new Date("2026-01-01T00:00:00.000Z");
        await pool.query("UPDATE cortex_report_versions SET recorded_at = $2 WHERE thread_id = $1", ["r-amended", past]);
        const before = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap().threads[0]?.reportPage;
        expect(before).toEqual({ state: "recorded", versionId: first.versionId, recordedAt: past });

        (
            await reports().record({
                document: validDocument,
                snapshot: citedSnapshot,
                view: emptyView,
                analysisId: ANALYSIS_A,
                threadId: "r-amended",
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();

        const after = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap().threads[0]?.reportPage;
        if (after?.state !== "recorded") throw new Error("the report is not recorded");
        expect(after.versionId).toBe(first.versionId);
        expect(after.recordedAt.getTime()).toBeGreaterThan(past.getTime());
    });

    it("gives the creation time of a version that no record stamped", async () => {
        await seedReport("r-old");
        (
            await reports().record({
                document: validDocument,
                snapshot: citedSnapshot,
                view: emptyView,
                analysisId: ANALYSIS_A,
                threadId: "r-old",
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        await pool.query("UPDATE cortex_report_versions SET recorded_at = NULL WHERE thread_id = 'r-old'");
        const version = (await reports().getThreadVersion("r-old"))._unsafeUnwrap();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap();

        expect(page.threads[0]?.reportPage).toMatchObject({ state: "recorded", recordedAt: version?.createdAt });
    });

    it("keeps the order of the listing, newest-updated first", async () => {
        await seedReport("r-1");
        await seedReport("r-2");
        await seedReport("r-3");
        (await sessions().writeSnapshot({ threadId: "r-1", analysisId: ANALYSIS_A, snapshot: citedSnapshot }))._unsafeUnwrap();
        (
            await reports().record({
                document: validDocument,
                snapshot: citedSnapshot,
                view: emptyView,
                analysisId: ANALYSIS_A,
                threadId: "r-2",
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        (await store.updateTitle("r-1", "touched"))._unsafeUnwrap();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap();

        expect(page.threads.map((thread) => thread.threadId)).toEqual(["r-1", "r-3", "r-2"]);
    });

    it("sends two statements for a page of 50 reports, the same as for 50 conversations", async () => {
        for (let i = 0; i < 50; i++) {
            await seedReport(`r-${i}`);
            (await store.createThread({ userId: "u-1", threadId: `c-${i}`, analysisId: ANALYSIS_A }))._unsafeUnwrap();
            if (i % 2 === 0) (await sessions().writeSnapshot({ threadId: `r-${i}`, analysisId: ANALYSIS_A, snapshot: citedSnapshot }))._unsafeUnwrap();
        }
        const counted = countingQuerier(pool);
        const countingPool = { ...counted.querier, connect: () => pool.connect() };
        const countingStore = createThreadStore(countingPool);

        const reportPage = (await countingStore.listThreads({ analysisId: ANALYSIS_A, type: "report", perPage: 50 }))._unsafeUnwrap();
        const reportCalls = counted.calls();
        (await countingStore.listThreads({ analysisId: ANALYSIS_A, type: "conversation", perPage: 50 }))._unsafeUnwrap();

        expect(reportPage.threads).toHaveLength(50);
        expect(reportCalls).toBe(2);
        expect(counted.calls() - reportCalls).toBe(2);
    });
});

describe("resolveConversationThread gives one conversation for each person in an analysis", () => {
    async function conversationIdsOf(analysisId: string, userId: string): Promise<string[]> {
        const { rows } = await pool.query<{ thread_id: string }>(
            "SELECT thread_id FROM cortex_analysis_threads WHERE analysis_id = $1 AND user_id = $2 AND thread_type = 'conversation' ORDER BY thread_id",
            [analysisId, userId],
        );
        return rows.map((row) => row.thread_id);
    }

    it("makes a new conversation of the person when the analysis has none", async () => {
        const { thread: thread } = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect(thread).toMatchObject({ analysisId: ANALYSIS_A, userId: "u1", threadType: "conversation", title: null, parentThreadId: null, deletedAt: null });
        expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual([thread.threadId]);
    });

    it("gives the same thread to a second call", async () => {
        const { thread: first } = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        const { thread: second } = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect(second.threadId).toBe(first.threadId);
        expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual([first.threadId]);
    });

    it("says that it made the thread on the first call only", async () => {
        const first = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();
        const second = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect([first.created, second.created]).toEqual([true, false]);
    });

    it("gives the conversation of the person with the newest update time", async () => {
        (await store.createThread({ threadId: "c-old", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "c-new", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        await pool.query("UPDATE cortex_analysis_threads SET updated_at = now() - interval '1 hour' WHERE thread_id = 'c-old'");
        await pool.query("UPDATE cortex_analysis_threads SET updated_at = now() WHERE thread_id = 'c-new'");

        const { thread: thread } = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect(thread.threadId).toBe("c-new");
        expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual(["c-new", "c-old"]);
    });

    it("makes a new thread when only the threads of other persons, other types, and archived threads exist", async () => {
        (await store.createThread({ threadId: "c-u2", analysisId: ANALYSIS_A, userId: "u2" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "r-u1", analysisId: ANALYSIS_A, userId: "u1", type: "report" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "c-archived", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        await archiveThreadRow(pool, "c-archived");
        (await store.createThread({ threadId: "c-other-analysis", analysisId: ANALYSIS_B, userId: "u1" }))._unsafeUnwrap();

        const { thread: thread } = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect(["c-u2", "r-u1", "c-archived", "c-other-analysis"]).not.toContain(thread.threadId);
        expect(thread).toMatchObject({ analysisId: ANALYSIS_A, userId: "u1", threadType: "conversation", deletedAt: null });
        expect((await conversationIdsOf(ANALYSIS_A, "u1")).sort()).toEqual(["c-archived", thread.threadId].sort());
    });

    it("makes one thread for two concurrent calls", async () => {
        // A SHARE lock stops each INSERT and lets each SELECT pass. Thus without the advisory lock, both calls read no
        // row before either can insert, and the release lets both insert.
        const blocker = await pool.connect();
        try {
            await blocker.query("BEGIN");
            await blocker.query("LOCK TABLE cortex_analysis_threads IN SHARE MODE");
            const calls = Promise.all([0, 1].map(async () => (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap()));
            const deadline = Date.now() + 10_000;
            for (;;) {
                const { rows } = await pool.query<{ waiting: number }>(
                    `SELECT count(*)::int AS waiting FROM pg_stat_activity
                      WHERE datname = current_database() AND wait_event_type = 'Lock'
                        AND (query LIKE 'SELECT pg_advisory_xact_lock(hashtextextended(json_build_array(''conversation''%' OR query LIKE 'INSERT INTO cortex_analysis_threads%')`,
                );
                if (presentAt(rows, 0).waiting >= 2) break;
                if (Date.now() > deadline) throw new Error("the two calls did not reach their locks");
                await sleep(10);
            }
            await blocker.query("COMMIT");

            const made = await calls;
            const ids = new Set(made.map(({ thread }) => thread.threadId));
            expect(ids.size).toBe(1);
            expect(made.filter(({ created }) => created)).toHaveLength(1);
            expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual([...ids]);
        } finally {
            await blocker.query("ROLLBACK");
            blocker.release();
        }
    });
});
