/**
 * The agent instances of a thread. An instance is a child thread with the type of its kind and a key, thus each
 * mechanism of a thread applies to it: the inbox, the claim, the history, and the stream. The row also counts the
 * reports of the instance, and it keeps the open question of the instance until the parent answers it.
 *
 * Each start of a kind makes a new instance with the next number of that kind in the thread. An instance lives as
 * long as its thread, thus a parent can send to an older instance, for example the planner of an earlier plan.
 */

import { createHash } from "node:crypto";

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

export type InstanceKind = "planner" | "analogy";

/** What an instance does now: it waits, it runs a turn, or its turn waits for the answer of an ask. */
export type InstanceState = "idle" | "working" | "asking";

export type AgentInstance = {
    readonly threadId: string;
    readonly parentThreadId: string;
    readonly analysisId: string;
    readonly kind: InstanceKind;
    readonly key: string;
    readonly handle: string;
    /** The count of the reports of the instance. */
    readonly generation: number;
    /** The turn that holds the thread of the instance. */
    readonly activeTurnId?: string;
    readonly pendingAsk?: { readonly askId: string; readonly question: string };
    /** The reference of the last report, for example the plan id of the last plan. */
    readonly lastReportRef?: string;
    /** The time of the last write of the thread of the instance: its start, or the end of a turn. A client folds the agents that were idle long. */
    readonly lastActiveAt: string;
    readonly state: InstanceState;
};

const INSTANCE_KINDS: readonly InstanceKind[] = ["planner", "analogy"];

/** The handle of an instance in the texts of its parent: the kind and the number of the instance, for example `planner-2`. */
export function handleOf(kind: InstanceKind, key: string): string {
    return `${kind}-${key}`;
}

/** The kind and the key of a handle, or `undefined` for a text that is no handle. */
export function parseHandle(handle: string): { readonly kind: InstanceKind; readonly key: string } | undefined {
    const text = handle.trim();
    const dash = text.lastIndexOf("-");
    const kind = INSTANCE_KINDS.find((candidate) => candidate === text.slice(0, dash));
    const key = text.slice(dash + 1);
    const number = Number(key);
    return kind === undefined || !Number.isInteger(number) || number < 1 || String(number) !== key ? undefined : { kind, key };
}

/** The thread id of an instance from the start that made it. The same start gives the same id, thus a replay finds the same thread. */
export function instanceThreadIdOf(parentThreadId: string, kind: InstanceKind, startId: string): string {
    return `${kind}-${createHash("sha256").update(`${parentThreadId}\u0000${kind}\u0000${startId}`).digest("hex").slice(0, 24)}`;
}

const InstanceRowSchema = z.object({
    thread_id: z.string(),
    parent_thread_id: z.string(),
    analysis_id: z.string(),
    thread_type: z.enum(["planner", "analogy"]),
    instance_key: z.string(),
    instance_generation: z.number(),
    active_turn_id: z.string().nullable(),
    pending_ask_id: z.string().nullable(),
    pending_ask_question: z.string().nullable(),
    instance_last_report_ref: z.string().nullable(),
    updated_at: z.date(),
});

const INSTANCE_COLUMNS =
    "thread_id, parent_thread_id, analysis_id, thread_type, instance_key, instance_generation, active_turn_id, pending_ask_id, pending_ask_question, instance_last_report_ref, updated_at";

function instanceOf(row: unknown): AgentInstance {
    const parsed = InstanceRowSchema.parse(row);
    const pendingAsk = parsed.pending_ask_id === null ? undefined : { askId: parsed.pending_ask_id, question: parsed.pending_ask_question ?? "" };
    return {
        threadId: parsed.thread_id,
        parentThreadId: parsed.parent_thread_id,
        analysisId: parsed.analysis_id,
        kind: parsed.thread_type,
        key: parsed.instance_key,
        handle: handleOf(parsed.thread_type, parsed.instance_key),
        generation: parsed.instance_generation,
        activeTurnId: parsed.active_turn_id ?? undefined,
        pendingAsk,
        lastReportRef: parsed.instance_last_report_ref ?? undefined,
        lastActiveAt: parsed.updated_at.toISOString(),
        state: pendingAsk !== undefined ? "asking" : parsed.active_turn_id !== null ? "working" : "idle",
    };
}

/**
 * Start a new instance of a kind in a thread: the next number of the kind, anchored at the latest row of the parent.
 * The same start id gives the same instance, thus a replay starts none.
 */
export function startInstance(
    pool: Querier & Connectable,
    request: { readonly analysisId: string; readonly parentThreadId: string; readonly kind: InstanceKind; readonly startId: string },
): ResultAsync<AgentInstance, DbError> {
    const threadId = instanceThreadIdOf(request.parentThreadId, request.kind, request.startId);
    return withTransaction(pool, "agentInstances.start", (client) =>
        readInstance(client, threadId).andThen((found) => {
            if (found !== null) return okAsync(found);
            // The lock of the parent orders two starts of one thread, thus each one takes its own number.
            return tryMutation("agentInstances.start.insert", async () => {
                const parent = await client.query("SELECT 1 FROM cortex_analysis_threads WHERE thread_id = $1 AND analysis_id = $2 FOR UPDATE", [
                    request.parentThreadId,
                    request.analysisId,
                ]);
                if (parent.rowCount === 0)
                    throw new Error(`The parent thread ${request.parentThreadId} of the ${request.kind} is not a thread of the analysis.`);
                const { rows } = await client.query<{ next: number }>(
                    `SELECT COALESCE(max(instance_key::int), 0) + 1 AS next FROM cortex_analysis_threads
                      WHERE parent_thread_id = $1 AND thread_type = $2 AND instance_key IS NOT NULL`,
                    [request.parentThreadId, request.kind],
                );
                const key = String(rows[0]?.next ?? 1);
                await client.query(
                    `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, thread_type, parent_thread_id, parent_seq, instance_key, user_id)
                     SELECT $1, $2, $3, $4, parent.thread_id, (SELECT COALESCE(max(seq), 0) FROM messages WHERE thread_id = parent.thread_id), $5, parent.user_id
                       FROM cortex_analysis_threads parent WHERE parent.thread_id = $6`,
                    [threadId, request.analysisId, handleOf(request.kind, key), request.kind, key, request.parentThreadId],
                );
            }).andThen(() =>
                readInstance(client, threadId).andThen((started) =>
                    tryQuery("agentInstances.start.found", () => {
                        if (started === null) throw new Error(`The ${request.kind} of the thread ${request.parentThreadId} did not start.`);
                        return Promise.resolve(started);
                    }),
                ),
            );
        }),
    );
}

/** The instance of a thread with a handle, or `null` when the thread has no such instance. */
export function instanceByHandle(pool: Querier, parentThreadId: string, handle: string): ResultAsync<AgentInstance | null, DbError> {
    const parsed = parseHandle(handle);
    if (parsed === undefined) return okAsync(null);
    return tryQuery("agentInstances.byHandle", async () => {
        const { rows } = await pool.query(
            `SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads
              WHERE parent_thread_id = $1 AND thread_type = $2 AND instance_key = $3 AND deleted_at IS NULL`,
            [parentThreadId, parsed.kind, parsed.key],
        );
        return rows[0] === undefined ? null : instanceOf(rows[0]);
    });
}

/** The instance of a thread id, or `null` for a thread that is no instance. `lock` locks the row until the end of the transaction. */
export function readInstance(pool: Querier, threadId: string, options: { readonly lock?: boolean } = {}): ResultAsync<AgentInstance | null, DbError> {
    return tryQuery("agentInstances.read", async () => {
        const { rows } = await pool.query(
            `SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads WHERE thread_id = $1 AND instance_key IS NOT NULL${options.lock === true ? " FOR UPDATE" : ""}`,
            [threadId],
        );
        return rows[0] === undefined ? null : instanceOf(rows[0]);
    });
}

/** The instances of a thread, in the order of the kind and the number. The index on the parent serves the read. */
export function instancesOf(pool: Querier, parentThreadId: string): ResultAsync<AgentInstance[], DbError> {
    return tryQuery("agentInstances.of", async () => {
        const { rows } = await pool.query(
            `SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads
              WHERE parent_thread_id = $1 AND instance_key IS NOT NULL AND deleted_at IS NULL ORDER BY thread_type, instance_key::int`,
            [parentThreadId],
        );
        return rows.map(instanceOf);
    });
}

/** Record a send that the strict tree refused, with the thread that sent it. */
export function recordDeadLetter(
    pool: Querier,
    letter: { readonly threadId: string; readonly handle: string; readonly kind: string; readonly reason: string; readonly payload: unknown },
): ResultAsync<void, DbError> {
    return tryMutation("agentInstances.deadLetter", () =>
        pool.query("INSERT INTO cortex_agent_dead_letters (thread_id, handle, kind, reason, payload) VALUES ($1, $2, $3, $4, $5::jsonb)", [
            letter.threadId,
            letter.handle,
            letter.kind,
            letter.reason,
            JSON.stringify(letter.payload ?? null),
        ]),
    ).map(() => undefined);
}
