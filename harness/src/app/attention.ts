/**
 * The attention of a thread: why the thread waits for a person, derived from the rows that exist. An approval comes
 * first: a pending ask of a turn, then a paused work of the thread. Results come next: a thread whose wake waits for the
 * next conversation of a person, because the host gave no credential or the cap of the hour held it. The open ask of a
 * run agent is an approval of each thread that subscribes to its run with `wake`. A run with no such thread shows its
 * ask on the thread of its run agent, in the attention of the analysis. The reason `ask` belongs to the messages between
 * agents, and nothing gives it yet.
 */

import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import { itemOf } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";

export type AttentionReason = "results" | "approval" | "ask";

export type Attention = {
    readonly reason: AttentionReason;
    /** ISO 8601. */
    readonly since: string;
    /** The title of the held item, the title of the ask, or the cause of the pause. */
    readonly what: string;
    /**
     * The `id` of the background item of the thread that waits on the ask or the pause: a promoted sub-agent whose
     * workflow, or a workflow under it, asks or pauses. For the open ask of a run agent, the id of its run. Absent when
     * the turn itself waits, and for `results`.
     */
    readonly workId?: string;
};

/** The threads that the attention of an analysis gives at most. */
export const ATTENTION_THREADS_LIMIT = 50;

/**
 * The SQL expressions that these queries interpolate. Each one is a placeholder or a column, never a value, thus a
 * caller cannot put data into the text of a statement.
 */
type ThreadRef = "$1" | "waiting.thread_id";
type WorkflowColumn = "asks.workflow_id" | "pauses.workflow_id";

/**
 * The attention row of the thread `thread`: the candidates in the order of their priority, then of their time. The
 * partial index on the pending asks, the index on the thread of the paused work, and the key of the thread serve it.
 */
function attentionSql(thread: ThreadRef): string {
    return `SELECT reason, since, what, item, work_id FROM (
        SELECT 1 AS rank, 'approval' AS reason, asks.created_at::timestamptz AS since, asks.title AS what, NULL::json AS item,
               ${backgroundCallIdSql(thread, "asks.workflow_id")} AS work_id
          FROM cortex_asks asks WHERE asks.status = 'pending' AND asks.thread_id = ${thread}
        UNION ALL
        SELECT 2, 'approval', pauses.paused_at,
               CASE WHEN pauses.state = 'retrying' THEN 'retry' WHEN pauses.cause->>'kind' = 'host' THEN pauses.cause->>'reason' ELSE pauses.cause->>'kind' END,
               NULL::json, ${backgroundCallIdSql(thread, "pauses.workflow_id")}
          FROM cortex_paused_work pauses WHERE pauses.thread_id = ${thread}
        UNION ALL
        SELECT 2, 'approval', COALESCE(runs.active_turn_claimed_at, clock_timestamp()), runs.pending_ask_question, NULL::json, runs.run_id
          FROM cortex_analysis_threads runs
         WHERE runs.thread_type = 'run' AND runs.pending_ask_id IS NOT NULL
           AND (runs.thread_id = ${thread}
                OR runs.run_id IN (SELECT subs.run_id FROM cortex_run_subscriptions subs WHERE subs.thread_id = ${thread} AND subs.mode = 'wake'))
        UNION ALL
        SELECT 3, 'results', marks.waits_for_person_since, NULL,
               (SELECT row_to_json(newest) FROM (
                    SELECT item_id, thread_id, seq, kind, source, wake, priority, coalesce_key, payload, payload_ref, count
                      FROM cortex_inbox_items WHERE thread_id = ${thread} AND state = 'new' ORDER BY seq DESC LIMIT 1) newest),
               NULL::text
          FROM cortex_analysis_threads marks WHERE marks.thread_id = ${thread} AND marks.waits_for_person_since IS NOT NULL
      ) candidates ORDER BY rank, since LIMIT 1`;
}

/**
 * The id of the running background call of the thread whose child workflow is the workflow `workflow`, or an ancestor
 * of it: a child of a child has the id of its parent and a suffix. The partial index on the live calls of a thread
 * serves it, thus its cost grows with the running calls of the thread.
 */
function backgroundCallIdSql(thread: ThreadRef, workflow: WorkflowColumn): string {
    return `(SELECT calls.call_id FROM cortex_background_calls calls
              WHERE calls.thread_id = ${thread} AND calls.state = 'running' AND calls.child_workflow_id IS NOT NULL
                AND (${workflow} = calls.child_workflow_id OR starts_with(${workflow}, calls.child_workflow_id || '-'))
              ORDER BY length(calls.child_workflow_id) DESC LIMIT 1)`;
}

const AttentionRowSchema = z.object({
    reason: z.enum(["approval", "results"]),
    since: z.date(),
    what: z.string().nullable(),
    item: z.looseObject({}).nullable(),
    work_id: z.string().nullable(),
});

function attentionOf(row: unknown, kinds: KindRegistry): Attention {
    const parsed = AttentionRowSchema.parse(row);
    if (parsed.reason === "approval") {
        const approval: Attention = { reason: "approval", since: parsed.since.toISOString(), what: parsed.what ?? "" };
        return parsed.work_id === null ? approval : { ...approval, workId: parsed.work_id };
    }
    const item = parsed.item === null ? undefined : itemOf(parsed.item);
    const entry = item === undefined ? undefined : kinds.entryOf(item.kind);
    const what = item === undefined ? "" : entry === undefined ? item.kind : entry.display(item).title;
    return { reason: "results", since: parsed.since.toISOString(), what };
}

/** The attention of one thread, or `null` when the thread waits for nobody. One statement reads it. */
export function readAttention(pool: Querier, kinds: KindRegistry, threadId: string): ResultAsync<Attention | null, DbError> {
    return tryQuery("attention.thread", async () => {
        const { rows } = await pool.query(attentionSql("$1"), [threadId]);
        return rows[0] === undefined ? null : attentionOf(rows[0], kinds);
    });
}

const ThreadAttentionRowSchema = z.looseObject({ thread_id: z.string() });

/**
 * The threads of an analysis that wait for a person, each with its attention, at most {@link ATTENTION_THREADS_LIMIT}.
 * One statement reads them, and it touches only the pending asks, the paused work, and the threads with the mark.
 */
export function attentionOfAnalysis(
    pool: Querier,
    kinds: KindRegistry,
    analysisId: string,
): ResultAsync<{ readonly threadId: string; readonly attention: Attention }[], DbError> {
    return tryQuery("attention.analysis", async () => {
        const { rows } = await pool.query(
            `SELECT waiting.thread_id, attention.* FROM (
                 SELECT thread_id FROM cortex_asks WHERE status = 'pending' AND analysis_id = $1 AND thread_id IS NOT NULL
                 UNION SELECT thread_id FROM cortex_paused_work WHERE analysis_id = $1 AND thread_id IS NOT NULL
                 UNION SELECT thread_id FROM cortex_analysis_threads WHERE analysis_id = $1 AND waits_for_person_since IS NOT NULL AND deleted_at IS NULL
                 UNION SELECT agents.thread_id FROM cortex_analysis_threads agents
                        WHERE agents.analysis_id = $1 AND agents.thread_type = 'run' AND agents.pending_ask_id IS NOT NULL
                          AND NOT EXISTS (SELECT 1 FROM cortex_run_subscriptions subs WHERE subs.run_id = agents.run_id AND subs.mode = 'wake')
                 ORDER BY thread_id LIMIT $2
             ) waiting CROSS JOIN LATERAL (${attentionSql("waiting.thread_id")}) attention
             ORDER BY waiting.thread_id`,
            [analysisId, ATTENTION_THREADS_LIMIT],
        );
        return rows.map((row) => ({ threadId: ThreadAttentionRowSchema.parse(row).thread_id, attention: attentionOf(row, kinds) }));
    });
}
