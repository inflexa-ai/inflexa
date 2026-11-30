/**
 * The agent instances of a thread. An instance is a child thread with the type of its kind and a key, thus each
 * mechanism of a thread applies to it: the inbox, the claim, the history, and the stream. The row also counts the
 * reports of the instance, and it keeps the open question of the instance until the parent answers it.
 */

import { createHash } from "node:crypto";

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

export type InstanceKind = "planner" | "analogy";

/** The key of the one instance of a kind in a thread. */
export const DEFAULT_INSTANCE_KEY = "default";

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
    readonly state: InstanceState;
};

/** The handle of an instance in the texts of its parent: the kind, and the key when it is not the default. */
export function handleOf(kind: InstanceKind, key: string): string {
    return key === DEFAULT_INSTANCE_KEY ? kind : `${kind}:${key}`;
}

/** The thread id of an instance. The same parent, kind, and key give the same id, thus a replay finds the same thread. */
export function instanceThreadIdOf(parentThreadId: string, kind: InstanceKind, key: string): string {
    return `${kind}-${createHash("sha256").update(`${parentThreadId}\u0000${kind}\u0000${key}`).digest("hex").slice(0, 24)}`;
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
});

const INSTANCE_COLUMNS =
    "thread_id, parent_thread_id, analysis_id, thread_type, instance_key, instance_generation, active_turn_id, pending_ask_id, pending_ask_question, instance_last_report_ref";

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
        state: pendingAsk !== undefined ? "asking" : parsed.active_turn_id !== null ? "working" : "idle",
    };
}

/**
 * The instance of a kind and a key of a thread. The first call makes its thread, anchored at the latest row of the
 * parent. A later call reads the same row.
 */
export function ensureInstance(
    pool: Querier,
    request: { readonly analysisId: string; readonly parentThreadId: string; readonly kind: InstanceKind; readonly key?: string },
): ResultAsync<AgentInstance, DbError> {
    const key = request.key ?? DEFAULT_INSTANCE_KEY;
    const threadId = instanceThreadIdOf(request.parentThreadId, request.kind, key);
    return tryMutation("agentInstances.ensure", () =>
        pool.query(
            `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, thread_type, parent_thread_id, parent_seq, instance_key, user_id)
             SELECT $1, $2, $3, $4, parent.thread_id, (SELECT COALESCE(max(seq), 0) FROM messages WHERE thread_id = parent.thread_id), $5, parent.user_id
               FROM cortex_analysis_threads parent WHERE parent.thread_id = $6 AND parent.analysis_id = $2
             ON CONFLICT DO NOTHING`,
            [threadId, request.analysisId, handleOf(request.kind, key), request.kind, key, request.parentThreadId],
        ),
    ).andThen(() =>
        readInstance(pool, threadId).andThen((instance) =>
            tryQuery("agentInstances.ensure.found", () => {
                if (instance === null) throw new Error(`The parent thread ${request.parentThreadId} of the ${request.kind} is not a thread of the analysis.`);
                return Promise.resolve(instance);
            }),
        ),
    );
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

/** The instances of a thread, in the order of the kind and the key. The index on the parent serves the read. */
export function instancesOf(pool: Querier, parentThreadId: string): ResultAsync<AgentInstance[], DbError> {
    return tryQuery("agentInstances.of", async () => {
        const { rows } = await pool.query(
            `SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads
              WHERE parent_thread_id = $1 AND instance_key IS NOT NULL AND deleted_at IS NULL ORDER BY thread_type, instance_key`,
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
