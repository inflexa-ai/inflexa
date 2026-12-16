/**
 * The agent instances of a thread. An instance is a child thread with the type of its kind and a key, thus each
 * mechanism of a thread applies to it: the inbox, the claim, the history, and the stream. The row also counts the
 * reports of the instance, and it keeps the open question of the instance until the parent answers it.
 *
 * Each start of a kind makes a new instance with the next number of that kind in the thread. An instance lives as
 * long as its thread, thus a parent can send to an older instance, for example the planner of an earlier plan.
 *
 * A run agent is the instance of a run: a thread of the type `run` with no parent thread and the id of its run. Its
 * handle is `run-` and the first 8 hex digits of the run id. Each dispatched step of the run is an instance of the
 * type `step` under the run agent, and its key and its handle are the step id.
 */

import { createHash } from "node:crypto";

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";

/** The kinds of the instances that a parent starts with `start_agent`. */
export type StartableKind = "planner" | "analogy";

export type InstanceKind = StartableKind | "run" | "step";

/** What an instance does now: it waits, it runs a turn, or its turn waits for the answer of an ask. */
export type InstanceState = "idle" | "working" | "asking";

export type AgentInstance = {
    readonly threadId: string;
    /** The thread of the parent. `null` for a run agent: the analysis holds it, and no chat. */
    readonly parentThreadId: string | null;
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
    /** The run of a run agent and of a step. */
    readonly runId?: string;
    /** The outcome that a run agent sent to its run. Absent while the run has none. */
    readonly runOutcome?: string;
    readonly state: InstanceState;
};

const STARTABLE_KINDS: readonly StartableKind[] = ["planner", "analogy"];

const RUN_PREFIX = "run-";
const RUN_KEY_LENGTH = 8;
const HEX_DIGITS = "0123456789abcdef";

/** The handle of an instance in the texts of its parent: for example `planner-2`, `run-3f9a1c2e`, or the step id `T1S2`. */
export function handleOf(kind: InstanceKind, key: string): string {
    return kind === "step" ? key : `${kind}-${key}`;
}

/** The kind and the key of the handle of a startable instance, or `undefined` for a text that is no such handle. */
export function parseHandle(handle: string): { readonly kind: StartableKind; readonly key: string } | undefined {
    const text = handle.trim();
    const dash = text.lastIndexOf("-");
    const kind = STARTABLE_KINDS.find((candidate) => candidate === text.slice(0, dash));
    const key = text.slice(dash + 1);
    const number = Number(key);
    return kind === undefined || !Number.isInteger(number) || number < 1 || String(number) !== key ? undefined : { kind, key };
}

/** The key of the handle of a run agent, or `undefined` for a text that is no run handle. */
export function parseRunHandle(handle: string): string | undefined {
    const text = handle.trim().toLowerCase();
    if (!text.startsWith(RUN_PREFIX)) return undefined;
    const key = text.slice(RUN_PREFIX.length);
    return key.length === RUN_KEY_LENGTH && Array.from(key, (digit) => HEX_DIGITS.includes(digit)).every(Boolean) ? key : undefined;
}

/** The thread id of an instance from the start that made it. The same start gives the same id, thus a replay finds the same thread. */
export function instanceThreadIdOf(parentThreadId: string, kind: InstanceKind, startId: string): string {
    return `${kind}-${createHash("sha256").update(`${parentThreadId}\u0000${kind}\u0000${startId}`).digest("hex").slice(0, 24)}`;
}

/** The thread id of the run agent of a run. */
export function runAgentThreadIdOf(runId: string): string {
    return `run-${createHash("sha256").update(`run-agent\u0000${runId}`).digest("hex").slice(0, 24)}`;
}

const InstanceRowSchema = z.object({
    thread_id: z.string(),
    parent_thread_id: z.string().nullable(),
    analysis_id: z.string(),
    thread_type: z.enum(["planner", "analogy", "run", "step"]),
    instance_key: z.string(),
    instance_generation: z.number(),
    active_turn_id: z.string().nullable(),
    pending_ask_id: z.string().nullable(),
    pending_ask_question: z.string().nullable(),
    instance_last_report_ref: z.string().nullable(),
    updated_at: z.date(),
    run_id: z.string().nullable(),
    run_outcome: z.string().nullable(),
});

const INSTANCE_COLUMNS =
    "thread_id, parent_thread_id, analysis_id, thread_type, instance_key, instance_generation, active_turn_id, pending_ask_id, pending_ask_question, instance_last_report_ref, updated_at, run_id, run_outcome";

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
        runId: parsed.run_id ?? undefined,
        runOutcome: parsed.run_outcome ?? undefined,
        state: pendingAsk !== undefined ? "asking" : parsed.active_turn_id !== null ? "working" : "idle",
    };
}

/**
 * Start a new instance of a kind in a thread: the next number of the kind, anchored at the latest row of the parent.
 * The same start id gives the same instance, thus a replay starts none.
 */
export function startInstance(
    pool: Querier & Connectable,
    request: {
        readonly analysisId: string;
        /** The project of the scope of the parent. A turn of the instance that no person opens builds its scope from it. */
        readonly projectId: string;
        readonly parentThreadId: string;
        readonly kind: StartableKind;
        readonly startId: string;
    },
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
                    `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, thread_type, parent_thread_id, parent_seq, instance_key, user_id, project_id)
                     SELECT $1, $2, $3, $4, parent.thread_id, (SELECT COALESCE(max(seq), 0) FROM messages WHERE thread_id = parent.thread_id), $5, parent.user_id, $7
                       FROM cortex_analysis_threads parent WHERE parent.thread_id = $6`,
                    [threadId, request.analysisId, handleOf(request.kind, key), request.kind, key, request.parentThreadId, request.projectId],
                );
            }).andThen(() => foundOrThrow(client, threadId, `The ${request.kind} of the thread ${request.parentThreadId} did not start.`));
        }),
    );
}

function foundOrThrow(client: Querier, threadId: string, message: string): ResultAsync<AgentInstance, DbError> {
    return readInstance(client, threadId).andThen((started) =>
        tryQuery("agentInstances.found", () => {
            if (started === null) throw new Error(message);
            return Promise.resolve(started);
        }),
    );
}

/**
 * Insert the run agent of a run, inside the transaction that inserts the run row. A second insert for the same run
 * changes nothing, thus a rerun of a launch keeps one run agent.
 */
export function insertRunAgent(
    client: TransactionQuerier,
    request: { readonly runId: string; readonly analysisId: string; readonly userId: string },
): ResultAsync<void, DbError> {
    const key = request.runId.replaceAll("-", "").slice(0, 8);
    return tryMutation("agentInstances.insertRunAgent", () =>
        client.query(
            `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, thread_type, instance_key, run_id, user_id)
             VALUES ($1, $2, $3, 'run', $4, $5, $6) ON CONFLICT DO NOTHING`,
            [runAgentThreadIdOf(request.runId), request.analysisId, handleOf("run", key), key, request.runId, request.userId],
        ),
    ).map(() => undefined);
}

/** The thread id of a step instance of a run agent. */
export function stepThreadIdOf(runThreadId: string, stepId: string): string {
    return instanceThreadIdOf(runThreadId, "step", stepId);
}

/** Start the instance of a dispatched step under the run agent of its run. A second start of the step finds the same instance. */
export function startStepInstance(
    pool: Querier & Connectable,
    request: { readonly runThreadId: string; readonly stepId: string },
): ResultAsync<AgentInstance, DbError> {
    const threadId = stepThreadIdOf(request.runThreadId, request.stepId);
    return withTransaction(pool, "agentInstances.startStep", (client) =>
        tryMutation("agentInstances.startStep.insert", () =>
            client.query(
                `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, thread_type, parent_thread_id, parent_seq, instance_key, run_id, user_id, project_id)
                 SELECT $1, parent.analysis_id, $2, 'step', parent.thread_id, 0, $2, parent.run_id, parent.user_id, parent.project_id
                   FROM cortex_analysis_threads parent WHERE parent.thread_id = $3 AND parent.thread_type = 'run'
                 ON CONFLICT DO NOTHING`,
                [threadId, request.stepId, request.runThreadId],
            ),
        ).andThen(() => foundOrThrow(client, threadId, `The step ${request.stepId} of the run agent ${request.runThreadId} did not start.`)),
    );
}

/** The count of the messages that wait in the inbox of a step: the messages of the run agent before the start of the step. */
export function waitingStepMessages(pool: Querier, runThreadId: string, stepId: string): ResultAsync<number, DbError> {
    return tryQuery("agentInstances.waitingStepMessages", async () => {
        const { rows } = await pool.query<{ n: string }>(
            "SELECT count(*) AS n FROM cortex_inbox_items WHERE thread_id = $1 AND kind = 'agent.message' AND state = 'new'",
            [stepThreadIdOf(runThreadId, stepId)],
        );
        return Number(rows[0]?.n ?? 0);
    });
}

/**
 * Remove the messages that wait for a step that never started, and give the ids of those steps. A step that never
 * started has no thread row, thus the purge of a thread or of an analysis cannot find its inbox.
 */
export function dropUnstartedStepMessages(pool: Querier & Connectable, runThreadId: string, stepIds: readonly string[]): ResultAsync<string[], DbError> {
    const stepOf = new Map(stepIds.map((stepId) => [stepThreadIdOf(runThreadId, stepId), stepId] as const));
    const threadIds = [...stepOf.keys()];
    return withTransaction(pool, "agentInstances.dropUnstartedStepMessages", (client) =>
        tryMutation("agentInstances.dropUnstartedStepMessages.items", async () => {
            const { rows } = await client.query<{ thread_id: string }>(
                `DELETE FROM cortex_inbox_items items WHERE items.thread_id = ANY($1::text[])
                    AND NOT EXISTS (SELECT 1 FROM cortex_analysis_threads threads WHERE threads.thread_id = items.thread_id)
                  RETURNING items.thread_id`,
                [threadIds],
            );
            return rows;
        }).andThen((rows) =>
            tryMutation("agentInstances.dropUnstartedStepMessages.ids", () =>
                client.query(
                    `DELETE FROM cortex_inbox_item_ids ids WHERE ids.thread_id = ANY($1::text[])
                        AND NOT EXISTS (SELECT 1 FROM cortex_analysis_threads threads WHERE threads.thread_id = ids.thread_id)`,
                    [threadIds],
                ),
            ).map(() => [...new Set(rows.map((row) => stepOf.get(row.thread_id) ?? row.thread_id))].sort()),
        ),
    );
}

/** The step instance of a run agent with a step id, or `null` when the step did not start. */
export function stepInstanceOf(pool: Querier, runThreadId: string, stepId: string): ResultAsync<AgentInstance | null, DbError> {
    return tryQuery("agentInstances.stepOf", async () => {
        const { rows } = await pool.query(
            `SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads WHERE parent_thread_id = $1 AND thread_type = 'step' AND instance_key = $2`,
            [runThreadId, stepId.trim()],
        );
        return rows[0] === undefined ? null : instanceOf(rows[0]);
    });
}

/** The run agent of a run, or `null` for a run with none. */
export function runAgentOfRun(pool: Querier, runId: string): ResultAsync<AgentInstance | null, DbError> {
    return tryQuery("agentInstances.runAgentOf", async () => {
        const { rows } = await pool.query(`SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads WHERE thread_type = 'run' AND run_id = $1`, [runId]);
        return rows[0] === undefined ? null : instanceOf(rows[0]);
    });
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

/**
 * What a handle names for a chat: one of its own instances, a run agent of the analysis, or a step of a run of the
 * analysis, which only the run agent of that run can address.
 */
export type ChatTarget = { readonly kind: "instance"; readonly instance: AgentInstance } | { readonly kind: "not_a_child" } | { readonly kind: "none" };

/** Resolve a handle that a chat sends to. A handle of a run agent resolves in the analysis, and a step handle is refused. */
export function resolveChatTarget(
    pool: Querier,
    request: { readonly analysisId: string; readonly parentThreadId: string; readonly handle: string },
): ResultAsync<ChatTarget, DbError> {
    const runKey = parseRunHandle(request.handle);
    if (runKey !== undefined) {
        return tryQuery("agentInstances.runByHandle", async (): Promise<ChatTarget> => {
            const { rows } = await pool.query(
                `SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads
                  WHERE analysis_id = $1 AND thread_type = 'run' AND instance_key = $2 AND deleted_at IS NULL`,
                [request.analysisId, runKey],
            );
            return rows[0] === undefined ? { kind: "none" } : { kind: "instance", instance: instanceOf(rows[0]) };
        });
    }
    return instanceByHandle(pool, request.parentThreadId, request.handle).andThen((own): ResultAsync<ChatTarget, DbError> => {
        if (own !== null) return okAsync({ kind: "instance", instance: own });
        return tryQuery("agentInstances.stepByHandle", async (): Promise<ChatTarget> => {
            const { rows } = await pool.query(
                "SELECT 1 FROM cortex_analysis_threads WHERE analysis_id = $1 AND thread_type = 'step' AND instance_key = $2 LIMIT 1",
                [request.analysisId, request.handle.trim()],
            );
            return rows.length > 0 ? { kind: "not_a_child" } : { kind: "none" };
        });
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
              WHERE parent_thread_id = $1 AND instance_key IS NOT NULL AND thread_type IN ('planner', 'analogy') AND deleted_at IS NULL
              ORDER BY thread_type, instance_key::int`,
            [parentThreadId],
        );
        return rows.map(instanceOf);
    });
}

/** A run agent as the roster of a chat lists it: its instance, its run, and the count of the ended steps of the run. */
export type RunAgentView = {
    readonly instance: AgentInstance;
    readonly runId: string;
    readonly runStatus: string;
    readonly stepsEnded: number;
    readonly stepsTotal: number;
};

const RunAgentViewRowSchema = z.looseObject({ run_status: z.string(), steps_ended: z.coerce.number(), steps_total: z.coerce.number() });

/** The cap of the run agents of one roster. */
export const ROSTER_RUN_AGENTS_LIMIT = 20;

/**
 * The run agents that a chat thread lists: each run agent of a run that the thread launched, and each run agent
 * of the analysis whose run runs. The newest run comes first. The reserved synthesis row is no step.
 */
export function runAgentsOfThread(pool: Querier, request: { readonly analysisId: string; readonly threadId: string }): ResultAsync<RunAgentView[], DbError> {
    return tryQuery("agentInstances.runAgentsOf", async () => {
        const { rows } = await pool.query(
            `SELECT ${INSTANCE_COLUMNS.split(", ")
                .map((column) => `agents.${column}`)
                .join(", ")}, runs.status AS run_status,
                    (SELECT count(*) FROM cortex_step_executions steps WHERE steps.run_id = runs.run_id AND steps.step_id <> 'synthesis'
                        AND steps.status IN ('completed', 'failed', 'blocked', 'skipped', 'canceled')) AS steps_ended,
                    (SELECT count(*) FROM cortex_step_executions steps WHERE steps.run_id = runs.run_id AND steps.step_id <> 'synthesis') AS steps_total
               FROM cortex_analysis_threads agents JOIN cortex_runs runs ON runs.run_id = agents.run_id
              WHERE agents.analysis_id = $1 AND agents.thread_type = 'run' AND agents.deleted_at IS NULL
                AND (runs.status = 'running' OR EXISTS (SELECT 1 FROM cortex_run_subscriptions subs WHERE subs.run_id = runs.run_id AND subs.thread_id = $2))
              ORDER BY runs.started_at DESC LIMIT $3`,
            [request.analysisId, request.threadId, ROSTER_RUN_AGENTS_LIMIT],
        );
        return rows.map((row) => {
            const instance = instanceOf(row);
            const view = RunAgentViewRowSchema.parse(row);
            return { instance, runId: instance.runId ?? "", runStatus: view.run_status, stepsEnded: view.steps_ended, stepsTotal: view.steps_total };
        });
    });
}

/** The step instances of run agents, in one read, in the order of the run agent and the start. */
export function stepInstancesOfRuns(pool: Querier, runThreadIds: readonly string[]): ResultAsync<AgentInstance[], DbError> {
    if (runThreadIds.length === 0) return okAsync([]);
    return tryQuery("agentInstances.stepsOfRuns", async () => {
        const { rows } = await pool.query(
            `SELECT ${INSTANCE_COLUMNS} FROM cortex_analysis_threads
              WHERE parent_thread_id = ANY($1::text[]) AND thread_type = 'step' ORDER BY parent_thread_id, created_at, instance_key`,
            [[...runThreadIds]],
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
