import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sleep } from "../../lib/async-utils.js";
import type { Pool } from "pg";
import type { ResultAsync } from "neverthrow";

import { createReportSessionRuntime } from "../../app/report-session-runtime.js";
import type { DbError } from "../../lib/db-result.js";
import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { createToolOutputStore } from "../../state/tool-outputs.js";
import { createThreadStore, type ThreadStore, type ThreadType } from "../thread-store.js";
import { createThreadHistory } from "../thread-history.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { upsertArtifacts, upsertSessionArtifact } from "../../state/artifacts.js";
import { createReportSessionStateStore } from "../../state/report-session-state.js";
import { createReportVersionStore } from "../../state/report-versions.js";
import { citedSnapshot, validDocument, validDraftDocument } from "../../state/test/__fixtures__/report-docs.js";
import type { ReportView } from "../../contracts/report-view.js";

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
// The lifecycle verbs differ only in what they leave on disk, so every one of
// them is asserted against the raw rows rather than through the store's own
// filtered reads.

/** Persist one two-message turn, giving a thread messages a verb must keep or take. */
function appendTwoMessageTurn(threadId: string): ResultAsync<void, DbError> {
    return createThreadHistory(pool).appendTurn(threadId, {
        modelMessages: [
            { role: "user", content: [{ type: "text", text: "hi" }] },
            { role: "assistant", content: [{ type: "text", text: "hello" }] },
        ],
        displayMessages: [],
    });
}

async function messageCount(threadId: string): Promise<number> {
    const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM messages WHERE thread_id = $1", [threadId]);
    return Number(presentAt(rows, 0).count);
}

async function turnRecordCount(threadId: string): Promise<number> {
    const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_thread_turns WHERE thread_id = $1", [threadId]);
    return Number(presentAt(rows, 0).count);
}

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
 * The tombstone as text, or `null` for a live/absent row. Text, not a `Date`:
 * the driver parses `timestamptz` at millisecond resolution, where two stamps
 * taken this close together compare equal and a re-stamp would go unnoticed.
 */
async function readTombstone(threadId: string): Promise<string | null> {
    const { rows } = await pool.query<{ deleted_at: string | null }>(
        "SELECT deleted_at::text AS deleted_at FROM cortex_analysis_threads WHERE thread_id = $1",
        [threadId],
    );
    return rows[0]?.deleted_at ?? null;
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

// --- subtree fixture --------------------------------------------------------
// Three generations plus an unrelated thread, shared by the archive and purge
// suites because both verbs walk the same recursive definition. The third
// generation is the load-bearing part: a one-level sweep is indistinguishable
// from a subtree walk in a tree that stops at a child, and the unrelated thread
// is what says the walk stops.

const GENERATIONS = ["root", "child", "grandchild"] as const;

async function seedGenerations(): Promise<void> {
    (await store.createThread({ userId: "u-1", threadId: "root", analysisId: ANALYSIS_A, title: "Root" }))._unsafeUnwrap();
    (
        await store.createThread({ userId: "u-1", threadId: "child", analysisId: ANALYSIS_A, title: "Child", parentThreadId: "root", parentSeq: 2 })
    )._unsafeUnwrap();
    (
        await store.createThread({ userId: "u-1", threadId: "grandchild", analysisId: ANALYSIS_A, title: "Grandchild", parentThreadId: "child", parentSeq: 4 })
    )._unsafeUnwrap();
    (await store.createThread({ userId: "u-1", threadId: "unrelated", analysisId: ANALYSIS_A, title: "Unrelated" }))._unsafeUnwrap();
}

describe("createThread + getThread", () => {
    it("round-trips a thread by id (2.1)", async () => {
        const created = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Run PCA" }))._unsafeUnwrap();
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
        const first = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Original" }))._unsafeUnwrap();

        const second = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Different title" }))._unsafeUnwrap();

        // No duplicate, no overwrite — original row preserved.
        expect(second.title).toBe("Original");
        expect(second.createdAt.getTime()).toBe(first.createdAt.getTime());

        const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_analysis_threads WHERE thread_id = $1", ["t1"]);
        expect(Number(presentAt(rows, 0).count)).toBe(1);
    });
});

describe("the person of a thread", () => {
    it("gives the user of the make on the created row and on a later read", async () => {
        const created = (await store.createThread({ threadId: "t-u1", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();

        expect(created.userId).toBe("u1");
        expect((await store.getThread("t-u1"))._unsafeUnwrap()?.userId).toBe("u1");
    });

    it("keeps the first person when a second make names the same thread with another user", async () => {
        (await store.createThread({ threadId: "t-keep", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();

        const second = (await store.createThread({ threadId: "t-keep", analysisId: ANALYSIS_A, userId: "u2" }))._unsafeUnwrap();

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

    it("is a no-op on a missing thread", async () => {
        expect((await store.updateTitle("missing", "x"))._unsafeUnwrap()).toBeNull();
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
        (await store.archiveThread("t1"))._unsafeUnwrap();

        expect((await store.setAutoTitle("missing", "Findings"))._unsafeUnwrap()).toBeNull();
        expect((await store.setAutoTitle("t1", "Findings"))._unsafeUnwrap()).toBeNull();
    });
});

describe("setModel", () => {
    it("starts a thread on the model of the host", async () => {
        const created = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A }))._unsafeUnwrap();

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
        (await store.archiveThread("t1"))._unsafeUnwrap();

        expect((await store.setModel("missing", "claude-opus-5"))._unsafeUnwrap()).toBeNull();
        expect((await store.setModel("t1", "claude-opus-5"))._unsafeUnwrap()).toBeNull();
        const { rows } = await pool.query<{ model: string | null }>("SELECT model FROM cortex_analysis_threads WHERE thread_id = $1", ["t1"]);
        expect(presentAt(rows, 0).model).toBeNull();
    });
});

describe("archiveThread (soft delete)", () => {
    it("excludes the thread from get/list while the row and messages persist (2.2, 2.3)", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Archived" }))._unsafeUnwrap();
        (await appendTwoMessageTurn("t1"))._unsafeUnwrap();

        (await store.archiveThread("t1"))._unsafeUnwrap();

        // Absent from get + list.
        expect((await store.getThread("t1"))._unsafeUnwrap()).toBeNull();
        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        expect(page.threads.find((t) => t.threadId === "t1")).toBeUndefined();

        // Row still exists (with deleted_at set).
        const rowResult = await pool.query<{ deleted_at: Date | null }>("SELECT deleted_at FROM cortex_analysis_threads WHERE thread_id = $1", ["t1"]);
        expect(rowResult.rows).toHaveLength(1);
        expect(presentAt(rowResult.rows, 0).deleted_at).not.toBeNull();

        expect(await messageCount("t1")).toBe(2);
    });

    it("preserves the original tombstone when archived twice", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Archived" }))._unsafeUnwrap();
        (await store.archiveThread("t1"))._unsafeUnwrap();
        const first = await readTombstone("t1");
        expect(first).not.toBeNull();

        (await store.archiveThread("t1"))._unsafeUnwrap();

        expect(await readTombstone("t1")).toBe(first);
    });

    it("is a no-op on an absent thread", async () => {
        (await store.archiveThread("missing"))._unsafeUnwrap();
        expect(await threadRowCount("missing")).toBe(0);
    });
});

describe("unarchiveThread", () => {
    it("returns the thread to get/list with its messages readable", async () => {
        const history = createThreadHistory(pool);
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Back" }))._unsafeUnwrap();
        (await appendTwoMessageTurn("t1"))._unsafeUnwrap();
        const before = (await history.loadRecent("t1"))._unsafeUnwrap();
        (await store.archiveThread("t1"))._unsafeUnwrap();

        (await store.unarchiveThread("t1"))._unsafeUnwrap();

        const read = (await store.getThread("t1"))._unsafeUnwrap();
        expect(read).not.toBeNull();
        expect(read?.title).toBe("Back");
        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        expect(page.threads.map((t) => t.threadId)).toContain("t1");
        expect(await readTombstone("t1")).toBeNull();
        expect((await history.loadRecent("t1"))._unsafeUnwrap()).toEqual(before);
    });

    it("is a no-op on a live thread", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Live" }))._unsafeUnwrap();
        const before = (await store.getThread("t1"))._unsafeUnwrap();

        (await store.unarchiveThread("t1"))._unsafeUnwrap();

        const after = (await store.getThread("t1"))._unsafeUnwrap();
        expect(after).toEqual(before);
    });

    it("is a no-op on an absent thread", async () => {
        (await store.unarchiveThread("missing"))._unsafeUnwrap();
        expect(await threadRowCount("missing")).toBe(0);
    });
});

describe("purgeThread (hard delete)", () => {
    it("removes the inbox, the wake records, the subscriptions, and the dead letters of each thread of the subtree", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Doomed" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "t2", analysisId: ANALYSIS_A, title: "Spared" }))._unsafeUnwrap();
        for (const threadId of ["t1", "t2"]) {
            await pool.query(
                "INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, payload) VALUES ($1 || ':i', $1, 'call.done', 'call', true, 1, '{}')",
                [threadId],
            );
            await pool.query("INSERT INTO cortex_inbox_item_ids (item_id, thread_id) VALUES ($1 || ':i', $1)", [threadId]);
            await pool.query("INSERT INTO cortex_thread_wakes (thread_id, turn_id) VALUES ($1, 'notify')", [threadId]);
            await pool.query("INSERT INTO cortex_run_subscriptions (run_id, thread_id, mode) VALUES ('run', $1, 'wake')", [threadId]);
            await pool.query(
                "INSERT INTO cortex_agent_dead_letters (thread_id, handle, kind, reason, payload) VALUES ($1, 'planner', 'agent.answer', 'already_answered', '{}')",
                [threadId],
            );
        }

        (await store.purgeThread("t1"))._unsafeUnwrap();

        const counts = async (threadId: string): Promise<number[]> => {
            const out: number[] = [];
            for (const table of [
                "cortex_inbox_items",
                "cortex_inbox_item_ids",
                "cortex_thread_wakes",
                "cortex_run_subscriptions",
                "cortex_agent_dead_letters",
            ]) {
                const { rows } = await pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table} WHERE thread_id = $1`, [threadId]);
                out.push(rows[0]?.n ?? 0);
            }
            return out;
        };
        expect(await counts("t1")).toEqual([0, 0, 0, 0, 0]);
        expect(await counts("t2")).toEqual([1, 1, 1, 1, 1]);
    });

    it("removes the thread row and every one of its messages", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Doomed" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "t2", analysisId: ANALYSIS_A, title: "Spared" }))._unsafeUnwrap();
        (await appendTwoMessageTurn("t1"))._unsafeUnwrap();
        (await appendTwoMessageTurn("t2"))._unsafeUnwrap();

        (await store.purgeThread("t1"))._unsafeUnwrap();

        expect((await store.getThread("t1"))._unsafeUnwrap()).toBeNull();
        expect(await threadRowCount("t1")).toBe(0);
        expect(await messageCount("t1")).toBe(0);
        // The purge is thread-scoped: a sibling thread keeps its row and messages.
        expect(await threadRowCount("t2")).toBe(1);
        expect(await messageCount("t2")).toBe(2);
    });

    it("succeeds on an absent thread", async () => {
        const purged = await store.purgeThread("missing");
        expect(purged.isOk()).toBe(true);
        // Absence is a success with no member, thus a host that reclaims the
        // storage of each erased thread has nothing to remove.
        expect(purged._unsafeUnwrap()).toEqual([]);
    });

    it("makes no claim on a turn that commits after it", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Raced" }))._unsafeUnwrap();
        (await appendTwoMessageTurn("t1"))._unsafeUnwrap();

        (await store.purgeThread("t1"))._unsafeUnwrap();
        // A writer the store cannot observe lands its turn after the purge. It
        // neither errors nor is prevented, and what it writes is past the reach of
        // any later thread- or analysis-scoped reclamation — which is why a host
        // stops writes to a thread before purging it.
        (await appendTwoMessageTurn("t1"))._unsafeUnwrap();

        expect(await messageCount("t1")).toBe(2);
        expect(await threadRowCount("t1")).toBe(0);
    });

    it("leaves the row and its messages intact when the purge fails partway", async () => {
        (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Survivor" }))._unsafeUnwrap();
        (await appendTwoMessageTurn("t1"))._unsafeUnwrap();

        // Fail the metadata-row delete only, so the messages delete has already
        // succeeded inside the transaction when the failure lands — the partway
        // state the shared transaction exists to undo.
        await pool.query(`CREATE FUNCTION boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated delete failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query("CREATE TRIGGER boom_trg BEFORE DELETE ON cortex_analysis_threads FOR EACH ROW EXECUTE FUNCTION boom()");

        // The failing statement names which half broke, so the surviving messages
        // below are the rollback's work and not a messages delete that never ran.
        expect((await store.purgeThread("t1"))._unsafeUnwrapErr()).toMatchObject({ op: "thread-store.purgeThread.thread" });

        expect(await threadRowCount("t1")).toBe(1);
        expect(await messageCount("t1")).toBe(2);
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

    it("leaves out an archived thread, even the newest", async () => {
        await seedAt("live", ANALYSIS_A, "2026-10-01T10:00:00.000Z");
        await seedAt("archived", ANALYSIS_A, "2026-10-01T12:00:00.000Z");
        (await store.archiveThread("archived"))._unsafeUnwrap();

        const threads = (await store.listRecentThreads({ limit: 10 }))._unsafeUnwrap();

        expect(threads.map((t) => t.threadId)).toEqual(["live"]);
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

describe("listThreads includeArchived", () => {
    /** One live thread and one archived thread under the same analysis. */
    async function seedLiveAndArchived(): Promise<void> {
        (await store.createThread({ userId: "u-1", threadId: "live", analysisId: ANALYSIS_A, title: "Live" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "archived", analysisId: ANALYSIS_A, title: "Archived" }))._unsafeUnwrap();
        (await store.archiveThread("archived"))._unsafeUnwrap();
    }

    it("omits the archived thread and counts only the live one when the flag is absent", async () => {
        await seedLiveAndArchived();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();

        expect(page.threads.map((t) => t.threadId)).toEqual(["live"]);
        expect(page.total).toBe(1);
        expect(presentAt(page.threads, 0).deletedAt).toBeNull();
    });

    it("returns live and archived together when asked", async () => {
        await seedLiveAndArchived();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A, includeArchived: true }))._unsafeUnwrap();

        expect(page.threads.map((t) => t.threadId).sort()).toEqual(["archived", "live"]);
        expect(page.total).toBe(2);
        // Once both states share one result set, the tombstone is the only thing
        // that tells them apart — a caller has nothing else to render or filter on.
        expect(presentFind(page.threads, (t) => t.threadId === "archived").deletedAt).toBeInstanceOf(Date);
        expect(presentFind(page.threads, (t) => t.threadId === "live").deletedAt).toBeNull();
    });

    it("counts and pages the whole widened set", async () => {
        for (let i = 0; i < 3; i++) {
            (await store.createThread({ userId: "u-1", threadId: `live-${i}`, analysisId: ANALYSIS_A, title: `Live ${i}` }))._unsafeUnwrap();
        }
        for (let i = 0; i < 2; i++) {
            (await store.createThread({ userId: "u-1", threadId: `arch-${i}`, analysisId: ANALYSIS_A, title: `Archived ${i}` }))._unsafeUnwrap();
            (await store.archiveThread(`arch-${i}`))._unsafeUnwrap();
        }

        // A `perPage` below the five-row set forces both statements to answer for
        // the same rows: a count still excluding the archived pair would report
        // three, and a page still excluding them would run dry before this offset.
        const first = (await store.listThreads({ analysisId: ANALYSIS_A, includeArchived: true, page: 0, perPage: 2 }))._unsafeUnwrap();
        expect(first.total).toBe(5);
        expect(first.threads).toHaveLength(2);
        expect(first.hasMore).toBe(true);

        const middle = (await store.listThreads({ analysisId: ANALYSIS_A, includeArchived: true, page: 1, perPage: 2 }))._unsafeUnwrap();
        const last = (await store.listThreads({ analysisId: ANALYSIS_A, includeArchived: true, page: 2, perPage: 2 }))._unsafeUnwrap();
        expect(last.total).toBe(5);
        expect(last.threads).toHaveLength(1);
        expect(last.hasMore).toBe(false);

        // Paging to exhaustion yields exactly what the total promised, archived
        // rows included and none of them visited twice.
        const paged = [...first.threads, ...middle.threads, ...last.threads].map((t) => t.threadId).sort();
        expect(paged).toEqual(["arch-0", "arch-1", "live-0", "live-1", "live-2"]);
    });

    it("restores a thread reached through the widened listing", async () => {
        (await store.createThread({ userId: "u-1", threadId: "kept", analysisId: ANALYSIS_A, title: "Kept" }))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "restore-me", analysisId: ANALYSIS_A, title: "Restore me" }))._unsafeUnwrap();
        (await store.archiveThread("restore-me"))._unsafeUnwrap();

        // The id handed to the restore comes out of the listing rather than from
        // the test's own knowledge of it: a host has no other way to obtain one,
        // which is what makes the archive recoverable in practice and not just in
        // the API's own terms.
        const widened = (await store.listThreads({ analysisId: ANALYSIS_A, includeArchived: true }))._unsafeUnwrap();
        const archived = widened.threads.filter((t) => t.deletedAt !== null);
        expect(archived).toHaveLength(1);

        (await store.unarchiveThread(presentAt(archived, 0).threadId))._unsafeUnwrap();

        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        expect(page.total).toBe(2);
        const restored = page.threads.find((t) => t.threadId === "restore-me");
        expect(restored).toBeDefined();
        expect(restored?.deletedAt).toBeNull();
    });
});

describe("createThread type and parent edge", () => {
    it("defaults an unqualified create to a conversation standing on its own", async () => {
        const created = (await store.createThread({ userId: "u-1", threadId: "t1", analysisId: ANALYSIS_A, title: "Plain" }))._unsafeUnwrap();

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

        const created = (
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
        // Refused before the insert, not rolled back after it — a subtree walk
        // that could cross analyses is the thing the rule exists to prevent.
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
        (await store.archiveThread("root"))._unsafeUnwrap();

        const created = (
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

        expect(second).toEqual(first);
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

describe("archiveThread across a subtree", () => {
    it("hides every generation while leaving an unrelated thread live", async () => {
        await seedGenerations();

        (await store.archiveThread("root"))._unsafeUnwrap();

        for (const threadId of GENERATIONS) {
            expect((await store.getThread(threadId))._unsafeUnwrap()).toBeNull();
            expect(await readTombstone(threadId)).not.toBeNull();
            // Recoverable, so every row stays exactly where it was.
            expect(await threadRowCount(threadId)).toBe(1);
        }
        const page = (await store.listThreads({ analysisId: ANALYSIS_A }))._unsafeUnwrap();
        expect(page.threads.map((t) => t.threadId)).toEqual(["unrelated"]);
        expect(await readTombstone("unrelated")).toBeNull();
    });

    it("preserves the stamp on a descendant archived before its ancestor", async () => {
        await seedGenerations();
        (await store.archiveThread("child"))._unsafeUnwrap();
        const childStamp = await readTombstone("child");
        const grandchildStamp = await readTombstone("grandchild");
        expect(childStamp).not.toBeNull();

        (await store.archiveThread("root"))._unsafeUnwrap();

        // Re-stamping would push forward the one fact a tombstone carries — the
        // moment the thread left view. The sweep still has to descend past the
        // already-archived child to reach anything live beneath it, which is why
        // the guard sits on the write and not on the walk.
        expect(await readTombstone("child")).toBe(childStamp);
        expect(await readTombstone("grandchild")).toBe(grandchildStamp);
        expect(await readTombstone("root")).not.toBeNull();
    });

    it("moves no activity clock, on the way out or back", async () => {
        await seedGenerations();
        const before = new Map<string, string>();
        for (const threadId of GENERATIONS) {
            before.set(threadId, (await readStamps(threadId)).updatedAt);
        }

        (await store.archiveThread("root"))._unsafeUnwrap();

        // `updated_at` orders the listing by conversation activity, and neither
        // leaving view nor returning to it is activity — a restored thread lands
        // back where its last turn left it.
        for (const threadId of GENERATIONS) {
            const expected = before.get(threadId);
            if (expected === undefined) throw new Error(`no stamp recorded for ${threadId}`);
            expect((await readStamps(threadId)).updatedAt).toBe(expected);
        }

        (await store.unarchiveThread("root"))._unsafeUnwrap();

        for (const threadId of GENERATIONS) {
            const expected = before.get(threadId);
            if (expected === undefined) throw new Error(`no stamp recorded for ${threadId}`);
            expect((await readStamps(threadId)).updatedAt).toBe(expected);
        }
    });
});

describe("unarchiveThread across a subtree", () => {
    it("restores the named ancestor alone, leaving its descendants hidden", async () => {
        await seedGenerations();
        (await store.archiveThread("root"))._unsafeUnwrap();

        (await store.unarchiveThread("root"))._unsafeUnwrap();

        expect((await store.getThread("root"))._unsafeUnwrap()).not.toBeNull();
        // The asymmetry against the archive is the point: a cascade here would
        // restore a child the user had archived deliberately beforehand, and no
        // column records which of the two set a tombstone.
        expect((await store.getThread("child"))._unsafeUnwrap()).toBeNull();
        expect((await store.getThread("grandchild"))._unsafeUnwrap()).toBeNull();
    });

    it("restores a descendant named on its own", async () => {
        await seedGenerations();
        (await store.archiveThread("root"))._unsafeUnwrap();

        (await store.unarchiveThread("child"))._unsafeUnwrap();

        const restored = (await store.getThread("child"))._unsafeUnwrap();
        expect(restored).not.toBeNull();
        expect(restored?.title).toBe("Child");
        expect(await readTombstone("root")).not.toBeNull();
        expect(await readTombstone("grandchild")).not.toBeNull();
    });
});

describe("purgeThread across a subtree", () => {
    /** A turn on every seeded thread, so a stranded transcript has something to strand. */
    async function appendTurnsToEveryThread(): Promise<void> {
        for (const threadId of [...GENERATIONS, "unrelated"]) {
            (await appendTwoMessageTurn(threadId))._unsafeUnwrap();
        }
    }

    /** A kept tool output of analysis A. A text of a run names no thread. */
    async function keepText(ref: string, threadId?: string): Promise<void> {
        const output = { analysisId: ANALYSIS_A, ref, toolName: "read_file", toolCallId: `call-${ref}`, content: "text", totalLength: 4 };
        (await createToolOutputStore(pool).put(threadId === undefined ? output : { ...output, threadId }))._unsafeUnwrap();
    }

    async function messageIdCount(threadId: string): Promise<number> {
        const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_message_ids WHERE thread_id = $1", [threadId]);
        return Number(presentAt(rows, 0).count);
    }

    async function keptCount(ref: string): Promise<number> {
        const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_tool_outputs WHERE ref = $1", [ref]);
        return Number(presentAt(rows, 0).count);
    }

    it("takes the rows and messages of every generation, leaving an unrelated thread whole", async () => {
        await seedGenerations();
        await appendTurnsToEveryThread();

        (await store.purgeThread("root"))._unsafeUnwrap();

        for (const threadId of GENERATIONS) {
            expect(await threadRowCount(threadId)).toBe(0);
            // No foreign key ties `messages` to a thread, so a cascade alone
            // would leave a descendant's transcript behind with nothing naming
            // it — the explicit delete has to reach the same depth.
            expect(await messageCount(threadId)).toBe(0);
        }
        expect(await threadRowCount("unrelated")).toBe(1);
        expect(await messageCount("unrelated")).toBe(2);
    });

    it("takes the turn records of every generation, leaving an unrelated thread whole", async () => {
        await seedGenerations();
        const history = createThreadHistory(pool);
        for (const threadId of [...GENERATIONS, "unrelated"]) {
            (
                await history.writeTurn(threadId, {
                    opening: { modelMessages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], displayMessages: [] },
                    rounds: [{ modelMessages: [{ role: "assistant", content: [{ type: "text", text: "hello" }] }], displayMessages: [] }],
                    close: { status: "done" },
                })
            )._unsafeUnwrap();
        }

        (await store.purgeThread("root"))._unsafeUnwrap();

        for (const threadId of GENERATIONS) {
            expect(await turnRecordCount(threadId)).toBe(0);
        }
        expect(await turnRecordCount("unrelated")).toBe(1);
    });

    it("takes the recorded message ids of every generation, leaving an unrelated thread whole", async () => {
        await seedGenerations();
        const history = createThreadHistory(pool);
        for (const threadId of [...GENERATIONS, "unrelated"]) {
            (
                await history.appendTurn(threadId, {
                    modelMessages: [
                        { role: "user", content: [{ type: "text", text: "hi" }] },
                        { role: "assistant", content: [{ type: "text", text: "hello" }] },
                    ],
                    displayMessages: [
                        { id: `user-${threadId}`, role: "user", parts: [{ type: "text", text: "hi", state: "done" }] },
                        { id: `assistant-${threadId}`, role: "assistant", parts: [{ type: "text", text: "hello", state: "done" }] },
                    ],
                })
            )._unsafeUnwrap();
        }
        const recordedCount = async (threadId: string): Promise<number> => {
            const { rows } = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM cortex_message_ids WHERE thread_id = $1", [threadId]);
            return Number(presentAt(rows, 0).count);
        };
        for (const threadId of [...GENERATIONS, "unrelated"]) expect(await recordedCount(threadId)).toBe(2);

        (await store.purgeThread("root"))._unsafeUnwrap();

        for (const threadId of GENERATIONS) expect(await recordedCount(threadId)).toBe(0);
        expect(await recordedCount("unrelated")).toBe(2);
    });

    it("takes only the named descendant's own subtree", async () => {
        await seedGenerations();
        await appendTurnsToEveryThread();

        (await store.purgeThread("child"))._unsafeUnwrap();

        expect(await threadRowCount("child")).toBe(0);
        expect(await messageCount("child")).toBe(0);
        expect(await threadRowCount("grandchild")).toBe(0);
        expect(await messageCount("grandchild")).toBe(0);
        // The walk descends and never climbs: the ancestor keeps its row, its
        // transcript and its parent edge, and so does the thread beside it.
        expect(await threadRowCount("root")).toBe(1);
        expect(await messageCount("root")).toBe(2);
        expect((await storedThread("root")).title).toBe("Root");
        expect(await threadRowCount("unrelated")).toBe(1);
        expect(await messageCount("unrelated")).toBe(2);
    });

    it("takes the kept tool outputs of a thread and its child, and leaves the kept text of a run", async () => {
        await seedGenerations();
        await keepText("to_root", "root");
        await keepText("to_child", "child");
        await keepText("to_run");

        (await store.purgeThread("root"))._unsafeUnwrap();

        expect(await keptCount("to_root")).toBe(0);
        expect(await keptCount("to_child")).toBe(0);
        expect(await keptCount("to_run")).toBe(1);
    });

    it("gives back the parent and both of its children", async () => {
        (await store.createThread({ userId: "u-1", threadId: "parent", analysisId: ANALYSIS_A, title: "Parent" }))._unsafeUnwrap();
        (
            await store.createThread({ userId: "u-1", threadId: "left", analysisId: ANALYSIS_A, title: "Left", parentThreadId: "parent", parentSeq: 2 })
        )._unsafeUnwrap();
        (
            await store.createThread({ userId: "u-1", threadId: "right", analysisId: ANALYSIS_A, title: "Right", parentThreadId: "parent", parentSeq: 4 })
        )._unsafeUnwrap();

        const erased = (await store.purgeThread("parent"))._unsafeUnwrap();

        // The store promises no order, thus the assertion sorts before it compares.
        expect([...erased].sort()).toEqual(["left", "parent", "right"]);
    });

    it("gives back one id for every generation it erased", async () => {
        await seedGenerations();
        await appendTurnsToEveryThread();

        const erased = (await store.purgeThread("root"))._unsafeUnwrap();

        // The value must reach the depth the rows go to. The unrelated thread
        // keeps its row, thus its id must stay out of the array.
        expect([...erased].sort()).toEqual([...GENERATIONS].sort());
    });

    it("leaves every generation whole when the subtree delete fails partway", async () => {
        await seedGenerations();
        for (const threadId of [...GENERATIONS, "unrelated"]) {
            (
                await createThreadHistory(pool).appendTurn(threadId, {
                    modelMessages: [
                        { role: "user", content: [{ type: "text", text: "hi" }] },
                        { role: "assistant", content: [{ type: "text", text: "hello" }] },
                    ],
                    displayMessages: [
                        { id: `user-${threadId}`, role: "user", parts: [{ type: "text", text: "hi", state: "done" }] },
                        { id: `assistant-${threadId}`, role: "assistant", parts: [{ type: "text", text: "hello", state: "done" }] },
                    ],
                })
            )._unsafeUnwrap();
        }
        for (const threadId of GENERATIONS) await keepText(`to_${threadId}`, threadId);

        // The messages statement sweeps the whole subtree before the rows statement
        // runs, so a failure on the second one is the widest partway state the shared
        // transaction has to undo: three generations of transcript already deleted.
        // A rollback that recovered only the named thread would leave the descendants
        // stripped of their messages while their rows still stood.
        await pool.query(`CREATE FUNCTION boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated delete failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query("CREATE TRIGGER boom_trg BEFORE DELETE ON cortex_analysis_threads FOR EACH ROW EXECUTE FUNCTION boom()");

        expect((await store.purgeThread("root"))._unsafeUnwrapErr()).toMatchObject({ op: "thread-store.purgeThread.thread" });

        for (const threadId of GENERATIONS) {
            expect(await threadRowCount(threadId)).toBe(1);
            expect(await messageCount(threadId)).toBe(2);
            expect(await keptCount(`to_${threadId}`)).toBe(1);
            expect(await messageIdCount(threadId)).toBe(2);
        }
    });
});

describe("listThreads gives the page state of each report", () => {
    const reports = () => createReportVersionStore({ pool });
    const sessions = () => createReportSessionStateStore({ pool });

    async function seedReport(threadId: string): Promise<void> {
        (await store.createThread({ userId: "u-1", threadId, analysisId: ANALYSIS_A, type: "report" }))._unsafeUnwrap();
    }

    beforeEach(async () => {
        (await upsertAnalysis(pool, ANALYSIS_A, null))._unsafeUnwrap();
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
            await createReportSessionRuntime({ pool }).gateway.saveRenderedView("r-rendered", { hash: "sha256:rendered", view: emptyView }, validDraftDocument),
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

describe("purgeThread gives the analysis each ledger row that the subtree owns", () => {
    type OwnedRow = { path: string; role: string; owner_kind: string; owner_id: string | null; source_run: string | null };

    async function sessionRows(): Promise<OwnedRow[]> {
        const { rows } = await pool.query<OwnedRow>(
            "SELECT path, role, owner_kind, owner_id, source_run FROM cortex_artifacts WHERE analysis_id = $1 ORDER BY path",
            [ANALYSIS_A],
        );
        return rows;
    }

    async function seedSubtree(): Promise<void> {
        (await upsertAnalysis(pool, ANALYSIS_A, null))._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "c-1", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        (
            await store.createThread({ userId: "u-1", threadId: "r-1", analysisId: ANALYSIS_A, type: "report", parentThreadId: "c-1", parentSeq: 0 })
        )._unsafeUnwrap();
        (await store.createThread({ userId: "u-1", threadId: "c-2", analysisId: ANALYSIS_A }))._unsafeUnwrap();
        for (const [threadId, path] of [
            ["c-1", "conversation-sessions/c-1/scripts/a.js"],
            ["c-1", "notes/summary.md"],
            ["r-1", "report-sessions/r-1/derived/by_group.csv"],
            ["c-2", "conversation-sessions/c-2/scripts/b.js"],
        ] as const) {
            (
                await upsertSessionArtifact(pool, { analysisId: ANALYSIS_A, path, hash: `sha256:${threadId}`, size: 1, owner: { kind: "thread", threadId } })
            )._unsafeUnwrap();
        }
        (
            await upsertSessionArtifact(pool, { analysisId: ANALYSIS_A, path: "notes/shared.md", hash: "sha256:a", size: 1, owner: { kind: "analysis" } })
        )._unsafeUnwrap();
        (
            await upsertArtifacts(pool, [
                {
                    resourceId: ANALYSIS_A,
                    path: "runs/r/s/output/x.csv",
                    hash: "sha256:x",
                    size: 1,
                    role: "step_output",
                    sourceStep: "s",
                    sourceRun: "r",
                    fileType: null,
                    template: null,
                },
            ])
        )._unsafeUnwrap();
    }

    it("keeps each row of an erased thread with the analysis as its owner, and keeps the others", async () => {
        await seedSubtree();

        (await store.purgeThread("c-1"))._unsafeUnwrap();

        expect(await sessionRows()).toEqual([
            { path: "conversation-sessions/c-1/scripts/a.js", role: "step_output", owner_kind: "analysis", owner_id: null, source_run: null },
            { path: "conversation-sessions/c-2/scripts/b.js", role: "step_output", owner_kind: "thread", owner_id: "c-2", source_run: null },
            { path: "notes/shared.md", role: "step_output", owner_kind: "analysis", owner_id: null, source_run: null },
            { path: "notes/summary.md", role: "step_output", owner_kind: "analysis", owner_id: null, source_run: null },
            { path: "report-sessions/r-1/derived/by_group.csv", role: "step_output", owner_kind: "analysis", owner_id: null, source_run: null },
            { path: "runs/r/s/output/x.csv", role: "step_output", owner_kind: "run", owner_id: null, source_run: "r" },
        ]);
    });

    it("gives the analysis a thread row that a replica of a release with no owner column gave a run", async () => {
        await seedSubtree();
        const path = "report-sessions/r-1/derived/taken.csv";
        await pool.query(
            `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, source_step, source_run, owner_kind, owner_id, created_at)
             VALUES ($1, $2, 'sha256:old', 3, 'step_output', 's', 'r', 'thread', 'r-1', '2026-10-01T00:00:00.000Z')`,
            [ANALYSIS_A, path],
        );

        (await store.purgeThread("c-1"))._unsafeUnwrap();

        expect((await sessionRows()).filter((row) => row.path === path)).toEqual([
            { path, role: "step_output", owner_kind: "analysis", owner_id: null, source_run: "r" },
        ]);
    });

    it("keeps each session row when the purge fails partway", async () => {
        await seedSubtree();
        const before = await sessionRows();
        await pool.query(`CREATE FUNCTION boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated delete failure'; END; $$ LANGUAGE plpgsql`);
        await pool.query("CREATE TRIGGER boom_trg BEFORE DELETE ON cortex_analysis_threads FOR EACH ROW EXECUTE FUNCTION boom()");

        expect((await store.purgeThread("c-1"))._unsafeUnwrapErr()).toMatchObject({ op: "thread-store.purgeThread.thread" });

        expect(await sessionRows()).toEqual(before);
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
        const thread = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect(thread).toMatchObject({ analysisId: ANALYSIS_A, userId: "u1", threadType: "conversation", title: null, parentThreadId: null, deletedAt: null });
        expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual([thread.threadId]);
    });

    it("gives the same thread to a second call", async () => {
        const first = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        const second = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect(second.threadId).toBe(first.threadId);
        expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual([first.threadId]);
    });

    it("gives the conversation of the person with the newest update time", async () => {
        (await store.createThread({ threadId: "c-old", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "c-new", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        await pool.query("UPDATE cortex_analysis_threads SET updated_at = now() - interval '1 hour' WHERE thread_id = 'c-old'");
        await pool.query("UPDATE cortex_analysis_threads SET updated_at = now() WHERE thread_id = 'c-new'");

        const thread = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

        expect(thread.threadId).toBe("c-new");
        expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual(["c-new", "c-old"]);
    });

    it("makes a new thread when only the threads of other persons, other types, and archived threads exist", async () => {
        (await store.createThread({ threadId: "c-u2", analysisId: ANALYSIS_A, userId: "u2" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "r-u1", analysisId: ANALYSIS_A, userId: "u1", type: "report" }))._unsafeUnwrap();
        (await store.createThread({ threadId: "c-archived", analysisId: ANALYSIS_A, userId: "u1" }))._unsafeUnwrap();
        (await store.archiveThread("c-archived"))._unsafeUnwrap();
        (await store.createThread({ threadId: "c-other-analysis", analysisId: ANALYSIS_B, userId: "u1" }))._unsafeUnwrap();

        const thread = (await store.resolveConversationThread(ANALYSIS_A, "u1"))._unsafeUnwrap();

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

            const ids = new Set((await calls).map((thread) => thread.threadId));
            expect(ids.size).toBe(1);
            expect(await conversationIdsOf(ANALYSIS_A, "u1")).toEqual([...ids]);
        } finally {
            await blocker.query("ROLLBACK");
            blocker.release();
        }
    });
});
