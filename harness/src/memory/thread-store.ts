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
 * a forest rather than a flat list.
 *
 * A stored row can carry `deleted_at` from an earlier version. Each read treats
 * that row as absent.
 */

import { randomUUID } from "node:crypto";

import { type ResultAsync, errAsync, okAsync } from "neverthrow";

import { type DbError, type Connectable, type TransactionQuerier, tryMutation, tryQuery, withTransaction } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import type { DomainError } from "../lib/result.js";
import type { Querier } from "../state/db.js";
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
     * The time that an earlier version stored on the row, or `null` on a live thread. Each read treats a row with a
     * time as absent. `createThread` gives an existing row back with it, thus a caller can refuse that thread.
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
    /**
     * Runs in the transaction of the create, after the row and the first turn, and its `err` rolls them back. Only the
     * create that wrote the row runs it.
     */
    readonly also?: (client: TransactionQuerier, thread: Thread) => ResultAsync<void, DbError>;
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
     * Narrow to one kind of session, exact match. Omitting it narrows NOTHING —
     * a caller that supplies no filter receives every type, which is what a
     * session picker wants: a user browsing an analysis expects to reach a
     * report session directly.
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

/** The thread of a call that makes it when it is absent. `created` is true only for the one call that wrote the row, also when two calls race. */
export type MadeThread = { readonly thread: Thread; readonly created: boolean };

export type ThreadStore = {
    /**
     * Create a thread row. Idempotent on `thread_id` — a second create for an
     * existing id is a no-op that preserves the existing row (including its
     * `created_at`) and reads none of the supplied type, parent, or anchor. A
     * caller that needs those persisted compares them against the returned row.
     * Returns the stored row, live or archived, and whether this call wrote it.
     *
     * Refused with a `ThreadInputError`, no row written: a parent belonging to
     * another analysis, a parent supplied without its anchor or an anchor
     * without its parent, and a type outside the closed set. A parent naming no
     * row is the foreign key's refusal and arrives as a `DbError`.
     */
    createThread(input: CreateThreadInput): ResultAsync<MadeThread, DbError | ThreadInputError>;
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
     * Live threads for one analysis, newest-updated first, paginated. Every type
     * under every parent unless `type` / `parentThreadId` narrow it; `total` and
     * `hasMore` always describe the set the page was drawn from.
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
    resolveConversationThread(analysisId: string, userId: string): ResultAsync<MadeThread, DbError>;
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
    function insertThread(input: CreateThreadInput): ResultAsync<MadeThread, DbError> {
        const { firstTurn, also } = input;
        if (firstTurn === undefined && also === undefined) return insertRow(pool, input);
        return withTransaction(pool, "thread-store.createThread", (client) =>
            insertRow(client, input).andThen((made) => {
                const { thread, created } = made;
                if (!created) return okAsync<MadeThread, DbError>(made);
                const writeTurn = (): ResultAsync<void, DbError> =>
                    firstTurn === undefined ? okAsync(undefined) : appendTurnIn(client, thread.threadId, firstTurn);
                return writeTurn()
                    .andThen((): ResultAsync<void, DbError> => also?.(client, thread) ?? okAsync(undefined))
                    .map(() => made);
            }),
        );
    }

    function insertRow(querier: Querier, input: CreateThreadInput): ResultAsync<MadeThread, DbError> {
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
            if (rows[0]) return okAsync<MadeThread, DbError>({ thread: toThread(rows[0]), created: true });
            // Row already existed — ON CONFLICT DO NOTHING returns nothing. Read it
            // back (it may be archived; return it regardless so the caller sees
            // the existing row's identity).
            return tryQuery("thread-store.createThread.readback", () =>
                querier.query<ThreadRow>(`SELECT ${THREAD_COLUMNS} FROM cortex_analysis_threads WHERE thread_id = $1`, [input.threadId]),
            ).map(({ rows: existing }) => ({ thread: toThread(presentFirst(existing, "the thread row read back")), created: false }));
        });
    }

    function createThread(input: CreateThreadInput): ResultAsync<MadeThread, DbError | ThreadInputError> {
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
        // inside a single analysis. The store never compares a caller's request
        // scope against a row.
        return parentAnalysisOf(parentThreadId).andThen((parentAnalysisId): ResultAsync<MadeThread, DbError | ThreadInputError> => {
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
        const scopeValues: unknown[] = [input.analysisId];
        // An agent instance is a thread of an agent, not a session of a person, thus no list of the sessions gives it.
        const predicates = ["analysis_id = $1", "instance_key IS NULL", "deleted_at IS NULL"];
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

    function resolveConversationThread(analysisId: string, userId: string): ResultAsync<MadeThread, DbError> {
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
                    if (rows[0]) return okAsync<MadeThread, DbError>({ thread: toThread(rows[0]), created: false });
                    return insertRow(client, { threadId: randomUUID(), analysisId, userId });
                }),
        );
    }

    return {
        createThread,
        getThread,
        updateTitle,
        setAutoTitle,
        setModel,
        listThreads,
        listRecentThreads,
        resolveConversationThread,
    };
}
