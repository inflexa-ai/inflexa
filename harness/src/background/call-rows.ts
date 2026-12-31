/**
 * The rows of the background calls. A row of the class `memory` belongs to one incarnation of one process, and a
 * lease that the work renews keeps it live. The end of a call writes its terminal state and its inbox item in one
 * transaction, thus a crash leaves both or neither.
 */

import { createHash, randomUUID } from "node:crypto";

import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { putItemWith, type InboxItemInput } from "../inbox/items.js";
import { lockThreadEvents, NEXT_EVENT_SEQ, signalThreads } from "../inbox/thread-events.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";

/** The process: its DBOS executor, and the incarnation of this run of the process. A restart gets a new incarnation. */
export type ProcessIdentity = { readonly executorId: string; readonly incarnation: string };

/** The incarnation of this process. A row of an earlier incarnation of the same executor has no process. */
export const PROCESS_INCARNATION = randomUUID();

/** The lease of a live in-memory call, when the host sets none. The work renews it each third of the lease. */
export const DEFAULT_CALL_LEASE_MS = 60_000;

export type CallState = "running" | "done" | "failed" | "canceled" | "interrupted";

/** The columns of a call that an update ends, which {@link endedCallOf} reads. A thread with no row gives no analysis, and its call still ends. */
const ENDED_COLUMNS = `call_id, short_id, thread_id, turn_id, tool_call_id, tool,
    (SELECT threads.analysis_id FROM cortex_analysis_threads threads WHERE threads.thread_id = cortex_background_calls.thread_id) AS analysis_id`;

/**
 * The sweep: a live in-memory call with no process becomes `interrupted`. A call has no process when it is of this
 * executor and of an earlier incarnation (a restart), or when its lease expired (a process that never comes back).
 * The partial index on `state = 'running'` serves it, thus its cost grows with the live calls and not with the history.
 */
export const SWEEP_INTERRUPTED_SQL = `UPDATE cortex_background_calls
    SET state = 'interrupted', ended_reason = 'process', ended_at = clock_timestamp(), updated_seq = ${NEXT_EVENT_SEQ}
  WHERE state = 'running' AND class = 'memory'
    AND ((executor_id = $1 AND incarnation <> $2) OR lease_expires_at < clock_timestamp())
    AND thread_id = ANY($3::text[])
  RETURNING ${ENDED_COLUMNS}`;

/** The threads of the calls that the sweep marks. The sweep takes their event locks before it marks a call. */
export const SWEEP_THREADS_SQL = `SELECT DISTINCT thread_id FROM cortex_background_calls
  WHERE state = 'running' AND class = 'memory'
    AND ((executor_id = $1 AND incarnation <> $2) OR lease_expires_at < clock_timestamp())`;

/** The DIRECT end of a child: a call that never moved to the background. Its row only keeps a later promote away. */
export const DIRECT_END_REASON = "direct";

/** The short id of a call in the texts of the model. A longer form serves a thread where the short form is taken. */
export function shortIdOf(callId: string, length = 4): string {
    return `c-${createHash("sha256").update(callId).digest("hex").slice(0, length)}`;
}

export type NewCall = {
    readonly callId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly toolCallId: string;
    readonly tool: string;
    readonly identity: ProcessIdentity;
    readonly leaseMs: number;
    readonly deadlineAt?: Date;
};

const ShortRowSchema = z.object({ short_id: z.string() });

/**
 * Write the row of a promoted call, before its placeholder returns. A step that runs again after a crash takes the row
 * of the call for its own incarnation. Gives the short id of the call.
 */
export function insertCall(pool: Connectable, call: NewCall): ResultAsync<string, DbError> {
    const attempt = (length: number): ResultAsync<string | undefined, DbError> =>
        withTransaction(pool, "background.insertCall", (client) =>
            lockThreadEvents(client, [call.threadId])
                .andThen(() => insertCallRow(client, call, length))
                .andThen((shortId) => signalThreads(client, [call.threadId], "call").map(() => shortId)),
        ).orElse((error) =>
            error.type === "constraint_violation" && error.constraint === "idx_cortex_background_calls_short"
                ? okAsync<string | undefined, DbError>(undefined)
                : errAsync(error),
        );
    return attempt(4).andThen((shortId) => (shortId === undefined ? attempt(12).map((long) => long ?? call.callId) : okAsync(shortId)));
}

function insertCallRow(client: TransactionQuerier, call: NewCall, length: number): ResultAsync<string, DbError> {
    return tryMutation("background.insertCall.row", async () => {
        const { rows } = await client.query(
            `INSERT INTO cortex_background_calls (call_id, short_id, thread_id, turn_id, tool_call_id, tool, class, state, executor_id, incarnation,
                     lease_expires_at, deadline_at)
                 VALUES ($1, $2, $3, $4, $5, $6, 'memory', 'running', $7, $8, clock_timestamp() + make_interval(secs => $9::float8 / 1000), $10)
                 ON CONFLICT (call_id) DO UPDATE SET state = 'running', executor_id = EXCLUDED.executor_id, incarnation = EXCLUDED.incarnation,
                     lease_expires_at = EXCLUDED.lease_expires_at, ended_reason = NULL, ended_at = NULL, updated_seq = ${NEXT_EVENT_SEQ}
                 RETURNING short_id`,
            [
                call.callId,
                shortIdOf(call.callId, length),
                call.threadId,
                call.turnId,
                call.toolCallId,
                call.tool,
                call.identity.executorId,
                call.identity.incarnation,
                call.leaseMs,
                call.deadlineAt ?? null,
            ],
        );
        return ShortRowSchema.parse(rows[0]).short_id;
    });
}

/** Renew the lease of a live call of this incarnation. False when no such row is live: a sweep or a stop ended it. */
export function renewLease(pool: Querier, callId: string, incarnation: string, leaseMs: number): ResultAsync<boolean, DbError> {
    return tryMutation("background.renewLease", () =>
        pool.query(
            `UPDATE cortex_background_calls SET lease_expires_at = clock_timestamp() + make_interval(secs => $3::float8 / 1000)
              WHERE call_id = $1 AND state = 'running' AND incarnation = $2`,
            [callId, incarnation, leaseMs],
        ),
    ).map((result) => (result.rowCount ?? 0) > 0);
}

export type CallEnd = {
    readonly callId: string;
    readonly incarnation: string;
    readonly state: Exclude<CallState, "running">;
    readonly reason?: string;
    readonly usage?: Readonly<Record<string, number>>;
    readonly item: InboxItemInput;
};

/**
 * End a live call of the incarnation, and put its item, in one transaction. False when the incarnation holds no live
 * row: a sweep, a stop, or a later incarnation got there first, thus the late end writes nothing and does not run `also`.
 */
export function endCall(pool: Connectable, end: CallEnd, also?: AlsoOfEndedCalls): ResultAsync<boolean, DbError> {
    const threadId = end.item.threadId;
    return withTransaction(pool, "background.endCall", (client) =>
        lockThreadEvents(client, [threadId])
            .andThen(() =>
                tryMutation("background.endCall.row", async () => {
                    const { rows } = await client.query(
                        `UPDATE cortex_background_calls
                            SET state = $2, ended_reason = $3, usage = $4::jsonb, ended_at = clock_timestamp(), updated_seq = ${NEXT_EVENT_SEQ}
                          WHERE call_id = $1 AND state = 'running' AND incarnation = $5
                          RETURNING ${ENDED_COLUMNS}`,
                        [end.callId, end.state, end.reason ?? null, end.usage === undefined ? null : JSON.stringify(end.usage), end.incarnation],
                    );
                    return rows.map(endedCallOf);
                }),
            )
            .andThen((ended) =>
                ended.length === 0
                    ? okAsync(false)
                    : putItemWith(client, end.item)
                          .andThen(() => signalThreads(client, [threadId], "call"))
                          .andThen((): ResultAsync<void, DbError> => also?.(client, ended) ?? okAsync(undefined))
                          .map(() => true),
            ),
    );
}

const EndedRowSchema = z.object({
    call_id: z.string(),
    short_id: z.string(),
    thread_id: z.string(),
    turn_id: z.string(),
    tool_call_id: z.string(),
    tool: z.string(),
    analysis_id: z.string().nullable(),
});

export type EndedCall = {
    readonly callId: string;
    readonly shortId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly toolCallId: string;
    readonly tool: string;
    /** The analysis of the thread. `null`: the thread has no row. */
    readonly analysisId: string | null;
};

/**
 * Runs in the transaction that ended the calls, after their items, and its `err` rolls the end back. It does not run when
 * no call ended.
 */
export type AlsoOfEndedCalls = (client: TransactionQuerier, calls: readonly EndedCall[]) => ResultAsync<void, DbError>;

function endedCallOf(row: unknown): EndedCall {
    const parsed = EndedRowSchema.parse(row);
    return {
        callId: parsed.call_id,
        shortId: parsed.short_id,
        threadId: parsed.thread_id,
        turnId: parsed.turn_id,
        toolCallId: parsed.tool_call_id,
        tool: parsed.tool,
        analysisId: parsed.analysis_id,
    };
}

/**
 * Mark each call with no process as `interrupted`, and put its item, in one transaction. The item does not wake the
 * thread: the next turn of the thread reads it.
 */
export function sweepInterrupted(
    pool: Connectable,
    identity: ProcessIdentity,
    itemOf: (call: EndedCall) => InboxItemInput,
    also?: AlsoOfEndedCalls,
): ResultAsync<EndedCall[], DbError> {
    return markInterrupted(
        pool,
        "background.sweep",
        { sql: SWEEP_THREADS_SQL, params: [identity.executorId, identity.incarnation] },
        SWEEP_INTERRUPTED_SQL,
        [identity.executorId, identity.incarnation],
        itemOf,
        also,
    );
}

/**
 * Mark the live rows of a set of children as `interrupted`, and put the item of each one, in one transaction. A child
 * whose workflow ended and whose row still runs wrote no end: a promote that wrote its row after a stop of the child.
 */
export function interruptChildCalls(
    pool: Connectable,
    callIds: readonly string[],
    itemOf: (call: EndedCall) => InboxItemInput,
): ResultAsync<EndedCall[], DbError> {
    if (callIds.length === 0) return okAsync([]);
    return markInterrupted(
        pool,
        "background.interruptChildren",
        { sql: "SELECT DISTINCT thread_id FROM cortex_background_calls WHERE call_id = ANY($1::text[])", params: [callIds] },
        `UPDATE cortex_background_calls SET state = 'interrupted', ended_reason = 'process', ended_at = clock_timestamp(), updated_seq = ${NEXT_EVENT_SEQ}
          WHERE call_id = ANY($1::text[]) AND state = 'running' AND class = 'child' AND thread_id = ANY($2::text[])
          RETURNING ${ENDED_COLUMNS}`,
        [callIds],
        itemOf,
    );
}

/**
 * Mark a set of calls `interrupted` in one transaction. The transaction takes the event locks of their threads first,
 * and the update marks only the calls of those threads. The last parameter of `sql` is the array of the threads.
 */
function markInterrupted(
    pool: Connectable,
    op: string,
    threads: { readonly sql: string; readonly params: readonly unknown[] },
    sql: string,
    params: readonly unknown[],
    itemOf: (call: EndedCall) => InboxItemInput,
    also?: AlsoOfEndedCalls,
): ResultAsync<EndedCall[], DbError> {
    return withTransaction(pool, op, (client) =>
        tryQuery(`${op}.threads`, async () => {
            const { rows } = await client.query<{ thread_id: string }>(threads.sql, [...threads.params]);
            return rows.map((row) => row.thread_id);
        })
            .andThen((threadIds) => lockThreadEvents(client, threadIds).map(() => threadIds))
            .andThen((threadIds) => markRows(client, op, sql, [...params, threadIds], itemOf))
            .andThrough((ended): ResultAsync<void, DbError> => (also === undefined || ended.length === 0 ? okAsync(undefined) : also(client, ended))),
    );
}

function markRows(
    client: TransactionQuerier,
    op: string,
    sql: string,
    params: readonly unknown[],
    itemOf: (call: EndedCall) => InboxItemInput,
): ResultAsync<EndedCall[], DbError> {
    return tryMutation(`${op}.rows`, async () => {
        const { rows } = await client.query(sql, [...params]);
        return rows.map(endedCallOf);
    }).andThen((ended) =>
        ended
            .reduce<ResultAsync<void, DbError>>(
                (chain, call) => chain.andThen(() => putItemWith(client, itemOf(call)).map(() => undefined)),
                okAsync(undefined),
            )
            .andThen(() =>
                signalThreads(
                    client,
                    ended.map((call) => call.threadId),
                    "call",
                ),
            )
            .map(() => ended),
    );
}

const CallRowSchema = z.object({
    call_id: z.string(),
    short_id: z.string(),
    thread_id: z.string(),
    turn_id: z.string(),
    tool_call_id: z.string(),
    tool: z.string(),
    state: z.enum(["running", "done", "failed", "canceled", "interrupted"]),
    incarnation: z.string(),
    executor_id: z.string(),
    lease_live: z.boolean(),
    started_at: z.date(),
    class: z.enum(["memory", "child"]),
    child_workflow_id: z.string().nullable(),
    deadline_at: z.date().nullable(),
    ended_at: z.date().nullable(),
    updated_seq: z.coerce.number(),
});

export type CallRow = {
    readonly callId: string;
    readonly shortId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly toolCallId: string;
    readonly tool: string;
    readonly state: CallState;
    readonly incarnation: string;
    readonly executorId: string;
    readonly leaseLive: boolean;
    readonly startedAt: Date;
    readonly class: "memory" | "child";
    /** The child workflow of a promoted sub-agent. */
    readonly childWorkflowId?: string;
    readonly deadlineAt?: Date;
    readonly endedAt?: Date;
    /** The value of the event sequence of the thread at the last change of the row. */
    readonly updatedSeq: number;
};

/** The columns of a call row, which {@link callRowOf} reads. */
export const CALL_COLUMNS = `cortex_background_calls.call_id, short_id, cortex_background_calls.thread_id, turn_id, tool_call_id, tool,
    cortex_background_calls.state, incarnation, executor_id, lease_expires_at > clock_timestamp() AS lease_live, started_at, class, child_workflow_id,
    deadline_at, ended_at, cortex_background_calls.updated_seq`;

export function callRowOf(row: unknown): CallRow {
    const parsed = CallRowSchema.parse(row);
    return {
        callId: parsed.call_id,
        shortId: parsed.short_id,
        threadId: parsed.thread_id,
        turnId: parsed.turn_id,
        toolCallId: parsed.tool_call_id,
        tool: parsed.tool,
        state: parsed.state,
        incarnation: parsed.incarnation,
        executorId: parsed.executor_id,
        leaseLive: parsed.lease_live,
        startedAt: parsed.started_at,
        class: parsed.class,
        childWorkflowId: parsed.child_workflow_id ?? undefined,
        deadlineAt: parsed.deadline_at ?? undefined,
        endedAt: parsed.ended_at ?? undefined,
        updatedSeq: parsed.updated_seq,
    };
}

export function readCall(pool: Querier, callId: string): ResultAsync<CallRow | null, DbError> {
    return tryQuery("background.readCall", async () => {
        const { rows } = await pool.query(`SELECT ${CALL_COLUMNS} FROM cortex_background_calls WHERE call_id = $1`, [callId]);
        return rows[0] === undefined ? null : callRowOf(rows[0]);
    });
}

/** The calls of a set of ids. A display read gives the ids of the cards that it holds. */
export function readCalls(pool: Querier, callIds: readonly string[]): ResultAsync<CallRow[], DbError> {
    if (callIds.length === 0) return okAsync([]);
    return tryQuery("background.readCalls", async () => {
        const { rows } = await pool.query(`SELECT ${CALL_COLUMNS} FROM cortex_background_calls WHERE call_id = ANY($1::text[])`, [callIds]);
        return rows.map(callRowOf);
    });
}

/** The live calls of the threads of an analysis, or of each analysis, oldest first. The partial index on the live calls serves it. */
export function runningCallsOfAnalysis(pool: Querier, analysisId?: string): ResultAsync<(CallRow & { readonly analysisId: string })[], DbError> {
    return tryQuery("background.runningCalls", async () => {
        const { rows } = await pool.query(
            `SELECT ${CALL_COLUMNS}, threads.analysis_id FROM cortex_background_calls
               JOIN cortex_analysis_threads threads ON threads.thread_id = cortex_background_calls.thread_id
              WHERE cortex_background_calls.state = 'running' AND ($1::text IS NULL OR threads.analysis_id = $1)
              ORDER BY cortex_background_calls.started_at, cortex_background_calls.call_id`,
            [analysisId ?? null],
        );
        return rows.map((row) => ({ ...callRowOf(row), analysisId: z.object({ analysis_id: z.string() }).parse(row).analysis_id }));
    });
}

/** The incarnation of the row of a promoted child: DBOS recovers a child, thus no process owns its row. */
export const CHILD_INCARNATION = "child";

/**
 * Write the row of a promoted child, before its parent gets the promote. Gives the short id, or `undefined` when the
 * child already ended and gave its result to the parent: then no promote happens.
 */
export function insertChildCall(
    pool: Connectable,
    call: Omit<NewCall, "identity" | "leaseMs"> & { readonly childWorkflowId: string; readonly executorId: string },
): ResultAsync<string | undefined, DbError> {
    return withTransaction(pool, "background.insertChildCall", (client) =>
        lockThreadEvents(client, [call.threadId])
            .andThen(() => insertChildRow(client, call))
            .andThen((shortId) => (shortId === undefined ? okAsync(shortId) : signalThreads(client, [call.threadId], "call").map(() => shortId))),
    );
}

function insertChildRow(
    client: TransactionQuerier,
    call: Omit<NewCall, "identity" | "leaseMs"> & { readonly childWorkflowId: string; readonly executorId: string },
): ResultAsync<string | undefined, DbError> {
    return tryMutation("background.insertChildCall.row", async () => {
        const { rows } = await client.query(
            `INSERT INTO cortex_background_calls (call_id, short_id, thread_id, turn_id, tool_call_id, tool, class, state, executor_id, incarnation,
                 lease_expires_at, child_workflow_id)
             VALUES ($1, $2, $3, $4, $5, $6, 'child', 'running', $7, $8, 'infinity', $9)
             ON CONFLICT DO NOTHING
             RETURNING short_id`,
            [
                call.callId,
                shortIdOf(call.callId),
                call.threadId,
                call.turnId,
                call.toolCallId,
                call.tool,
                call.executorId,
                CHILD_INCARNATION,
                call.childWorkflowId,
            ],
        );
        return rows[0] === undefined ? undefined : ShortRowSchema.parse(rows[0]).short_id;
    });
}

/**
 * The end of a child of a call, in one transaction. A child whose call has no row gives its result to its parent, and
 * its row of the state `done` keeps a later promote away: `direct`. A child whose call has a live row was promoted: its
 * row ends, and its item goes into the inbox: `promoted`.
 */
export function endChildCall(
    pool: Connectable,
    end: {
        readonly call: Omit<NewCall, "identity" | "leaseMs"> & { readonly childWorkflowId: string; readonly executorId: string };
        readonly state: "done" | "failed";
        readonly usage?: Readonly<Record<string, number>>;
        readonly item: InboxItemInput;
    },
): ResultAsync<"direct" | "promoted", DbError> {
    const { call } = end;
    return withTransaction(pool, "background.endChildCall", (client) =>
        lockThreadEvents(client, [call.threadId])
            .andThen(() => endChildRow(client, end))
            .andThen((outcome) => (outcome === "direct" ? okAsync(outcome) : signalThreads(client, [call.threadId], "call").map(() => outcome))),
    );
}

function endChildRow(
    client: TransactionQuerier,
    end: {
        readonly call: Omit<NewCall, "identity" | "leaseMs"> & { readonly childWorkflowId: string; readonly executorId: string };
        readonly state: "done" | "failed";
        readonly usage?: Readonly<Record<string, number>>;
        readonly item: InboxItemInput;
    },
): ResultAsync<"direct" | "promoted", DbError> {
    const { call } = end;
    return tryMutation("background.endChildCall.claim", () =>
        client.query(
            `INSERT INTO cortex_background_calls (call_id, short_id, thread_id, turn_id, tool_call_id, tool, class, state, executor_id, incarnation,
                     lease_expires_at, child_workflow_id, ended_at, ended_reason)
                 VALUES ($1, $2, $3, $4, $5, $6, 'child', $7, $8, $9, clock_timestamp(), $10, clock_timestamp(), $11)
                 ON CONFLICT DO NOTHING`,
            [
                call.callId,
                shortIdOf(call.callId),
                call.threadId,
                call.turnId,
                call.toolCallId,
                call.tool,
                end.state,
                call.executorId,
                CHILD_INCARNATION,
                call.childWorkflowId,
                DIRECT_END_REASON,
            ],
        ),
    ).andThen((claimed): ResultAsync<"direct" | "promoted", DbError> => {
        if ((claimed.rowCount ?? 0) > 0) return okAsync("direct");
        return tryMutation("background.endChildCall.row", () =>
            client.query(
                `UPDATE cortex_background_calls SET state = $2, usage = $3::jsonb, ended_at = clock_timestamp(), updated_seq = ${NEXT_EVENT_SEQ}
                      WHERE call_id = $1 AND state = 'running' AND class = 'child'`,
                [call.callId, end.state, end.usage === undefined ? null : JSON.stringify(end.usage)],
            ),
        ).andThen((ended) =>
            (ended.rowCount ?? 0) === 0 ? okAsync<"promoted", DbError>("promoted") : putItemWith(client, end.item).map((): "promoted" => "promoted"),
        );
    });
}

/** End the live row of a child whose call stopped in its turn. The model never read its placeholder, thus no item. */
export function cancelChildCall(pool: Connectable, callId: string): ResultAsync<void, DbError> {
    return withTransaction(pool, "background.cancelChildCall", (client) =>
        tryQuery("background.cancelChildCall.thread", async () => {
            const { rows } = await client.query<{ thread_id: string }>("SELECT thread_id FROM cortex_background_calls WHERE call_id = $1", [callId]);
            return rows.map((row) => row.thread_id);
        }).andThen((threadIds) =>
            lockThreadEvents(client, threadIds)
                .andThen(() =>
                    tryMutation("background.cancelChildCall.row", () =>
                        client.query(
                            `UPDATE cortex_background_calls SET state = 'canceled', ended_reason = 'user', ended_at = clock_timestamp(), updated_seq = ${NEXT_EVENT_SEQ}
                              WHERE call_id = $1 AND state = 'running' AND class = 'child'`,
                            [callId],
                        ),
                    ),
                )
                .andThen((result) => ((result.rowCount ?? 0) > 0 ? signalThreads(client, threadIds, "call") : okAsync(undefined))),
        ),
    );
}

/** The live rows of the promoted children, each with its child workflow. */
export function liveChildCalls(pool: Querier): ResultAsync<{ readonly callId: string; readonly childWorkflowId: string }[], DbError> {
    return tryQuery("background.liveChildCalls", async () => {
        const { rows } = await pool.query<{ call_id: string; child_workflow_id: string }>(
            "SELECT call_id, child_workflow_id FROM cortex_background_calls WHERE state = 'running' AND class = 'child' AND child_workflow_id IS NOT NULL",
        );
        return rows.map((row) => ({ callId: row.call_id, childWorkflowId: row.child_workflow_id }));
    });
}

/** The child workflows of a set whose calls moved to the background and still run. */
export function promotedChildrenOf(pool: Querier, childWorkflowIds: readonly string[]): ResultAsync<string[], DbError> {
    if (childWorkflowIds.length === 0) return okAsync([]);
    return tryQuery("background.promotedChildren", async () => {
        const { rows } = await pool.query<{ child_workflow_id: string }>(
            "SELECT child_workflow_id FROM cortex_background_calls WHERE class = 'child' AND state = 'running' AND child_workflow_id = ANY($1::text[])",
            [childWorkflowIds],
        );
        return rows.map((row) => row.child_workflow_id);
    });
}
