/**
 * The attention of a thread: why the thread waits for a person, derived from the rows that exist. An approval comes
 * first: a pending ask of a turn, then a paused work of the thread. Results come next: a thread whose wake waits for the
 * next conversation of a person, because the host gave no credential or the cap of the hour held it. The reason `ask` belongs to the
 * messages between agents, and nothing gives it yet.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { newestNewItem } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { tryQuery, type DbError } from "../lib/db-result.js";
import { PauseCauseSchema } from "../state/paused-work.js";
import type { Querier } from "../state/db.js";

export type AttentionReason = "results" | "approval" | "ask";

export type Attention = {
    readonly reason: AttentionReason;
    /** ISO 8601. */
    readonly since: string;
    /** The title of the held item, the title of the ask, or the cause of the pause. */
    readonly what: string;
};

const AskRowSchema = z.object({ title: z.string(), created_at: z.string() });
const PauseRowSchema = z.object({ state: z.enum(["retrying", "paused"]), cause: PauseCauseSchema, paused_at: z.date() });
const WaitRowSchema = z.object({ waits_for_person_since: z.date().nullable() });

/** The attention of one thread, or `null` when the thread waits for nobody. */
type Found = { readonly kind: "found"; readonly attention: Attention } | { readonly kind: "waits"; readonly since: Date } | { readonly kind: "none" };

export function readAttention(pool: Querier, kinds: KindRegistry, threadId: string): ResultAsync<Attention | null, DbError> {
    return tryQuery("attention.approval", async (): Promise<Found> => {
        const asks = await pool.query("SELECT title, created_at FROM cortex_asks WHERE status = 'pending' AND thread_id = $1 ORDER BY created_at LIMIT 1", [
            threadId,
        ]);
        if (asks.rows[0] !== undefined) {
            const ask = AskRowSchema.parse(asks.rows[0]);
            return { kind: "found", attention: { reason: "approval", since: new Date(ask.created_at).toISOString(), what: ask.title } };
        }
        const pauses = await pool.query("SELECT state, cause, paused_at FROM cortex_paused_work WHERE thread_id = $1 ORDER BY paused_at LIMIT 1", [threadId]);
        if (pauses.rows[0] !== undefined) {
            const pause = PauseRowSchema.parse(pauses.rows[0]);
            const what = pause.state === "retrying" ? "retry" : pause.cause.kind === "host" ? pause.cause.reason : pause.cause.kind;
            return { kind: "found", attention: { reason: "approval", since: pause.paused_at.toISOString(), what } };
        }
        const waits = await pool.query("SELECT waits_for_person_since FROM cortex_analysis_threads WHERE thread_id = $1", [threadId]);
        const since = waits.rows[0] === undefined ? null : WaitRowSchema.parse(waits.rows[0]).waits_for_person_since;
        return since === null ? { kind: "none" } : { kind: "waits", since };
    }).andThen((found): ResultAsync<Attention | null, DbError> => {
        if (found.kind === "none") return okAsync(null);
        if (found.kind === "found") return okAsync(found.attention);
        return newestNewItem(pool, threadId).map((item): Attention => {
            const entry = item === null ? undefined : kinds.entryOf(item.kind);
            const what = item === null ? "" : entry === undefined ? item.kind : entry.display(item).title;
            return { reason: "results", since: found.since.toISOString(), what };
        });
    });
}

const ThreadRowSchema = z.object({ thread_id: z.string() });

/**
 * The threads of an analysis that wait for a person, each with its attention. The reads touch only the pending asks,
 * the paused work, and the threads with the mark, thus their cost does not grow with the history.
 */
export function attentionOfAnalysis(
    pool: Querier,
    kinds: KindRegistry,
    analysisId: string,
): ResultAsync<{ readonly threadId: string; readonly attention: Attention }[], DbError> {
    return tryQuery("attention.threads", async () => {
        const { rows } = await pool.query(
            `SELECT thread_id FROM cortex_asks WHERE status = 'pending' AND analysis_id = $1 AND thread_id IS NOT NULL
             UNION SELECT thread_id FROM cortex_paused_work WHERE analysis_id = $1 AND thread_id IS NOT NULL
             UNION SELECT thread_id FROM cortex_analysis_threads WHERE analysis_id = $1 AND waits_for_person_since IS NOT NULL AND deleted_at IS NULL
             ORDER BY thread_id`,
            [analysisId],
        );
        return rows.map((row) => ThreadRowSchema.parse(row).thread_id);
    }).andThen((threadIds) =>
        // One read at a time, thus the reads of a long list hold one connection of the pool.
        threadIds.reduce<ResultAsync<{ readonly threadId: string; readonly attention: Attention }[], DbError>>(
            (chain, threadId) =>
                chain.andThen((found) =>
                    readAttention(pool, kinds, threadId).map((attention) => (attention === null ? found : [...found, { threadId, attention }])),
                ),
            okAsync([]),
        ),
    );
}
