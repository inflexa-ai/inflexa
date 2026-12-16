/**
 * Conversation thread metadata store — the harness's owned `ThreadStore`.
 *
 * The analysis-scope, ownership, listing, and title that the harness
 * `messages` table (`thread-history.ts`) deliberately lacks. One row per
 * conversation thread in `cortex_analysis_threads`, keyed by the
 * UI-generated `thread_id` (a random UUID — an analysis has many threads).
 *
 * Scope (see the harness-thread-store spec): conversation threads only. Like `thread-history.ts`,
 * the vocabulary is conversation-shaped on purpose — reaching for it inside
 * a workflow step feels immediately wrong.
 *
 * A thread may name another as its parent, so the rows under one analysis form
 * a forest rather than a flat list. The three lifecycle verbs each answer that
 * edge differently, and the differences are the substance of this module.
 *
 * `archiveThread` is recoverable: it stamps `deleted_at` on the named thread
 * and on every descendant, and because `getThread` and the default
 * `listThreads` filter `deleted_at IS NULL` an archived thread is
 * indistinguishable from an absent one while its row and every one of its
 * `messages` rows stay in storage. `unarchiveThread` clears the stamp on ONE
 * row and the thread reads as it did; a listing widened with `includeArchived`
 * is the only way to obtain the id it takes, so the recovery is reachable by a
 * host that holds no thread ids it obtained elsewhere.
 * `purgeThread` is not recoverable: it removes the `messages` rows, the recorded
 * message ids, the turn records, the report session-state rows, the kept tool outputs, and the metadata rows of the whole subtree in one
 * transaction, so a failure partway leaves them all — never a thread stripped of
 * its transcript, nor a transcript with nothing naming it. It is the thread-scoped member of this package's
 * reclamation vocabulary — `purgeAnalysis` reclaims an analysis's whole
 * persisted footprint, `purgeThread` one subtree's.
 *
 * The directory of a report session takes the name of its thread id. Thus
 * `purgeThread` gives back the ids that it erased, because a host that reclaims
 * those directories has no other source for the set.
 *
 * A purge creates no orphan of its own, but it is NOT serialized against a
 * concurrent `appendTurn`: `messages` carries no foreign key to
 * `cortex_analysis_threads`, and the append deliberately tolerates a missing
 * metadata row. A turn committing after the purge therefore persists messages
 * under a `thread_id` that no longer resolves to an analysis, leaving them
 * unreachable by any later thread- or analysis-scoped reclamation. Stop writes
 * to every thread in the subtree — unbind each from any live conversation —
 * before purging its root; this store cannot observe a host's in-flight turns,
 * so it does not enforce that.
 *
 * The artifact ledger has the same race. A session write that commits after the
 * purge, or the purge of a replica of a release with no owner of an artifact,
 * leaves a row that a thread id with no thread owns. No later purge of a thread
 * reaches that row, and only the delete of its folder or the purge of its
 * analysis removes it.
 */

import { randomUUID } from "node:crypto";

import { type ResultAsync, errAsync, okAsync } from "neverthrow";

import { type DbError, type Connectable, tryMutation, tryQuery, withTransaction } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import type { DomainError } from "../lib/result.js";
import type { Querier } from "../state/db.js";
import { waitForMessageIdBackfill } from "./message-ids.js";
import { appendTurnIn, type ConversationTurn } from "./thread-history.js";

/**
 * The kind of session a thread holds. `conversation` is the analysis
 * conversation the product has always had; `report` is a report session spawned
 * from one.
 *
 * The set is closed rather than free-form because a thread's type is what
 * selects the agent that runs it. That resolution is a separate capability, and
 * it can only be exhaustive over a membership something can enumerate — a
 * free-form column pushes an unmatched value into a fallback no reader has the
 * list to write.
 *
 * The array is the single declaration and the union is derived from it, so the
 * run-time check `createThread` needs — for a value that reached the store from
 * outside the compiler's reach — cannot drift from the type callers program
 * against.
 */
const THREAD_TYPES = ["conversation", "report", "planner", "analogy", "run", "step"] as const;

export type ThreadType = (typeof THREAD_TYPES)[number];

function isThreadType(value: string): value is ThreadType {
    return THREAD_TYPES.some((known) => known === value);
}

/** One conversation thread's metadata, as returned by the store. */
export type Thread = {
    readonly threadId: string;
    readonly analysisId: string;
    readonly title: string | null;
    /** Which kind of session this row holds. A thread created without one is a `conversation`. */
    readonly threadType: ThreadType;
    /** The thread this one was spawned from — `null` on a thread that stands on its own. */
    readonly parentThreadId: string | null;
    /**
     * The parent's `messages.seq` at the moment of the spawn: the frozen point
     * in the parent's transcript this thread was built on. `null` exactly when
     * `parentThreadId` is — half the pair names nothing a consumer can resolve.
     *
     * It records the spawn point, not a promise that the prefix still reads the
     * same: `retractLastTurn` can cut the parent's tail behind an anchor, so a
     * reader must treat an anchor past the parent's current end as a normal
     * state rather than a corruption.
     */
    readonly parentSeq: number | null;
    readonly createdAt: Date;
    readonly updatedAt: Date;
    /**
     * The archive tombstone — `null` on a live thread, the moment it left view
     * on an archived one. Required rather than optional: a row is always one or
     * the other, so a caller listing archived threads has no `undefined` case to
     * fall through and render a tombstoned conversation as live.
     */
    readonly deletedAt: Date | null;
    /** The id of the model that the thread runs on. `null`: the model of the host. */
    readonly model: string | null;
    /** The user id of the person who owns the thread. Only this person writes into it. */
    readonly userId: string;
    /**
     * The project of the scope of the last turn that a person opened, or of the parent of an instance thread. A turn
     * that no person opens builds its scope from it. `null`: no person opened a turn of the thread since the record.
     */
    readonly projectId: string | null;
};

export type CreateThreadInput = {
    readonly threadId: string;
    readonly analysisId: string;
    readonly title?: string | null;
    /** Omitted is `conversation` — what a thread is when nothing says otherwise. The store refuses a value outside the closed set at runtime: an untyped caller (a JSON body across a package boundary) can hand in any string, and `unknown_thread_type` is the declared refusal for it. */
    readonly type?: string;
    /**
     * The thread this one is spawned from. It must belong to the same analysis
     * as the child; whether it exists at all is the foreign key's verdict, not
     * this store's.
     */
    readonly parentThreadId?: string;
    /**
     * The parent's `messages.seq` at the spawn. Supply it with `parentThreadId`
     * or neither: the two are one fact — which transcript, and how much of it —
     * and either half alone describes no place.
     */
    readonly parentSeq?: number;
    /**
     * The first turn of the new thread. The row and the turn commit in one
     * transaction. A create that finds the row already there writes no turn,
     * thus a second create with the same id gives the thread with one turn.
     */
    readonly firstTurn?: ConversationTurn;
    /** The user id of the person who owns the thread. A create that finds the row keeps the stored value. */
    readonly userId: string;
};

/**
 * A create the store refuses on its own, before any row is written. Distinct
 * from `DbError`: nothing failed at the driver — the request described a thread
 * the store will not write, and each variant carries the identifiers that say
 * which values disagreed.
 *
 * Only the rules the store enforces itself live here. A `parentThreadId` naming
 * no row is not one of them: the foreign key refuses that insert and
 * `tryMutation` classifies the refusal as the `constraint_violation` variant of
 * `DbError`.
 */
export type ThreadInputError =
    | {
          readonly type: "parent_analysis_mismatch";
          readonly op: string;
          readonly threadId: string;
          readonly analysisId: string;
          readonly parentThreadId: string;
          readonly parentAnalysisId: string;
      }
    | {
          readonly type: "parent_anchor_unpaired";
          readonly op: string;
          readonly threadId: string;
          readonly parentThreadId: string | null;
          readonly parentSeq: number | null;
      }
    | {
          readonly type: "unknown_thread_type";
          readonly op: string;
          readonly threadId: string;
          readonly threadType: string;
      };

// ThreadInputError is a `DomainError` (string `type`) — the compile-time check
// keeps it inside the cross-subsystem error vocabulary.
type _AssertDomainError = ThreadInputError extends DomainError ? true : never;
const _assertDomainError: _AssertDomainError = true;

export type ListThreadsInput = {
    readonly analysisId: string;
    readonly page?: number;
    readonly perPage?: number;
    /**
     * Widen the listing to archived threads alongside live ones. It widens, it
     * does not switch: a caller wanting only the archived rows filters the
     * result on `deletedAt`, which an archived-only listing could not be
     * widened back out of.
     */
    readonly includeArchived?: boolean;
    /**
     * Narrow to one kind of session, exact match. Omitting it narrows NOTHING —
     * a caller that supplies no filter receives every type, which is what a
     * session picker wants: a user browsing an analysis expects to reach a
     * report session directly.
     *
     * That is the opposite polarity to `includeArchived`, which widens a listing
     * that is narrow by default, and the difference is deliberate. An archived
     * thread is hidden state — showing it takes an explicit ask. A report
     * session is not hidden state, so nothing has to ask for it.
     */
    readonly type?: ThreadType;
    /** Narrow to one thread's direct children, exact match. Same polarity as `type`: omitting it narrows nothing. */
    readonly parentThreadId?: string;
    /** Narrow to the threads that one person opened, exact match. It narrows the count and the page alike. Omitting it narrows nothing. */
    readonly userId?: string;
};

export type ListRecentThreadsInput = {
    /** The most threads to give. It clamps to 1 to 200, the bounds of a page of `listThreads`. */
    readonly limit: number;
    /** Narrow to one kind of session, exact match. Omitting it narrows nothing. */
    readonly type?: ThreadType;
    /** Narrow to the threads of these analyses. An empty list gives an empty result and sends no query. Omitting it narrows nothing. */
    readonly analysisIds?: readonly string[];
    /** Narrow to the threads that one person opened, exact match. Omitting it narrows nothing. */
    readonly userId?: string;
};

/**
 * The page of a report session. `recorded` wins over `draft`, because a recorded report keeps its draft row.
 * `rendered` is true when a preview rendered a page of the draft, and it stays true when the draft changes later. It is
 * the marker of the render, not a check of the disk, thus a request for the page can still find no page.
 * `recordedAt` is the time of the newest record of the version, or its `created_at` when no record stamped one.
 */
export type ReportPageState =
    | { readonly state: "none" }
    | { readonly state: "draft"; readonly rendered: boolean }
    | { readonly state: "recorded"; readonly versionId: string; readonly recordedAt: Date };

/** A thread of a listing. `reportPage` is `null` for a thread that is not a `report`. */
export type ListedThread = Thread & { readonly reportPage: ReportPageState | null };

export type ThreadPage = {
    readonly threads: ListedThread[];
    readonly total: number;
    readonly page: number;
    readonly perPage: number;
    readonly hasMore: boolean;
};

export type ThreadStore = {
    /**
     * Create a thread row. Idempotent on `thread_id` — a second create for an
     * existing id is a no-op that preserves the existing row (including its
     * `created_at`) and reads none of the supplied type, parent, or anchor. A
     * caller that needs those persisted compares them against the returned row.
     * Returns the live row.
     *
     * Refused with a `ThreadInputError`, no row written: a parent belonging to
     * another analysis, a parent supplied without its anchor or an anchor
     * without its parent, and a type outside the closed set. A parent naming no
     * row is the foreign key's refusal and arrives as a `DbError`.
     */
    createThread(input: CreateThreadInput): ResultAsync<Thread, DbError | ThreadInputError>;
    /** The live thread by id, or `null` if absent or archived. */
    getThread(threadId: string): ResultAsync<Thread | null, DbError>;
    /**
     * A rename by a person. Set the title and `title_set_by_user`, thus no
     * automatic title replaces it. Bumps `updated_at` forward — never behind the
     * stamp the row already carries. No-op on a missing/archived row.
     */
    updateTitle(threadId: string, title: string): ResultAsync<Thread | null, DbError>;
    /**
     * An automatic title. Set the title only while no person set one, with the
     * same forward-only bump as `updateTitle`. `null` when the row is missing,
     * archived, or titled by a person.
     */
    setAutoTitle(threadId: string, title: string): ResultAsync<Thread | null, DbError>;
    /**
     * Set the model of the thread, or `null` for the model of the host. A change of the model is no activity of the
     * thread, thus `updated_at` stays. `null` when the row is missing or archived.
     */
    setModel(threadId: string, model: string | null): ResultAsync<Thread | null, DbError>;
    /**
     * Soft-delete the subtree: stamp `deleted_at` on the named thread and on
     * every descendant reachable through `parent_thread_id`, at any depth, so a
     * hidden thread never leaves a visible child behind. Every row and every one
     * of their messages remain, and any thread in the subtree that was already
     * archived keeps the stamp it got the first time.
     */
    archiveThread(threadId: string): ResultAsync<void, DbError>;
    /**
     * Clear `deleted_at` on the named thread ALONE, returning it and its
     * messages to view exactly as they read before the archive; every descendant
     * is left as it was found. No-op on a live or absent thread.
     *
     * The asymmetry against `archiveThread` is what keeps the schema honest. A
     * symmetric cascade would restore a child the user had archived on its own
     * beforehand, so a row would have to record whether a cascade or a
     * deliberate action set its tombstone — a fourth column carrying nothing
     * else. With the asymmetry no row needs that distinction, and every archived
     * thread is recovered the same way: by naming it, which a listing widened
     * with `includeArchived` supplies.
     */
    unarchiveThread(threadId: string): ResultAsync<void, DbError>;
    /**
     * Reclaim the subtree's whole footprint: the named thread, every descendant
     * reachable through `parent_thread_id` at any depth, and the `messages` rows
     * and the turn records of every one of them, removed together in one transaction. Unrecoverable — no
     * thread row, message, or turn record survives. The ledger rows of the files that the threads own stay, with the
     * analysis as their owner, because the store removes no file: a host that removes a folder of a session also deletes
     * its rows. Until then, the path of each row under `conversation-sessions/<id>/` or `report-sessions/<id>/` keeps
     * the erased thread id. A session write that commits after the purge can leave a row that an erased thread owns
     * (see the race above). A `thread_id` with no row succeeds as a no-op.
     *
     * The value holds the id of each thread that the purge erased, the named one
     * and every descendant, in no promised order. A purge that erases nothing
     * gives back an empty array. The directory of a report session takes the
     * name of its thread id, thus a host that reclaims those directories has no
     * other source for the set that went.
     */
    purgeThread(threadId: string): ResultAsync<readonly string[], DbError>;
    /**
     * Threads for one analysis, newest-updated first, paginated. Live threads
     * only unless `includeArchived` widens the set, and every type under every
     * parent unless `type` / `parentThreadId` narrow it; `total` and `hasMore`
     * always describe whichever set the page was drawn from.
     */
    listThreads(input: ListThreadsInput): ResultAsync<ThreadPage, DbError>;
    /**
     * The newest live threads over every analysis, newest-updated first, with
     * `thread_id` breaking a tie in ascending order. One statement that walks
     * the live-row index on the update time. `type` narrows the result, and an
     * archived thread is never in it.
     */
    listRecentThreads(input: ListRecentThreadsInput): ResultAsync<Thread[], DbError>;
    /**
     * The conversation of one person in one analysis: the newest live `conversation` thread of that person, by
     * `updated_at`, with no change. When none exists, a new one with a random id and no title. Concurrent calls for one
     * pair give one thread, because the table has no unique key on the pair and the call serializes on an advisory lock. The
     * read after the lock sees the commit of the call before it only at the isolation level READ COMMITTED, the Postgres default.
     */
    resolveConversationThread(analysisId: string, userId: string): ResultAsync<Thread, DbError>;
};

type ThreadRow = {
    readonly thread_id: string;
    readonly analysis_id: string;
    readonly title: string | null;
    /**
     * The column is plain text with a default; the narrower type here is honest
     * for every row this store wrote, because `createThread` checks the value
     * against the closed set before the insert.
     */
    readonly thread_type: ThreadType;
    readonly parent_thread_id: string | null;
    /**
     * Text, not a number: the anchor is a bigint, which the driver hands back as
     * a string so a value past 2^53 crosses the wire intact. Every read projects
     * it `::text`, so the shape here does not depend on how the pool's type
     * parsers happen to be configured, and `toThread` is the single place it
     * becomes the `number` the public value carries.
     */
    readonly parent_seq: string | null;
    readonly created_at: Date;
    readonly updated_at: Date;
    readonly deleted_at: Date | null;
    readonly model: string | null;
    readonly user_id: string;
    readonly project_id: string | null;
};

/**
 * The projection every read of a thread row shares. Fixed text, never caller
 * input, and written once so no statement can return a row that is short a
 * column `toThread` reads — a gap that would surface as an `undefined` field on
 * a `Thread`, not as a failure.
 */
const THREAD_COLUMNS =
    "thread_id, analysis_id, title, thread_type, parent_thread_id, parent_seq::text AS parent_seq, created_at, updated_at, deleted_at, model, user_id, project_id";

/**
 * The named thread plus every descendant reachable through `parent_thread_id`,
 * at any depth. Fixed text taking the thread id as `$1`, and the single
 * definition the subtree statements share, so archive and purge cannot come to
 * walk to different depths.
 *
 * `UNION`, not `UNION ALL`: deduplicating against the rows already collected
 * makes the walk terminate even if a row ever came to name an ancestor as its
 * parent — a shape no write path here produces, and one the column does not
 * forbid either.
 */
const SUBTREE_CTE = `WITH RECURSIVE subtree(thread_id) AS (
     SELECT thread_id FROM cortex_analysis_threads WHERE thread_id = $1
     UNION
     SELECT child.thread_id
       FROM cortex_analysis_threads child
       JOIN subtree ON child.parent_thread_id = subtree.thread_id
   )`;

type ListedThreadRow = ThreadRow & {
    readonly report_version_id: string | null;
    readonly report_recorded_at: Date | null;
    readonly report_has_draft: boolean;
    readonly report_is_rendered: boolean;
};

function toListedThread(row: ListedThreadRow): ListedThread {
    return { ...toThread(row), reportPage: reportPageOf(row) };
}

function reportPageOf(row: ListedThreadRow): ReportPageState | null {
    if (row.thread_type !== "report") return null;
    if (row.report_version_id !== null && row.report_recorded_at !== null) {
        return { state: "recorded", versionId: row.report_version_id, recordedAt: row.report_recorded_at };
    }
    return row.report_has_draft ? { state: "draft", rendered: row.report_is_rendered } : { state: "none" };
}

function toThread(row: ThreadRow): Thread {
    return {
        threadId: row.thread_id,
        analysisId: row.analysis_id,
        title: row.title,
        threadType: row.thread_type,
        parentThreadId: row.parent_thread_id,
        parentSeq: row.parent_seq === null ? null : Number(row.parent_seq),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        deletedAt: row.deleted_at,
        model: row.model,
        userId: row.user_id,
        projectId: row.project_id,
    };
}

const DEFAULT_PER_PAGE = 100;
const MAX_PER_PAGE = 200;

/**
 * Create a `ThreadStore` bound to a Postgres pool — a factory closure
 * capturing `pool` (dependency injection per the harness-durable-runtime spec). The
 * `cortex_analysis_threads` table is provisioned by the state-init DDL.
 */
/** What this module reads of the pool: the direct `query` plus the transactional `connect`. */
type ThreadStorePool = Querier & Connectable;

export function createThreadStore(pool: ThreadStorePool): ThreadStore {
    /**
     * The parent's own analysis scope, or `null` when no such row exists.
     *
     * Absence is deliberately not a verdict here: a `parentThreadId` naming no
     * row falls through to the insert, where the foreign key refuses it and
     * `tryMutation` classifies that refusal as the `constraint_violation`
     * variant of `DbError`. Pre-empting the constraint with an existence query
     * would buy a round trip and a window between the check and the insert in
     * which the parent could vanish, for a verdict the constraint already
     * reaches on its own.
     *
     * The lookup does not filter `deleted_at IS NULL`: an archived parent is a
     * real row holding a real transcript, so a child anchored into it is
     * describing something that exists.
     */
    function parentAnalysisOf(parentThreadId: string): ResultAsync<string | null, DbError> {
        return tryQuery("thread-store.createThread.parentScope", () =>
            pool.query<{ analysis_id: string }>("SELECT analysis_id FROM cortex_analysis_threads WHERE thread_id = $1", [parentThreadId]),
        ).map(({ rows }) => rows[0]?.analysis_id ?? null);
    }

    /**
     * The write itself, past the rules the store enforces before it.
     *
     * Idempotency wins over everything the caller supplied: `ON CONFLICT
     * (thread_id) DO NOTHING` short-circuits before any constraint is evaluated
     * and reads no supplied parent, so a repeat create returns the existing row
     * unchanged — even one naming a parent that does not exist. A caller that
     * needs its type, parent, or anchor persisted compares them against the
     * returned row.
     */
    function insertThread(input: CreateThreadInput): ResultAsync<Thread, DbError> {
        const { firstTurn } = input;
        if (firstTurn === undefined) return insertRow(pool, input).map(({ thread }) => thread);
        return withTransaction(pool, "thread-store.createThread", (client) =>
            insertRow(client, input).andThen(({ thread, inserted }) =>
                inserted ? appendTurnIn(client, thread.threadId, firstTurn).map(() => thread) : okAsync<Thread, DbError>(thread),
            ),
        );
    }

    function insertRow(querier: Querier, input: CreateThreadInput): ResultAsync<{ thread: Thread; inserted: boolean }, DbError> {
        return tryMutation("thread-store.createThread.insert", () =>
            querier.query<ThreadRow>(
                `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, thread_type, parent_thread_id, parent_seq, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (thread_id) DO NOTHING
         RETURNING ${THREAD_COLUMNS}`,
                [
                    input.threadId,
                    input.analysisId,
                    input.title ?? null,
                    input.type ?? "conversation",
                    input.parentThreadId ?? null,
                    input.parentSeq ?? null,
                    input.userId,
                ],
            ),
        ).andThen(({ rows }) => {
            if (rows[0]) return okAsync<{ thread: Thread; inserted: boolean }, DbError>({ thread: toThread(rows[0]), inserted: true });
            // Row already existed — ON CONFLICT DO NOTHING returns nothing. Read it
            // back (it may be archived; return it regardless so the caller sees
            // the existing row's identity).
            return tryQuery("thread-store.createThread.readback", () =>
                querier.query<ThreadRow>(`SELECT ${THREAD_COLUMNS} FROM cortex_analysis_threads WHERE thread_id = $1`, [input.threadId]),
            ).map(({ rows: existing }) => ({ thread: toThread(presentFirst(existing, "the thread row read back")), inserted: false }));
        });
    }

    function createThread(input: CreateThreadInput): ResultAsync<Thread, DbError | ThreadInputError> {
        // Widened on purpose: the compile-time union covers a caller inside this
        // package's type graph, and this check is for the value that reached the
        // store from outside it — across a package boundary, out of a JSON body,
        // off a row some other writer put there.
        const requestedType: string | undefined = input.type;
        if (requestedType !== undefined && !isThreadType(requestedType)) {
            return errAsync({
                type: "unknown_thread_type",
                op: "thread-store.createThread",
                threadId: input.threadId,
                threadType: requestedType,
            });
        }

        const parentThreadId = input.parentThreadId ?? null;
        const parentSeq = input.parentSeq ?? null;
        // Both halves of the edge or neither: the anchor is the point in the
        // parent's transcript this thread was spawned from, and an edge without
        // one leaves a consumer no way to tell which prefix of the parent the
        // child stands on. Every rule below is gated on a value being supplied,
        // so a create that names neither reaches none of them and takes the same
        // path a first-turn conversation has always taken.
        if ((parentThreadId === null) !== (parentSeq === null)) {
            return errAsync({
                type: "parent_anchor_unpaired",
                op: "thread-store.createThread",
                threadId: input.threadId,
                parentThreadId,
                parentSeq,
            });
        }

        if (parentThreadId === null) return insertThread(input);

        // A data-integrity rule, not an authorization one: it keeps a parent edge
        // inside a single analysis, so a subtree walk can never cross into
        // another analysis's rows. The store never compares a caller's request
        // scope against a row.
        return parentAnalysisOf(parentThreadId).andThen((parentAnalysisId): ResultAsync<Thread, DbError | ThreadInputError> => {
            if (parentAnalysisId !== null && parentAnalysisId !== input.analysisId) {
                return errAsync({
                    type: "parent_analysis_mismatch",
                    op: "thread-store.createThread",
                    threadId: input.threadId,
                    analysisId: input.analysisId,
                    parentThreadId,
                    parentAnalysisId,
                });
            }
            return insertThread(input);
        });
    }

    function getThread(threadId: string): ResultAsync<Thread | null, DbError> {
        return tryQuery("thread-store.getThread", () =>
            pool.query<ThreadRow>(
                `SELECT ${THREAD_COLUMNS}
         FROM cortex_analysis_threads
         WHERE thread_id = $1 AND deleted_at IS NULL`,
                [threadId],
            ),
        ).map(({ rows }) => (rows[0] ? toThread(rows[0]) : null));
    }

    function updateTitle(threadId: string, title: string): ResultAsync<Thread | null, DbError> {
        return tryMutation("thread-store.updateTitle", () =>
            pool.query<ThreadRow>(
                // `updated_at` is the listing's activity clock, and a rename is not its
                // only writer — a turn append touches the same column, and a rename that
                // starts before one can still reach the row after it. Taking the LATER of
                // the two makes the bump forward-only, so a rename can never pull the
                // column back behind a stamp the row already carries, no matter which
                // writer set it or how long this statement waited to run. `NOW()` cannot
                // give that: it reads this transaction's START time, not the moment the
                // row is actually written.
                `UPDATE cortex_analysis_threads
         SET title = $2, title_set_by_user = true, updated_at = GREATEST(updated_at, clock_timestamp())
         WHERE thread_id = $1 AND deleted_at IS NULL
         RETURNING ${THREAD_COLUMNS}`,
                [threadId, title],
            ),
        ).map(({ rows }) => (rows[0] ? toThread(rows[0]) : null));
    }

    function setAutoTitle(threadId: string, title: string): ResultAsync<Thread | null, DbError> {
        return tryMutation("thread-store.setAutoTitle", () =>
            pool.query<ThreadRow>(
                `UPDATE cortex_analysis_threads
         SET title = $2, updated_at = GREATEST(updated_at, clock_timestamp())
         WHERE thread_id = $1 AND deleted_at IS NULL AND NOT title_set_by_user
         RETURNING ${THREAD_COLUMNS}`,
                [threadId, title],
            ),
        ).map(({ rows }) => (rows[0] ? toThread(rows[0]) : null));
    }

    function setModel(threadId: string, model: string | null): ResultAsync<Thread | null, DbError> {
        return tryMutation("thread-store.setModel", () =>
            pool.query<ThreadRow>(
                `UPDATE cortex_analysis_threads
         SET model = $2
         WHERE thread_id = $1 AND deleted_at IS NULL
         RETURNING ${THREAD_COLUMNS}`,
                [threadId, model],
            ),
        ).map(({ rows }) => (rows[0] ? toThread(rows[0]) : null));
    }

    function archiveThread(threadId: string): ResultAsync<void, DbError> {
        return tryMutation("thread-store.archiveThread", () =>
            pool.query(
                // The stamp reaches the whole subtree because a hidden thread must
                // not leave a visible child behind — and to any depth, since the
                // column permits a grandchild and a one-level sweep would leave one
                // listed under a parent the user can no longer see.
                //
                // The tombstone guard is what makes a second archive change nothing:
                // the stamp records when a thread left view, and re-stamping it would
                // push that moment forward on every repeat. It sits on the UPDATE and
                // not on the walk, because a walk that stopped at an already-archived
                // child would never reach the live grandchild underneath it.
                //
                // `NOW()` is the transaction's clock, so every row this sweep reaches
                // carries the same stamp — one archive action reads back as one moment.
                //
                // `updated_at` is untouched, for the reason `unarchiveThread` carries:
                // it orders the listing by conversation activity, and moving a thread
                // out of view is not activity.
                `${SUBTREE_CTE}
         UPDATE cortex_analysis_threads
         SET deleted_at = NOW()
         WHERE thread_id IN (SELECT thread_id FROM subtree) AND deleted_at IS NULL`,
                [threadId],
            ),
        ).map(() => undefined);
    }

    function unarchiveThread(threadId: string): ResultAsync<void, DbError> {
        return tryMutation("thread-store.unarchiveThread", () =>
            pool.query(
                // One row, against an archive that sweeps the subtree. The asymmetry
                // is what keeps the schema honest: a symmetric cascade would restore
                // a child the user had archived on its own before the parent was, so
                // a row would have to record whether a cascade or a deliberate action
                // set its tombstone — a fourth column carrying nothing else. With the
                // asymmetry no row carries that distinction, and every archived
                // thread is recovered the same way, by naming it.
                //
                // `updated_at` is untouched on purpose: it orders the listing by
                // conversation activity, and restoring a thread to view is not
                // activity — a restored thread lands back where its last turn left it.
                `UPDATE cortex_analysis_threads
         SET deleted_at = NULL
         WHERE thread_id = $1 AND deleted_at IS NOT NULL`,
                [threadId],
            ),
        ).map(() => undefined);
    }

    function purgeThread(threadId: string): ResultAsync<readonly string[], DbError> {
        // One transaction for every statement: `messages` is attributable to an
        // analysis only by joining through `cortex_analysis_threads`, so a metadata
        // row removed without its messages strands them beyond the reach of any
        // later reclamation. Either the whole set goes or none of it does.
        //
        // The explicit message delete must reach the same depth the database
        // cascade reaches. The cascade on `parent_thread_id` removes a
        // descendant's row recursively, but it cannot touch that descendant's
        // `messages` — no foreign key connects them — so a one-level delete here
        // would strand a grandchild's transcript exactly as a bare cascade strands
        // a child's.
        //
        // The session state of a report thread goes the same way, and for the same
        // reason: `cortex_report_session_state` carries no foreign key to
        // `cortex_analysis_threads` either, so the cascade cannot reach it. Its row
        // holds a whole draft document, and a purged thread can never be composed
        // again, so a row left behind is dead weight until the analysis purge runs.
        // The stored results of its authoring calls go with it, for the same reason.
        //
        // Messages go first, and the thread rows go last: the walk every statement
        // shares reads the very rows the last one removes. Thus a thread delete before
        // the others leaves the subtree unresolvable before a later statement names its
        // transcripts and its drafts.
        //
        // The last statement names the exact set of erased threads through the
        // same walk, thus `RETURNING` is the whole source of the ids. A separate
        // read cannot supply them: before the delete it costs a round trip on a
        // set that can still change, and after it the rows are gone.
        return withTransaction(pool, "thread-store.purgeThread", (client) =>
            waitForMessageIdBackfill(client, "thread-store.purgeThread")
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.messages", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM messages WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.messageIds", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_message_ids WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.turnRecords", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_thread_turns WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.reportSessionState", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_report_session_state WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.authoringResults", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_authoring_results WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                // A kept text of a run names no thread, thus it stays for the analysis purge.
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.toolOutputs", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_tool_outputs WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                // The inbox of a thread, its wake records, its run subscriptions, and its dead letters carry no foreign key either.
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.inboxItems", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_inbox_items WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.inboxItemIds", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_inbox_item_ids WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.threadWakes", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_thread_wakes WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.runSubscriptions", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_run_subscriptions WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.stepWatches", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_step_watches WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.agentDeadLetters", () =>
                        client.query(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_agent_dead_letters WHERE thread_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                // The analysis takes each artifact row that a thread of the subtree owns, and the row stays: the host
                // decides about the bytes, and a file can stay on disk after its session goes. The statement reads the
                // rows of one analysis through an index that leads with `analysis_id`, because no index serves `owner_id`.
                // A thread row that a replica of a release with no owner column gave a run reads as a run row, but its
                // `owner_id` still names the thread, thus the statement does not narrow to the rows with no run.
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.sessionArtifactThreads", () =>
                        client.query(
                            `${SUBTREE_CTE}
         UPDATE cortex_artifacts SET owner_kind = 'analysis', owner_id = NULL
          WHERE analysis_id = (SELECT analysis_id FROM cortex_analysis_threads WHERE thread_id = $1)
            AND owner_kind = 'thread'
            AND owner_id IN (SELECT thread_id FROM subtree)`,
                            [threadId],
                        ),
                    ),
                )
                .andThen(() =>
                    tryMutation("thread-store.purgeThread.thread", () =>
                        client.query<{ thread_id: string }>(
                            `${SUBTREE_CTE}
         DELETE FROM cortex_analysis_threads WHERE thread_id IN (SELECT thread_id FROM subtree)
         RETURNING thread_id`,
                            [threadId],
                        ),
                    ),
                )
                .map(({ rows }) => rows.map((row) => row.thread_id)),
        );
    }

    function listThreads(input: ListThreadsInput): ResultAsync<ThreadPage, DbError> {
        const perPage = Math.min(Math.max(input.perPage ?? DEFAULT_PER_PAGE, 1), MAX_PER_PAGE);
        const page = Math.max(input.page ?? 0, 0);
        const offset = page * perPage;
        // The count and the page are two statements over what has to be one set:
        // a total drawn from a different predicate than the page's would report a
        // size the caller can never page to. Building the row scope once — the
        // fragment AND the values it binds — makes them unable to disagree. Every
        // predicate is fixed text and every value rides as a bound parameter, so
        // no caller string ever reaches the SQL.
        //
        // The widened scope is the one that cannot use the `analysis_id` index,
        // which is partial on `deleted_at IS NULL`: dropping the predicate drops
        // the index with it, so an archived-inclusive listing scans. Deliberate —
        // the live listing is the hot path and keeps its index, while widening is a
        // rare, user-initiated recovery. A deployment that made it routine would
        // want a plain `analysis_id` index beside the partial one, not this listing
        // changed. A listing narrowed by parent is indexed either way: the
        // `parent_thread_id` index carries no predicate, for the subtree walk's sake.
        const scopeValues: unknown[] = [input.analysisId];
        // An agent instance is a thread of an agent, not a session of a person, thus no list of the sessions gives it.
        const predicates = ["analysis_id = $1", "instance_key IS NULL"];
        if (!input.includeArchived) predicates.push("deleted_at IS NULL");
        if (input.type !== undefined) {
            scopeValues.push(input.type);
            predicates.push(`thread_type = $${scopeValues.length}`);
        }
        if (input.parentThreadId !== undefined) {
            scopeValues.push(input.parentThreadId);
            predicates.push(`parent_thread_id = $${scopeValues.length}`);
        }
        if (input.userId !== undefined) {
            scopeValues.push(input.userId);
            predicates.push(`user_id = $${scopeValues.length}`);
        }
        const scope = predicates.join(" AND ");
        // The page's two extra placeholders sit past the scope's, so a filter
        // added to the scope shifts them rather than colliding with them.
        const limitPlaceholder = scopeValues.length + 1;
        const offsetPlaceholder = scopeValues.length + 2;

        return tryQuery("thread-store.listThreads.count", () =>
            pool.query<{ count: string }>(
                `SELECT COUNT(*)::text AS count
         FROM cortex_analysis_threads
         WHERE ${scope}`,
                scopeValues,
            ),
        ).andThen((totalResult) => {
            const total = Number(presentFirst(totalResult.rows, "the thread count row").count);
            // Each lateral join reads one row of a report of the page through the unique key on `thread_id`, and never a
            // JSONB document. `LIMIT 1` keeps the join lateral. A plain join lets the planner hash the whole
            // `cortex_report_session_state` with a sequential scan when that scan costs less than one probe of the key
            // for each row of the page, for example for a page of 200 rows over 50,000 drafts. Then the cost of the
            // page grows with the drafts of every analysis.
            // A join keeps no order of its subquery, thus the outer statement orders the page again.
            // A version with no `recorded_at` has the time of its record in `created_at`.
            return tryQuery("thread-store.listThreads.page", () =>
                pool.query<ListedThreadRow>(
                    `SELECT page.*,
                  version.version_id AS report_version_id,
                  version.recorded_at AS report_recorded_at,
                  COALESCE(session.has_draft, false) AS report_has_draft,
                  COALESCE(session.is_rendered, false) AS report_is_rendered
           FROM (SELECT ${THREAD_COLUMNS}
                   FROM cortex_analysis_threads
                  WHERE ${scope}
                  ORDER BY updated_at DESC, thread_id
                  LIMIT $${limitPlaceholder} OFFSET $${offsetPlaceholder}) AS page
           LEFT JOIN LATERAL (SELECT v.version_id, COALESCE(v.recorded_at, v.created_at) AS recorded_at
                                FROM cortex_report_versions v
                               WHERE page.thread_type = 'report' AND v.thread_id = page.thread_id
                               LIMIT 1) AS version ON true
           LEFT JOIN LATERAL (SELECT s.document IS NOT NULL AS has_draft,
                                     s.rendered_document_hash IS NOT NULL AS is_rendered
                                FROM cortex_report_session_state s
                               WHERE page.thread_type = 'report' AND s.thread_id = page.thread_id
                               LIMIT 1) AS session ON true
           ORDER BY page.updated_at DESC, page.thread_id`,
                    [...scopeValues, perPage, offset],
                ),
            ).map(({ rows }) => ({
                threads: rows.map(toListedThread),
                total,
                page,
                perPage,
                hasMore: offset + rows.length < total,
            }));
        });
    }

    function listRecentThreads(input: ListRecentThreadsInput): ResultAsync<Thread[], DbError> {
        if (input.analysisIds?.length === 0) return okAsync([]);
        const values: unknown[] = [Math.min(Math.max(input.limit, 1), MAX_PER_PAGE)];
        const predicates = ["deleted_at IS NULL", "instance_key IS NULL"];
        if (input.type !== undefined) {
            values.push(input.type);
            predicates.push(`thread_type = $${values.length}`);
        }
        if (input.analysisIds !== undefined) {
            values.push(input.analysisIds);
            predicates.push(`analysis_id = ANY($${values.length}::text[])`);
        }
        if (input.userId !== undefined) {
            values.push(input.userId);
            predicates.push(`user_id = $${values.length}`);
        }
        return tryQuery("thread-store.listRecentThreads", () =>
            pool.query<ThreadRow>(
                `SELECT ${THREAD_COLUMNS}
         FROM cortex_analysis_threads
         WHERE ${predicates.join(" AND ")}
         ORDER BY updated_at DESC, thread_id
         LIMIT $1`,
                values,
            ),
        ).map(({ rows }) => rows.map(toThread));
    }

    function resolveConversationThread(analysisId: string, userId: string): ResultAsync<Thread, DbError> {
        return withTransaction(pool, "thread-store.resolveConversationThread", (client) =>
            // A JSON array encodes the pair without ambiguity, thus ("a:b", "c") and ("a", "b:c") lock different keys.
            // A hash collision with another key only makes the two transactions wait for each other.
            tryQuery("thread-store.resolveConversationThread.lock", () =>
                client.query("SELECT pg_advisory_xact_lock(hashtextextended(json_build_array('conversation', $1::text, $2::text)::text, 0))", [
                    analysisId,
                    userId,
                ]),
            )
                .andThen(() =>
                    tryQuery("thread-store.resolveConversationThread.read", () =>
                        client.query<ThreadRow>(
                            `SELECT ${THREAD_COLUMNS}
         FROM cortex_analysis_threads
         WHERE analysis_id = $1 AND user_id = $2 AND thread_type = 'conversation'
           AND deleted_at IS NULL
         ORDER BY updated_at DESC, thread_id
         LIMIT 1`,
                            [analysisId, userId],
                        ),
                    ),
                )
                .andThen(({ rows }) => {
                    if (rows[0]) return okAsync<Thread, DbError>(toThread(rows[0]));
                    return insertRow(client, { threadId: randomUUID(), analysisId, userId }).map(({ thread }) => thread);
                }),
        );
    }

    return {
        createThread,
        getThread,
        updateTitle,
        setAutoTitle,
        setModel,
        archiveThread,
        unarchiveThread,
        purgeThread,
        listThreads,
        listRecentThreads,
        resolveConversationThread,
    };
}
